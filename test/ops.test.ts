import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { formatWait } from "../src/ops.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import {
  CLI,
  DIALOG,
  inputBoxArgv,
  makeSandbox,
  menuArgv,
  sleep,
  type Sandbox,
} from "./helpers.ts";

const execFileAsync = promisify(execFile);

let sb: Sandbox;
let fake: FakeHc;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env });
  // t1: the caller; t2: a bridge around the fake agent, holding a permission per turn.
  const parent = await fake.run(["sleep", "600"]);
  expect(parent.address).toBe("t1");
  const child = await fake.run(
    ["sh", "-c", "FAKE_PERMISSION=1 exec herdr-swarm run fake --permissions parent"],
    ["--no-notify", "--cwd", sb.work],
    "t1",
  );
  expect(child.address).toBe("t2");
  for (let i = 0; i < 100 && !fake.get("t2")?.status; i++) await sleep(100);
  env = {
    ...sb.env,
    PATH: `${fake.binDir}${path.delimiter}${sb.env.PATH ?? ""}`,
    HOME: fake.home,
    HC_TERMINAL_ID: "t1",
    HC_TERMINAL_SOCKET: fake.socketPath,
    HC_SCOPE: "fake",
  };
});

afterAll(async () => {
  await fake.close();
  sb.cleanup();
});

/** `herdr-swarm <op> ... --json` from source, parsed. */
async function op(...args: string[]): Promise<unknown> {
  // `--json` goes before the arguments: after a `--` it would be text.
  const [command, ...rest] = args;
  const { stdout } = await execFileAsync(process.execPath, [CLI, command!, "--json", ...rest], {
    env,
    cwd: sb.work,
  });
  return JSON.parse(stdout) as unknown;
}

