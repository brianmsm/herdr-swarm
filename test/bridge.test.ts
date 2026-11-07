import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseReports } from "../src/osc.ts";
import type { State } from "../src/state.ts";
import {
  connectBridge,
  makeSandbox,
  sleep,
  startBridge,
  type RunningBridge,
  type Sandbox,
} from "./helpers.ts";

let sb: Sandbox;
let bridge: RunningBridge | null;

beforeEach(() => {
  sb = makeSandbox();
  bridge = null;
});

afterEach(async () => {
  if (bridge && bridge.child.exitCode === null) {
    bridge.child.kill("SIGKILL");
    await bridge.exited;
  }
  sb.cleanup();
});

describe("bridge", () => {
  it("runs a prompt in bypass mode, auto-answers the permission, and merges state", async () => {
    // set_mode is slow, so the first hello usually lands between session/new and the
    // mode switch: the snapshot must then show no session rather than a half-ready one.
    bridge = await startBridge(sb, [], { FAKE_PERMISSION: "1", FAKE_SET_MODE_DELAY_MS: "200" });
    const { c, hello } = await connectBridge(bridge);
    expect(hello.bridge).toMatchObject({
      agent: "fake",
      permissions: "bypass",
      cwd: sb.work,
      terminal: null,
    });
    const first = hello.state as unknown as State;
    expect(first.sessionId === null || first.modes.current === "yolo").toBe(true);

    const state0 = (await c.call("state")) as State;
    expect(state0.sessionId).toBe("fake-session-1");
    expect(state0.modes.available.map((m) => m.id)).toEqual(["normal", "yolo"]);
    // bypassMode "yolo" from the registry entry was applied right after session/new.
    expect(state0.modes.current).toBe("yolo");

    // Switch back so the fake agent asks for permission; bypass must answer allow_always.
    await c.call("set_mode", { modeId: "normal" });
    const { turn } = (await c.call("prompt", { text: "ping" })) as { turn: number };
    expect(turn).toBe(1);
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 1);
    expect(end.params).toEqual({ turn: 1, stopReason: "end_turn" });

    const kinds = c
      .notifications("update")
      .map((u) => (u as { update: { sessionUpdate: string } }).update.sessionUpdate);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "agent_message_chunk",
        "tool_call",
        "tool_call_update",
        "plan",
        "current_mode_update",
      ]),
    );
    expect(c.notifications("permission.request")).toHaveLength(0);
    expect(c.notifications("turn.start")).toEqual([{ turn: 1, text: "ping" }]);

    const state = (await c.call("state")) as State;
    expect(state.running).toBe(false);
    expect(state.turn).toBe(1);
    expect(state.lastStopReason).toBe("end_turn");
    expect(state.status).toEqual({ state: "done" });
    expect(state.transcript).toEqual([
      { turn: 1, role: "user", text: "ping" },
      { turn: 1, role: "thought", text: "hmm" },
      { turn: 1, role: "agent", text: "pong" },
      { turn: 1, role: "tool", text: "Fake tool", toolCallId: "tc-1" },
      { turn: 1, role: "agent", text: " (always)" },
    ]);
    expect(state.toolCalls["tc-1"]).toMatchObject({
      title: "Fake tool",
      kind: "execute",
      status: "completed",
      turn: 1,
    });
    expect(state.toolCalls["tc-1"]!.content).toEqual([
      { type: "content", content: { type: "text", text: "ok" } },
    ]);
    expect(state.plan).toEqual([{ content: "Say pong", priority: "high", status: "completed" }]);
    expect(state.commands).toEqual([{ name: "help", description: "Show help" }]);
    expect(state.modes.current).toBe("normal");
    c.end();
  });

  it("holds permissions in parent mode until answer_permission", async () => {
    bridge = await startBridge(sb, ["--permissions", "parent"], { FAKE_PERMISSION: "1" });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    const req = await c.notification("permission.request");
    const p = req.params as {
      requestId: string;
      toolCall: { toolCallId: string };
      options: { optionId: string }[];
    };
    expect(p.toolCall.toolCallId).toBe("tc-1");
    expect(p.options.map((o) => o.optionId)).toEqual(["allow", "always", "reject"]);
    await c.notification(
      "status",
      (s: { state: string; kind?: string }) => s.state === "blocked" && s.kind === "permission",
    );

    const blocked = (await c.call("state")) as State;
    expect(blocked.pendingPermissions).toHaveLength(1);
    expect(blocked.status).toEqual({ state: "blocked", kind: "permission", msg: "Fake tool" });

    await expect(
      c.call("answer_permission", { requestId: "nope", optionId: "allow" }),
    ).rejects.toMatchObject({ code: -32002 });
    await expect(
      c.call("answer_permission", { requestId: p.requestId, optionId: "bogus" }),
    ).rejects.toMatchObject({ code: -32602 });
    await c.call("answer_permission", { requestId: p.requestId, optionId: "allow" });
    expect((await c.notification("permission.answered")).params).toEqual({
      requestId: p.requestId,
      optionId: "allow",
    });
    const end = await c.notification("turn.end");
    expect(end.params).toEqual({ turn: 1, stopReason: "end_turn" });
    const state = (await c.call("state")) as State;
    expect(state.pendingPermissions).toEqual([]);
    expect(state.transcript.at(-1)).toEqual({ turn: 1, role: "agent", text: " (allow)" });
    c.end();
  });

  it("cancels the running turn and drops queued ones", async () => {
    bridge = await startBridge(sb, [], { FAKE_DELAY_MS: "5000" });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "one" });
    await c.call("prompt", { text: "two" });
    await c.notification("turn.start");
    expect(((await c.call("state")) as State).queued).toBe(1);
    await c.call("cancel");
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 1);
    await sleep(100);
    // The queued turn ends first, then the running one once the agent answers.
    expect(c.notifications("turn.end")).toEqual([
      { turn: 2, stopReason: "cancelled" },
      { turn: 1, stopReason: "cancelled" },
    ]);
    expect(c.notifications("turn.start")).toHaveLength(1);
    // queue: +1 (first prompt), 0 (dequeued), +1 (second prompt), 0 (cancel cleared it)
    expect(c.notifications("queue")).toEqual([
      { queued: 1 },
      { queued: 0 },
      { queued: 1 },
      { queued: 0 },
    ]);
    const state = (await c.call("state")) as State;
    expect(state.queued).toBe(0);
    expect(state.status).toEqual({ state: "done" });
    c.end();
  });

  it("takes prompts from stdin and prints the transcript with OSC 7501 reports", async () => {
    bridge = await startBridge(sb, ["--task", "first"]);
    const { c } = await connectBridge(bridge);
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 1);
    bridge.child.stdin!.write("\n   \nsecond from stdin\n");
    const start = await c.notification("turn.start", (p: { turn: number }) => p.turn === 2);
    expect(start.params).toEqual({ turn: 2, text: "second from stdin" });
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    const res = await c.request("close");
    expect(res.result).toBeNull();
    const exit = await c.notification("exit");
    expect(exit.params).toEqual({ code: 0, reason: "close requested" });
    expect(await bridge.exited).toEqual({ code: 0, signal: null });

    const out = bridge.stdout();
    expect(out).toMatch(/^herdr-swarm \S+ · fake · .* · port \d+\n/);
    expect(out).toContain("> first\n");
    expect(out).toContain("pong");
    expect(out).not.toContain("hmm");
    expect(out).toContain("[execute] Fake tool (pending)\n");
    expect(out).toContain("\n-- end_turn --\n");
    const states = parseReports(out).map((r) =>
      r.state === "clear" ? "clear" : `${r.state}:${r.app}`,
    );
    expect(states).toEqual([
      "idle:fake",
      "working:fake",
      "done:fake",
      "working:fake",
      "done:fake",
      "clear",
    ]);
    expect(existsSync(path.join(sb.home, ".herdr", "swarm", `${bridge.child.pid}.token`))).toBe(
      false,
    );
  });

  it("rejects a wrong token and non-hello first messages", async () => {
    bridge = await startBridge(sb);
    const bad = await (async () => {
      const { TestClient } = await import("./helpers.ts");
      const c = new TestClient();
      await c.connect(bridge!.port);
      return c;
    })();
    const res = await bad.request("hello", { token: "wrong", client: "x" });
    expect(res.error).toMatchObject({ code: -32001 });
    await sleep(50);
    expect(bad.closed).toBe(true);

    const { TestClient } = await import("./helpers.ts");
    const other = new TestClient();
    await other.connect(bridge.port);
    other.raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "state" }));
    await sleep(100);
    expect(other.closed).toBe(true);
    expect(other.received).toEqual([]);

    const { c } = await connectBridge(bridge);
    await expect(c.call("nope")).rejects.toMatchObject({ code: -32601 });
    await expect(c.call("prompt", { text: 5 })).rejects.toMatchObject({ code: -32602 });
    c.end();
  });

  it("reports error and exits 1 when the agent dies", async () => {
    bridge = await startBridge(sb, [], { FAKE_EXIT_ON: "die" });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "please die" });
    const end = await c.notification("turn.end");
    expect(end.params).toEqual({ turn: 1, stopReason: "error" });
    const exit = await c.notification("exit");
    expect(exit.params).toMatchObject({ code: 1 });
    expect((exit.params as { reason: string }).reason).toContain("agent exited (code 3)");
    expect((exit.params as { reason: string }).reason).toContain("fake-agent: exiting on request");
    expect(await bridge.exited).toEqual({ code: 1, signal: null });
    const reports = parseReports(bridge.stdout());
    expect(reports.at(-2)?.state).toBe("error");
    expect(reports.at(-1)?.state).toBe("clear");
  });

  it("still closes cleanly and removes the token when the PTY is gone", async () => {
    bridge = await startBridge(sb, ["--task=-dash first"]);
    const { c } = await connectBridge(bridge);
    const start = await c.notification("turn.start");
    expect(start.params).toEqual({ turn: 1, text: "-dash first" });
    await c.notification("turn.end");
    // Close the read side of stdout: every later PTY write fails with EPIPE.
    bridge.child.stdout!.destroy();
    await sleep(50);
    await c.call("prompt", { text: "write more" });
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    await c.request("close");
    expect((await c.notification("exit")).params).toEqual({ code: 0, reason: "close requested" });
    expect(await bridge.exited).toEqual({ code: 0, signal: null });
    expect(existsSync(path.join(sb.home, ".herdr", "swarm", `${bridge.child.pid}.token`))).toBe(
      false,
    );
  });

  it("exits 0 on SIGTERM and 1 on kill", async () => {
    bridge = await startBridge(sb);
    const { c } = await connectBridge(bridge);
    bridge.child.kill("SIGTERM");
    expect((await c.notification("exit")).params).toEqual({ code: 0, reason: "SIGTERM" });
    expect(await bridge.exited).toEqual({ code: 0, signal: null });

    bridge = await startBridge(sb);
    const second = await connectBridge(bridge);
    await second.c.call("kill");
    expect(await bridge.exited).toEqual({ code: 1, signal: null });
  });
});
