import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLI,
  connectBridge,
  makeSandbox,
  startBridge,
  type RunningBridge,
  type Sandbox,
} from "./helpers.ts";
import type { State } from "../src/state.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";

const exec = promisify(execFile);
let sb: Sandbox;
let bridge: RunningBridge | null;
let fake: FakeHc;
beforeEach(async () => {
  sb = makeSandbox({ FAKE_RESUME: "1" });
  fake = await startFakeHc(sb.dir, { env: sb.env });
  sb.env.PATH = `${fake.binDir}${path.delimiter}${sb.env.PATH ?? ""}`;
  bridge = null;
});
afterEach(async () => {
  if (bridge && bridge.child.exitCode === null) {
    bridge.child.kill("SIGKILL");
    await bridge.exited;
  }
  await fake.close();
  sb.cleanup();
});

describe("native ACP history", () => {
  it("lists sessions with a cursor and does not create a new conversation", async () => {
    const file = path.join(sb.dir, "record.json");
    const query = async (extra: string[]) =>
      JSON.parse(
        (
          await exec(
            process.execPath,
            [CLI, "sessions", "fake", "--cwd", sb.work, "--json", ...extra],
            {
              env: { ...sb.env, FAKE_RECORD_FILE: file },
              timeout: 15_000,
            },
          )
        ).stdout,
      );
    const page = await query([]);
    expect(page.loadSession).toBe(true);
    expect(page.sessions).toMatchObject([{ sessionId: "fake-session-1", cwd: sb.work }]);
    expect(page.nextCursor).toBe("page-two");
    const next = await query([`--cursor=${page.nextCursor}`]);
    expect(next.sessions[0].sessionId).toBe("second-session");
    expect(next.nextCursor).toBeNull();
    const dashed = await query(["--cursor=-leading-dash"]);
    expect(dashed.sessions[0].sessionId).toBe("second-session");
    expect(() => readFileSync(file)).toThrow();
  });

  it("stages replay until session.loaded and runs an initial --task after the historical turns", async () => {
    bridge = await startBridge(
      sb,
      ["--resume", "fake-session-1", "--permissions", "parent", "--task", "follow up"],
      { FAKE_LOAD_DELAY_MS: "350" },
    );
    const { c, hello } = await connectBridge(bridge);
    const initial = hello.state as unknown as State;
    // Connected while session/load is still awaiting: no half-replayed turns, and --task is already queued.
    expect(initial.sessionId).toBeNull();
    expect(initial.turn).toBe(0);
    expect(initial.queued).toBe(1);
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 3);
    const after = (await c.call("state")) as State;
    expect(after.turn).toBe(3);
    expect(after.transcript.map((e) => [e.turn, e.role])).toContainEqual([3, "user"]);
    await c.call("close");
    c.end();
    await bridge.exited;
  });

  it("assigns turn 1 when replayed history begins with an agent message", async () => {
    bridge = await startBridge(sb, ["--resume", "fake-session-1", "--permissions", "parent"], {
      FAKE_RESUME_AGENT_FIRST: "1",
    });
    const { c } = await connectBridge(bridge);
    const state = (await c.call("state")) as State;
    expect(state.turn).toBe(1);
    expect(state.transcript).toEqual([{ turn: 1, role: "agent", text: "compacted summary" }]);
    await c.call("close");
    c.end();
    await bridge.exited;
  });

  it("loads the same session, reconstructs historical turns, and continues at the next turn", async () => {
    const file = path.join(sb.dir, "record.json");
    bridge = await startBridge(
      sb,
      ["--resume", "fake-session-1", "--permissions", "parent", "--additional-directory", sb.work],
      { FAKE_RECORD_FILE: file },
    );
    const { c } = await connectBridge(bridge);
    const state = (await c.call("state")) as State;
    expect(state.sessionId).toBe("fake-session-1");
    expect(state.turn).toBe(2);
    expect(state.transcript.map((e) => [e.turn, e.role, e.text])).toEqual([
      [1, "user", "historical one"],
      [1, "agent", "first reply"],
      [2, "user", "historical two"],
      [2, "agent", "second reply"],
    ]);
    const params = JSON.parse(readFileSync(file, "utf8"));
    expect(params).toMatchObject({
      method: "load",
      sessionId: "fake-session-1",
      cwd: sb.work,
      additionalDirectories: [sb.work],
      mcpServers: [{ name: "herdr-swarm" }],
    });
    const response = await c.call("prompt", { text: "next" });
    expect(response).toEqual({ turn: 3 });
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 3);
    const after = (await c.call("state")) as State;
    expect(after.turn).toBe(3);
    expect(
      after.transcript
        .filter((e) => e.turn === 3 && e.role === "agent")
        .map((e) => e.text)
        .join(""),
    ).toBe("pong");
    await c.call("close");
    c.end();
    await bridge.exited;
  });

  it("refuses a second resume and releases the lock on graceful close", async () => {
    bridge = await startBridge(sb, ["--resume", "fake-session-1", "--permissions", "parent"]);
    const { c } = await connectBridge(bridge);
    await expect(
      exec(process.execPath, [CLI, "run", "fake", "--cwd", sb.work, "--resume", "fake-session-1"], {
        env: sb.env,
        timeout: 10_000,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("resume lock") });
    await c.call("close");
    c.end();
    await bridge.exited;
    bridge = await startBridge(sb, ["--resume", "fake-session-1", "--permissions", "parent"]);
    const second = await connectBridge(bridge);
    expect(((await second.c.call("state")) as State).sessionId).toBe("fake-session-1");
    await second.c.call("close");
    second.c.end();
    await bridge.exited;
  });

  it("refuses a session already labelled by a running bridge", async () => {
    await fake.run(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      ["--label", "herdr.swarm.session=fake-session-1"],
    );
    await expect(
      exec(process.execPath, [CLI, "run", "fake", "--cwd", sb.work, "--resume", "fake-session-1"], {
        env: sb.env,
        timeout: 10_000,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("Session is already open") });
  });

  it("fails closed for missing session or unsupported load, without creating a new session", async () => {
    const file = path.join(sb.dir, "record.json");
    for (const [id, enabled] of [
      ["missing", "1"],
      ["fake-session-1", "0"],
    ]) {
      await expect(
        exec(process.execPath, [CLI, "run", "fake", "--cwd", sb.work, "--resume", id!], {
          env: { ...sb.env, FAKE_RESUME: enabled, FAKE_RECORD_FILE: file },
          timeout: 15_000,
        }),
      ).rejects.toBeDefined();
      expect(() => readFileSync(file)).toThrow();
    }
  });
});