describe("the CLI ops", () => {
  it("config prints a bridge's options and sets one", async () => {
    const shown = (await op("config", "t2")) as {
      terminal: string;
      config: { id: string; category: string | null; current: unknown }[];
    };
    expect(shown.terminal).toBe("t2");
    expect(shown.config.map((o) => [o.id, o.category, o.current])).toEqual([
      ["model", "model", "medium"],
      ["reasoning", "thought_level", "medium"],
      ["mode", "mode", "normal"],
      ["fast", "model_config", false],
    ]);
    const set = (await op("config", "t2", "effort", "high")) as typeof shown;
    expect(set.terminal).toBe("t2");
    expect(set.config.find((o) => o.id === "reasoning")!.current).toBe("high");
    await op("config", "t2", "model", "large");

    const table = await execFileAsync(process.execPath, [CLI, "config", "t2"], { env });
    expect(table.stdout.split("\n").slice(0, 3)).toEqual([
      "OPTION     CATEGORY       CURRENT  VALUES",
      "model      model          large    small, medium, large",
      "reasoning  thought_level  high     low, medium, high",
    ]);
    await expect(
      execFileAsync(process.execPath, [CLI, "config", "t2", "model", "huge"], { env }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("unknown value for model: huge"),
    });
    await expect(
      execFileAsync(process.execPath, [CLI, "config", "t1"], { env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("t1 is not a bridge") });
  }, 20_000);

  it("prompt, wait, answer, read, cancel and kill print the MCP tools' shapes", async () => {
    expect(await op("prompt", "t2", "ping")).toEqual({ turn: 1 });
    const blocked = (await op("wait", "t2", "--timeout", "10")) as Record<string, unknown>;
    expect(blocked).toMatchObject({
      terminal: "t2",
      settled: true,
      reason: "permission",
      status: "blocked",
      turn: 1,
    });
    const request = (blocked.pendingPermissions as { requestId: string }[])[0]!;
    expect(await op("answer", "t2", request.requestId, "allow")).toBeNull();
    const done = (await op("wait", "t2", "--timeout", "10")) as Record<string, unknown>;
    expect(done).toMatchObject({
      terminal: "t2",
      settled: true,
      reason: "turn_end",
      status: "done",
      stopReason: "end_turn",
      turn: 1,
      reply: "pong (allow)",
      pendingPermissions: [],
      exit: null,
    });
    // Several terminals: {results}, back when the first settles.
    const both = (await op("wait", "t2", "t1", "--timeout", "5")) as { results: unknown[] };
    expect(both.results).toHaveLength(2);
    expect(both.results[0]).toMatchObject({ terminal: "t2", settled: true });

    expect(await op("read", "t2")).toEqual({
      terminal: "t2",
      text: "> ping\npong\n[execute] Fake tool (completed)\n (allow)\n\n-- end_turn --",
    });
    expect(await op("read", "t2", "--agent")).toEqual({ terminal: "t2", text: "pong (allow)" });
    const capped = (await op("read", "t2", "--turns", "2", "--max-chars", "9")) as { text: string };
    expect(capped.text).toMatch(/^\[truncated\]\n.{9}$/s);

    // The text may start with a dash after `--`.
    expect(await op("prompt", "t2", "--", "-n is text")).toEqual({ turn: 2 });
    expect(await op("cancel", "t2")).toBeNull();
    const cancelled = (await op("wait", "t2", "--timeout", "10")) as Record<string, unknown>;
    expect(cancelled).toMatchObject({ settled: true, turn: 2 });
    expect(await op("kill", "t2", "--no-graceful")).toBeNull();
    expect(fake.get("t2")!.state).toBe("finished");
    expect(fake.get("t2")!.exit_code).toBe(1);
  }, 30_000);

  it("keys presses keys in a plain terminal under the caller and prints the screen", async () => {
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    const pressed = (await op("keys", dialog, "down", "enter")) as Record<string, unknown>;
    expect(pressed).toMatchObject({
      terminal: dialog,
      keys: ["down", "enter"],
      status: null,
      turn: 0,
    });
    expect(pressed.screen).toContain(String.raw`answered "\u001b[B\r"`);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    // Without --json: the screen.
    const plain = await execFileAsync(process.execPath, [CLI, "keys", dialog, "enter"], { env });
    expect(plain.stdout).toContain(String.raw`answered "\r"`);

    // Outside the caller's swarm, and without a terminal of its own: refused, nothing pressed.
    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    await expect(
      execFileAsync(process.execPath, [CLI, "keys", stranger, "enter"], { env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("is not in your swarm") });
    const outside = { ...env };
    delete outside.HC_TERMINAL_ID;
    await expect(
      execFileAsync(process.execPath, [CLI, "keys", dialog, "enter"], { env: outside }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("HC_TERMINAL_ID") });
    await expect(
      execFileAsync(process.execPath, [CLI, "keys", dialog, "bogus"], { env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("unknown key") });
    expect(fake.get(stranger)!.keys).toEqual([]);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter", "enter"]);
  });

  it("answer-menu answers a question menu under the caller, with the keys scope", async () => {
    const fruit = {
      header: "Pick",
      question: "Which fruit?",
      options: ["Apple", "Banana (Recommended)", "Cherry"],
    };
    const t = (await fake.run(menuArgv([fruit]), ["--no-notify"], "t1")).address as string;
    for (let i = 0; i < 50 && fake.get(t)?.status?.state !== "blocked"; i++) await sleep(50);
    const plain = await execFileAsync(process.execPath, [CLI, "answer-menu", t, "--dry-run"], {
      env,
    });
    expect(plain.stdout).toBe("plan: choose 2. Banana (Recommended)\n");
    expect(fake.get(t)!.keys).toEqual([]);
    const done = (await op("answer-menu", t)) as Record<string, unknown>;
    expect(done).toMatchObject({
      terminal: t,
      answered: true,
      picks: [{ question: "Which fruit?", chosen: ["Banana (Recommended)"] }],
      trace: ["down", "enter:2"],
    });
    expect(fake.get(t)!.keys).toEqual(["down", "enter"]);

    const stranger = (await fake.run(menuArgv([fruit]), ["--no-notify"])).address as string;
    await expect(
      execFileAsync(process.execPath, [CLI, "answer-menu", stranger], { env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("is not in your swarm") });
    const outside = { ...env };
    delete outside.HC_TERMINAL_ID;
    await expect(
      execFileAsync(process.execPath, [CLI, "answer-menu", t], { env: outside }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("HC_TERMINAL_ID") });
    expect(fake.get(stranger)!.keys).toEqual([]);
    await fake.cli(["kill", t]);
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("command types a slash command untagged, with the keys scope", async () => {
    const t = (await fake.run(inputBoxArgv("/gsd-progress --next", true), ["--no-notify"], "t1"))
      .address as string;
    for (let i = 0; i < 50 && fake.get(t)?.status?.state !== "done"; i++) await sleep(50);
    const plain = await execFileAsync(process.execPath, [CLI, "command", t, "/clear"], { env });
    expect(plain.stdout).toBe(`sent /clear to ${t} (no turn started)\n`);
    expect(fake.get(t)!.keys).toEqual(["x", "backspace"]);
    const sent = (await op("command", t, "/gsd-progress --next")) as Record<string, unknown>;
    expect(sent).toMatchObject({ terminal: t, command: "/gsd-progress --next", started: true });
    expect(fake.get(t)!.output).toContain('submitted "/gsd-progress --next"');
    expect(fake.get(t)!.output).not.toContain("<hc from");
    const stranger = (await fake.run(inputBoxArgv(), ["--no-notify"])).address as string;
    await expect(
      execFileAsync(process.execPath, [CLI, "command", stranger, "/clear"], { env }),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("is not in your swarm") });
    await fake.cli(["kill", t]);
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("rejects bad arguments with the usage and exit 1", async () => {
    for (const args of [
      ["keys", "t2"],
      ["config"],
      ["config", "t2", "model"],
      ["config", "t2", "model", "large", "extra"],
      ["answer-menu"],
      ["answer-menu", "t2", "t3"],
      ["command", "t2"],
      ["prompt", "t2"],
      ["wait"],
      ["read"],
      ["answer", "t2", "1"],
      ["kill", "t2", "t1"],
    ]) {
      await expect(execFileAsync(process.execPath, [CLI, ...args], { env })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("usage:"),
      });
    }
    await expect(
      execFileAsync(process.execPath, [CLI, "wait", "t2", "--timeout", "0"], { env }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("--timeout must be a positive number"),
    });
    const help = await execFileAsync(process.execPath, [CLI, "read", "--help"], { env });
    expect(help.stdout).toContain("herdr-swarm read <terminal>");
  });

  it("formats a wait like a bridge's turn end", () => {
    const base = {
      terminal: "lab/t3",
      stopReason: null,
      turn: 1,
      pendingPermissions: [],
      exit: null,
    };
    expect(
      formatWait({ ...base, settled: true, reason: "turn_end", status: "done", reply: "pong" }),
    ).toBe("pong\n-- lab/t3: turn_end, status done --");
    expect(
      formatWait({ ...base, settled: false, reason: "timeout", status: "working", reply: null }),
    ).toBe("-- lab/t3: timeout, status working, still running --");
  });

  it("says a silent bridge did not answer, and exits", async () => {
    // A stopped bridge: the connection is taken and nothing is ever said or closed.
    const held: net.Socket[] = [];
    const server = net.createServer((socket) => held.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const silent = await fake.run(
      ["sleep", "60"],
      ["--no-notify", "--label", "herdr.swarm=acp", "--label", `herdr.swarm.port=${port}`],
      "t1",
    );
    const terminal = silent.address as string;
    mkdirSync(path.join(fake.home, ".herdr", "swarm"), { recursive: true });
    writeFileSync(path.join(fake.home, ".herdr", "swarm", `${terminal}.token`), "x\n");
    try {
      // Without the socket destroyed the process would outlive its error: the limit is the test.
      await expect(
        execFileAsync(process.execPath, [CLI, "cancel", terminal], { env, timeout: 20_000 }),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("did not answer hello") });
    } finally {
      for (const socket of held) socket.destroy();
      server.close();
      await fake.cli(["kill", terminal]);
    }
  }, 30_000);
});
