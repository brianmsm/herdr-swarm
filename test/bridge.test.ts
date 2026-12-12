import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AgentCache } from "../src/agents.ts";
import { swarmMcpServer } from "../src/bridge.ts";
import { parseReports } from "../src/osc.ts";
import { formatTranscript } from "../src/swarm.ts";
import type { ConfigOption, State } from "../src/state.ts";
import { PASTE_END, PASTE_OFF, PASTE_ON, PASTE_START } from "../src/stdin.ts";
import {
  CLI,
  connectBridge,
  makeSandbox,
  sleep,
  startBridge,
  TestClient,
  type RunningBridge,
  type Sandbox,
} from "./helpers.ts";

interface RecordedSession {
  cwd: string;
  mcpServers: {
    name: string;
    command: string;
    args: string[];
    env: { name: string; value: string }[];
  }[];
}

function recorded(file: string): RecordedSession {
  return JSON.parse(readFileSync(file, "utf8")) as RecordedSession;
}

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

/** `id: current` of every option, to compare a whole config at a glance. */
function currents(config: ConfigOption[]): Record<string, string | boolean> {
  return Object.fromEntries(config.map((o) => [o.id, o.current]));
}

describe("bridge config options", () => {
  it("keeps the agent's options in its state, sets them with config.set and tells its clients", async () => {
    bridge = await startBridge(sb, ["--permissions", "parent"]);
    const { c } = await connectBridge(bridge);
    const state = (await c.call("state")) as State;
    // A client's liveness check.
    expect(await c.call("ping")).toBeNull();
    expect(state.config).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        current: "medium",
        // Groups are flattened; each value keeps its group's name.
        options: [
          { value: "small", name: "Small", description: "Quick answers", group: "Fast" },
          { value: "medium", name: "Medium", group: "Fast" },
          { value: "large", name: "Large", group: "Big" },
        ],
      },
      {
        id: "reasoning",
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        current: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        current: "normal",
        options: [
          { value: "normal", name: "Normal" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      {
        id: "fast",
        name: "Fast mode",
        category: "model_config",
        type: "boolean",
        current: false,
        options: [],
      },
    ]);

    const from = c.received.length;
    const set = (await c.call("config.set", { id: "model", value: "large" })) as {
      config: ConfigOption[];
    };
    expect(currents(set.config)).toEqual({
      model: "large",
      reasoning: "medium",
      mode: "normal",
      fast: false,
    });
    const told = await c.notification("config", () => true, from);
    expect((told.params as { config: ConfigOption[] }).config).toEqual(set.config);
    expect(((await c.call("state")) as State).config).toEqual(set.config);

    // A boolean option takes a boolean.
    const fast = (await c.call("config.set", { id: "fast", value: true })) as {
      config: ConfigOption[];
    };
    expect(currents(fast.config).fast).toBe(true);
    await expect(c.call("config.set", { id: "fast", value: "yes" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("true or false"),
    });

    // The option the agent calls `reasoning` is its effort; over the socket it goes by id.
    await c.call("config.set", { id: "reasoning", value: "high" });

    await expect(c.call("config.set", { id: "nope", value: "x" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining(
        "unknown option: nope (known: model, reasoning, mode, fast)",
      ),
    });
    await expect(c.call("config.set", { id: "model", value: "huge" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining(
        "unknown value for model: huge (offered: small, medium, large)",
      ),
    });
    await expect(c.call("config.set", { value: "x" })).rejects.toMatchObject({ code: -32602 });

    // The mode option and `modes.current` move together, whichever request changed it.
    await c.call("config.set", { id: "mode", value: "yolo" });
    let now = (await c.call("state")) as State;
    expect(now.modes.current).toBe("yolo");
    expect(currents(now.config)).toEqual({
      model: "large",
      reasoning: "high",
      mode: "yolo",
      fast: true,
    });
    const before = c.received.length;
    await c.call("set_mode", { modeId: "normal" });
    const moved = await c.notification("config", () => true, before);
    expect(currents((moved.params as { config: ConfigOption[] }).config).mode).toBe("normal");
    now = (await c.call("state")) as State;
    expect(now.modes.current).toBe("normal");
    expect(currents(now.config).mode).toBe("normal");
    c.end();
  });

  it("takes a config_option_update from the agent", async () => {
    bridge = await startBridge(sb, [], { FAKE_CONFIG_UPDATE_ON: "switch" });
    const { c } = await connectBridge(bridge);
    expect(currents(((await c.call("state")) as State).config).model).toBe("medium");
    const from = c.received.length;
    await c.call("prompt", { text: "switch please" });
    const told = await c.notification("config", () => true, from);
    expect(currents((told.params as { config: ConfigOption[] }).config).model).toBe("large");
    await c.notification("turn.end");
    expect(currents(((await c.call("state")) as State).config).model).toBe("large");
    c.end();
  });

  it("sets --model, then --effort, before the session is published", async () => {
    bridge = await startBridge(sb, ["--model", "large", "--effort", "high"], {
      FAKE_SET_MODE_DELAY_MS: "200",
    });
    const { c, hello } = await connectBridge(bridge);
    // A hello that already shows the session shows it on the model that was asked for.
    const first = hello.state as unknown as State;
    expect(first.sessionId === null || currents(first.config).model === "large").toBe(true);
    const state = (await c.call("state")) as State;
    expect(currents(state.config)).toEqual({
      model: "large",
      reasoning: "high",
      mode: "yolo",
      fast: false,
    });
    expect(state.modes.current).toBe("yolo");
    expect(bridge.stdout()).not.toContain("not set");
    c.end();
  });

  it("starts on the agent's default when a value is not offered or is refused", async () => {
    // `small` has no `high`: the effort is checked against what the model left.
    bridge = await startBridge(sb, ["--model", "small", "--effort", "high"]);
    let { c } = await connectBridge(bridge);
    expect(currents(((await c.call("state")) as State).config)).toMatchObject({
      model: "small",
      reasoning: "medium",
    });
    expect(bridge.stdout()).toContain(
      "herdr-swarm: --effort high not set: fake does not offer it (offered: low, medium)",
    );
    c.end();
    bridge.child.kill("SIGKILL");
    await bridge.exited;

    bridge = await startBridge(sb, ["--model", "huge"]);
    ({ c } = await connectBridge(bridge));
    const state = (await c.call("state")) as State;
    expect(currents(state.config).model).toBe("medium");
    expect(state.status).toEqual({ state: "idle" });
    expect(bridge.stdout()).toContain(
      "herdr-swarm: --model huge not set: fake does not offer it (offered: small, medium, large)",
    );
    c.end();
    bridge.child.kill("SIGKILL");
    await bridge.exited;

    bridge = await startBridge(sb, ["--model", "large"], { FAKE_CONFIG_FAIL: "large" });
    ({ c } = await connectBridge(bridge));
    expect(currents(((await c.call("state")) as State).config).model).toBe("medium");
    expect(bridge.stdout()).toContain(
      "herdr-swarm: --model large not set: session/set_config_option model failed",
    );
    // The agent still runs.
    await c.call("prompt", { text: "ping" });
    expect((await c.notification("turn.end")).params).toEqual({ turn: 1, stopReason: "end_turn" });
    c.end();
  });

  it("has an empty config for an agent that offers none", async () => {
    bridge = await startBridge(sb, ["--model", "large"], { FAKE_NO_CONFIG: "1" });
    const { c } = await connectBridge(bridge);
    expect(((await c.call("state")) as State).config).toEqual([]);
    expect(bridge.stdout()).toContain(
      "herdr-swarm: --model large not set: fake offers no model option",
    );
    await expect(c.call("config.set", { id: "model", value: "large" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("unknown option: model (known: none)"),
    });
    c.end();
  });

  describe("an agent on ACP session models (Hermes)", () => {
    const setModels = () => {
      const f = path.join(sb.dir, "models.txt");
      return {
        file: f,
        read: () => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : []),
      };
    };

    it("shows its models as the model option and sets --model with session/set_model", async () => {
      const m = setModels();
      bridge = await startBridge(sb, ["--model", "zai:glm-5.3"], {
        FAKE_SESSION_MODELS: "1",
        FAKE_MODEL_FILE: m.file,
      });
      const { c } = await connectBridge(bridge);
      const state = (await c.call("state")) as State;
      expect(state.config).toEqual([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          current: "zai:glm-5.3",
          options: [
            { value: "zai:glm-5.2", name: "Z.AI · glm-5.2" },
            { value: "zai:glm-5.3", name: "Z.AI · glm-5.3" },
          ],
        },
      ]);
      expect(m.read()).toEqual(["zai:glm-5.3"]);
      expect(bridge.stdout()).not.toContain("not set");
      c.end();
    });

    it("finds a bare id under its provider, and asks for an unlisted id anyway", async () => {
      const m = setModels();
      bridge = await startBridge(sb, ["--model", "glm-5.3"], {
        FAKE_SESSION_MODELS: "1",
        FAKE_MODEL_FILE: m.file,
      });
      let { c } = await connectBridge(bridge);
      expect(currents(((await c.call("state")) as State).config).model).toBe("zai:glm-5.3");
      c.end();
      bridge.child.kill("SIGKILL");
      await bridge.exited;

      bridge = await startBridge(sb, ["--model", "zai:glm-5.4"], {
        FAKE_SESSION_MODELS: "1",
        FAKE_MODEL_FILE: m.file,
      });
      ({ c } = await connectBridge(bridge));
      expect(currents(((await c.call("state")) as State).config).model).toBe("zai:glm-5.4");
      expect(m.read()).toEqual(["zai:glm-5.3", "zai:glm-5.4"]);
      expect(bridge.stdout()).toContain(
        "herdr-swarm: --model zai:glm-5.4: not in fake's list; asked for it anyway",
      );
      // config.set takes the same values while the session runs.
      const set = (await c.call("config.set", { id: "model", value: "glm-5.2" })) as {
        config: ConfigOption[];
      };
      expect(currents(set.config).model).toBe("zai:glm-5.2");
      expect(m.read()).toEqual(["zai:glm-5.3", "zai:glm-5.4", "zai:glm-5.2"]);
      c.end();
    });

    it("stays on the agent's model when it refuses one", async () => {
      bridge = await startBridge(sb, ["--model", "zai:nope"], {
        FAKE_SESSION_MODELS: "1",
        FAKE_MODEL_FAIL: "zai:nope",
      });
      const { c } = await connectBridge(bridge);
      expect(currents(((await c.call("state")) as State).config).model).toBe("zai:glm-5.2");
      expect(bridge.stdout()).toContain(
        "herdr-swarm: --model zai:nope not set: session/set_model zai:nope failed",
      );
      await c.call("prompt", { text: "ping" });
      expect((await c.notification("turn.end")).params).toEqual({
        turn: 1,
        stopReason: "end_turn",
      });
      c.end();
    });
  });

  it("records what the agent offers in ~/.herdr/swarm/agents/<agent>.json", async () => {
    const started = Date.now();
    bridge = await startBridge(sb, ["--model", "large"]);
    const { c } = await connectBridge(bridge);
    const file = path.join(sb.home, ".herdr", "swarm", "agents", "fake.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const cache = JSON.parse(readFileSync(file, "utf8")) as AgentCache;
    expect(cache.agent).toBe("fake");
    expect(cache.version).toBe("0.0.1");
    expect(cache.at).toBeGreaterThanOrEqual(started);
    // What session/new listed: the default model, not the one this bridge then set.
    expect(currents(cache.config)).toMatchObject({ model: "medium", reasoning: "medium" });
    expect(cache.config[0]!.options.map((v) => v.value)).toEqual(["small", "medium", "large"]);
    c.end();
  });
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
      shepherd: false,
    });
    const first = hello.state as unknown as State;
    expect(first.shepherd).toBeNull();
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
    expect(c.notifications("turn.start")).toEqual([{ turn: 1, text: "ping", source: "socket" }]);

    const state = (await c.call("state")) as State;
    expect(state.running).toBe(false);
    expect(state.turn).toBe(1);
    expect(state.lastStopReason).toBe("end_turn");
    expect(state.status).toEqual({ state: "done" });
    expect(state.transcript).toEqual([
      { turn: 1, role: "user", text: "ping", source: "socket" },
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

  it("stays blocked on the request still open when another is answered", async () => {
    bridge = await startBridge(sb, ["--permissions", "parent"], { FAKE_PERMISSION: "2" });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    const titled = (title: string) => (s: { state: string; msg?: string }) =>
      s.state === "blocked" && s.msg === title;
    // The status names the oldest request held and counts the rest.
    await c.notification("status", titled("Second tool (+1 more)"));
    const pending = ((await c.call("state")) as State).pendingPermissions;
    expect(pending.map((p) => p.toolCall.title)).toEqual(["Second tool", "Fake tool"]);

    await c.call("answer_permission", { requestId: pending[1]!.requestId, optionId: "allow" });
    await c.notification("permission.answered");
    expect(((await c.call("state")) as State).status).toEqual({
      state: "blocked",
      kind: "permission",
      msg: "Second tool",
    });
    // The message changed with the set: a shepherd comparing messages hears of each change.
    expect(
      c.notifications("status").filter((s) => (s as { state: string }).state === "blocked"),
    ).toHaveLength(3);
    await c.call("answer_permission", { requestId: pending[0]!.requestId, optionId: "allow" });
    expect((await c.notification("turn.end")).params).toEqual({ turn: 1, stopReason: "end_turn" });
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
    expect(start.params).toEqual({ turn: 2, text: "second from stdin", source: "stdin" });
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    // A bracketed paste, as hc types a template body, is one prompt; Enter follows later.
    const pasted = '<hc from="t5" reach="hc send t5 when done or stuck">Role.\n\nthe task</hc>';
    bridge.child.stdin!.write(`${PASTE_START}${pasted}${PASTE_END}`);
    const third = await c.notification("turn.start", (p: { turn: number }) => p.turn === 3);
    expect(third.params).toEqual({ turn: 3, text: pasted, source: "stdin" });
    bridge.child.stdin!.write("\r");
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 3);
    const res = await c.request("close");
    expect(res.result).toBeNull();
    const exit = await c.notification("exit");
    expect(exit.params).toEqual({ code: 0, reason: "close requested" });
    expect(await bridge.exited).toEqual({ code: 0, signal: null });

    const out = bridge.stdout();
    expect(out).toMatch(/^herdr-swarm \S+ · fake · .* · port \d+\n/);
    expect(out.indexOf(PASTE_ON)).toBe(out.indexOf("\n") + 1);
    expect(out.lastIndexOf(PASTE_OFF)).toBeLessThan(out.lastIndexOf("state=clear"));
    expect(c.notifications("turn.start")).toHaveLength(3);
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
    expect(start.params).toEqual({ turn: 1, text: "-dash first", source: "task" });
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

  it("builds the MCP server entry from the variables that are set", () => {
    const entry = swarmMcpServer(4321, {
      HC_TERMINAL_ID: "t9",
      HC_TERMINAL_SOCKET: "/tmp/hc.sock",
      HC_SCOPE: "local",
      PATH: "/usr/bin",
      HOME: "/home/me",
      HERDR_SWARM_CONFIG: "/cfg/agents.json",
      HERDR_SWARM_REMOTES: "/cfg/remotes.json",
      HERDR_SWARM_ORIGIN: "studio",
      XDG_CONFIG_HOME: "/xdg",
      OTHER: "ignored",
    });
    expect(entry.name).toBe("herdr-swarm");
    expect(entry.command).toBe(process.execPath);
    // argv[1] is the running program: the bundle, src/cli.ts, or here the test runner.
    expect(entry.args).toEqual([path.resolve(process.argv[1]!), "mcp"]);
    expect(entry.env).toEqual([
      { name: "HC_TERMINAL_ID", value: "t9" },
      { name: "HC_TERMINAL_SOCKET", value: "/tmp/hc.sock" },
      { name: "HC_SCOPE", value: "local" },
      { name: "PATH", value: "/usr/bin" },
      { name: "HOME", value: "/home/me" },
      { name: "HERDR_SWARM_CONFIG", value: "/cfg/agents.json" },
      { name: "HERDR_SWARM_REMOTES", value: "/cfg/remotes.json" },
      { name: "HERDR_SWARM_ORIGIN", value: "studio" },
      { name: "XDG_CONFIG_HOME", value: "/xdg" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "4321" },
    ]);
    expect(swarmMcpServer(1, { PATH: "/bin", XDG_CONFIG_HOME: "" }).env).toEqual([
      { name: "PATH", value: "/bin" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "1" },
    ]);
    // An entry's mcpToolTimeout reaches the server as HERDR_SWARM_TOOL_TIMEOUT.
    expect(swarmMcpServer(1, { PATH: "/bin" }, 60).env).toEqual([
      { name: "PATH", value: "/bin" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "1" },
      { name: "HERDR_SWARM_TOOL_TIMEOUT", value: "60" },
    ]);
    expect(swarmMcpServer(1, { PATH: "/bin" }, 0).env).toHaveLength(2);
    // A shepherd's server is told so.
    expect(swarmMcpServer(1, { PATH: "/bin" }, undefined, true).env).toEqual([
      { name: "PATH", value: "/bin" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "1" },
      { name: "HERDR_SWARM_SHEPHERD", value: "1" },
    ]);
    // A --gsd shepherd's too; --gsd alone is no shepherd.
    expect(swarmMcpServer(1, { PATH: "/bin" }, undefined, true, true).env).toEqual([
      { name: "PATH", value: "/bin" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "1" },
      { name: "HERDR_SWARM_SHEPHERD", value: "1" },
      { name: "HERDR_SWARM_GSD", value: "1" },
    ]);
    expect(swarmMcpServer(1, { PATH: "/bin" }, undefined, false, true).env).toHaveLength(2);
    // A shepherd in parent mode supervises its children; parent mode alone is no shepherd.
    expect(swarmMcpServer(1, { PATH: "/bin" }, undefined, true, false, false, true).env).toEqual([
      { name: "PATH", value: "/bin" },
      { name: "HERDR_SWARM_PARENT_PORT", value: "1" },
      { name: "HERDR_SWARM_SHEPHERD", value: "1" },
      { name: "HERDR_SWARM_SUPERVISE", value: "1" },
    ]);
    expect(
      swarmMcpServer(1, { PATH: "/bin" }, undefined, false, false, false, true).env,
    ).toHaveLength(2);
  });

  it("tells the MCP server the agent's tool timeout from the registry entry", async () => {
    const registry = JSON.parse(readFileSync(sb.config, "utf8")) as {
      agents: Record<string, Record<string, unknown>>;
    };
    registry.agents["fake-capped"] = { ...registry.agents.fake, mcpToolTimeout: 60 };
    writeFileSync(sb.config, JSON.stringify(registry));
    const record = path.join(sb.dir, "session-new.json");
    bridge = await startBridge(sb, [], { FAKE_RECORD_FILE: record }, "fake-capped");
    const { c } = await connectBridge(bridge);
    const server = recorded(record).mcpServers[0]!;
    const env = Object.fromEntries(server.env.map((v) => [v.name, v.value]));
    expect(env.HERDR_SWARM_TOOL_TIMEOUT).toBe("60");
    expect(env.HERDR_SWARM_PARENT_PORT).toBe(String(bridge.port));
    c.end();
  });

  it("injects the swarm MCP server into session/new unless switched off", async () => {
    const record = path.join(sb.dir, "session-new.json");
    // HC_TERMINAL_ID stays unset here: with it the bridge would call the real `hc label`.
    bridge = await startBridge(sb, [], {
      FAKE_RECORD_FILE: record,
      HC_TERMINAL_SOCKET: "/tmp/hc.sock",
      HC_SCOPE: "local",
      XDG_CONFIG_HOME: "",
    });
    const { c } = await connectBridge(bridge);
    const session = recorded(record);
    expect(session.cwd).toBe(sb.work);
    expect(session.mcpServers).toHaveLength(1);
    const server = session.mcpServers[0]!;
    expect(server.name).toBe("herdr-swarm");
    expect(server.command).toBe(process.execPath);
    expect(server.args).toEqual([CLI, "mcp"]);
    const env = Object.fromEntries(
      (server.env as { name: string; value: string }[]).map((v) => [v.name, v.value]),
    );
    expect(Object.keys(env).sort()).toEqual(
      [
        "HC_SCOPE",
        "HC_TERMINAL_SOCKET",
        "HERDR_SWARM_CONFIG",
        "HERDR_SWARM_PARENT_PORT",
        "HOME",
        "PATH",
      ].sort(),
    );
    expect(env).toMatchObject({
      HC_SCOPE: "local",
      HOME: sb.home,
      HERDR_SWARM_CONFIG: sb.config,
      HERDR_SWARM_PARENT_PORT: String(bridge.port),
    });
    expect(env.PATH!.split(path.delimiter)).toContain(path.dirname(process.execPath));
    c.end();
    bridge.child.kill("SIGKILL");
    await bridge.exited;

    bridge = await startBridge(sb, ["--no-swarm-tools"], { FAKE_RECORD_FILE: record });
    const off = await connectBridge(bridge);
    expect(recorded(record).mcpServers).toEqual([]);
    off.c.end();
    bridge.child.kill("SIGKILL");
    await bridge.exited;

    bridge = await startBridge(sb, [], { FAKE_RECORD_FILE: record, HERDR_SWARM_NO_MCP: "1" });
    const viaEnv = await connectBridge(bridge);
    expect(recorded(record).mcpServers).toEqual([]);
    viaEnv.c.end();
  });

  it("reports no status when closed while the session is still being set up", async () => {
    // session/set_mode takes 10 s, so the session is unpublished for that long. A
    // SIGTERM or a socket close then rejects that request, which startAgent swallows:
    // the bridge must still not report idle on its way out, over the socket or the PTY.
    for (const how of ["SIGTERM", "close"] as const) {
      bridge = await startBridge(sb, [], { FAKE_SET_MODE_DELAY_MS: "10000" });
      const c = new TestClient();
      await c.connect(bridge.port);
      await c.call("hello", { token: bridge.token, client: "test" });
      // The agent's commands update follows its session/new reply, so once it is
      // here and the session is still unpublished, set_mode is what is pending.
      await c.notification(
        "update",
        (p: { update: { sessionUpdate: string } }) =>
          p.update.sessionUpdate === "available_commands_update",
      );
      const state = (await c.call("state")) as State;
      expect(state.sessionId).toBeNull();
      expect(state.commands).toHaveLength(1);
      if (how === "SIGTERM") bridge.child.kill("SIGTERM");
      else await c.call("close");
      const exit = await c.notification("exit");
      expect(exit.params).toEqual({
        code: 0,
        reason: how === "SIGTERM" ? "SIGTERM" : "close requested",
      });
      expect(await bridge.exited).toEqual({ code: 0, signal: null });
      expect(c.notifications("status")).toEqual([]);
      expect(parseReports(bridge.stdout()).map((r) => r.state)).toEqual(["clear"]);
    }
  }, 20_000);

  it("reports error and exits 1 when the agent fails at startup", async () => {
    const registry = JSON.parse(readFileSync(sb.config, "utf8")) as {
      agents: Record<string, Record<string, unknown>>;
    };
    registry.agents.broken = { command: "sh", args: ["-c", "echo no acp here >&2; exit 3"] };
    writeFileSync(sb.config, JSON.stringify(registry));
    bridge = await startBridge(sb, [], {}, "broken");
    expect(await bridge.exited).toEqual({ code: 1, signal: null });
    expect(bridge.stdout()).toContain("herdr-swarm: agent exited (code 3)");
    expect(bridge.stdout()).toContain("no acp here");
    expect(parseReports(bridge.stdout()).map((r) => r.state)).toEqual(["error", "clear"]);
  });

  it("fails fast when the agent command does not exist", async () => {
    const registry = JSON.parse(readFileSync(sb.config, "utf8")) as {
      agents: Record<string, Record<string, unknown>>;
    };
    registry.agents.missing = { command: "/nonexistent/acp-adapter", args: [] };
    writeFileSync(sb.config, JSON.stringify(registry));
    bridge = await startBridge(sb, [], {}, "missing");
    // A child that never spawned has no exit event to wait for: no settle, no grace.
    const started = Date.now();
    expect(await bridge.exited).toEqual({ code: 1, signal: null });
    expect(Date.now() - started).toBeLessThan(400);
    expect(bridge.stdout()).toContain("herdr-swarm: spawn /nonexistent/acp-adapter ENOENT");
    expect(parseReports(bridge.stdout()).map((r) => r.state)).toEqual(["error", "clear"]);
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

describe("bridge: a turn of the agent's own", () => {
  /** The `turn.start`, `turn.end` and `status` notifications, in order, as short strings. */
  function turnsAndStatus(c: TestClient): string[] {
    return c.received
      .filter((m) => m.method === "turn.start" || m.method === "turn.end" || m.method === "status")
      .map((m) => {
        const p = m.params as Record<string, unknown>;
        if (m.method === "turn.start") return `start ${String(p.turn)} ${String(p.source)}`;
        if (m.method === "turn.end") return `end ${String(p.turn)} ${String(p.stopReason)}`;
        return String(p.state);
      });
  }

  it("is a turn from its first text to the usage that has a cost, with no prompt", async () => {
    // As Claude Code goes on by itself when a background task it started ends.
    bridge = await startBridge(sb, [], { FAKE_LATE_TEXT: " The check passed." });
    const { c } = await connectBridge(bridge);
    const from = c.received.length;
    await c.call("prompt", { text: "ping" });
    const start = await c.notification("turn.start", (p: { turn: number }) => p.turn === 2);
    expect(start.params).toEqual({ turn: 2, text: "", source: "agent" });
    expect(
      (await c.notification("turn.end", (p: { turn: number }) => p.turn === 2)).params,
    ).toEqual({ turn: 2, stopReason: "end_turn" });
    await c.notification(
      "status",
      (p: { state: string }) => p.state === "done",
      c.received.length - 1,
    );
    expect(turnsAndStatus({ received: c.received.slice(from) } as TestClient)).toEqual([
      "working",
      "start 1 socket",
      "end 1 end_turn",
      "done",
      "working",
      "start 2 agent",
      "end 2 end_turn",
      "done",
    ]);
    const state = (await c.call("state")) as State;
    expect(state.transcript.filter((e) => e.turn === 2)).toEqual([
      { turn: 2, role: "user", text: "", source: "agent" },
      { turn: 2, role: "agent", text: " The check passed." },
    ]);
    // What `read` gives: the turn with its marker, its text and its end.
    expect(formatTranscript(state)).toBe(
      "(continues on its own)\n The check passed.\n\n-- end_turn --",
    );
    // The transcript on the terminal: a marker in the prompt's place, the text, the end.
    // eslint-disable-next-line no-control-regex
    const text = bridge.stdout().replace(/\u001b\]7501;[^\u001b]*\u001b\\/g, "");
    expect(text).toContain("(continues on its own)\nThe check passed.\n\n-- end_turn --\n");
    c.end();
  });

  it("ends once the agent is quiet when no usage with a cost comes, and a prompt waits for it", async () => {
    bridge = await startBridge(sb, [], {
      FAKE_LATE_TEXT: " Done.",
      FAKE_LATE_END: "quiet",
      HERDR_SWARM_AGENT_QUIET_MS: "400",
    });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    await c.notification("turn.start", (p: { turn: number }) => p.turn === 2);
    // A prompt sent meanwhile is queued behind the agent's own turn.
    expect(await c.call("prompt", { text: "next" })).toEqual({ turn: 3 });
    expect(((await c.call("state")) as State).queued).toBe(1);
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    expect(end.params).toEqual({ turn: 2, stopReason: "end_turn" });
    const next = await c.notification("turn.start", (p: { turn: number }) => p.turn === 3);
    expect(next.params).toEqual({ turn: 3, text: "next", source: "socket" });
    expect(c.received.indexOf(next)).toBeGreaterThan(c.received.indexOf(end));
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 3);
    c.end();
  });

  it("is not over while a tool call of its own runs", async () => {
    bridge = await startBridge(sb, [], {
      FAKE_LATE_TEXT: " Running it.",
      FAKE_LATE_TOOL: "1",
      FAKE_LATE_END: "quiet",
      HERDR_SWARM_AGENT_QUIET_MS: "200",
    });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    const done = c.received.findIndex(
      (m) =>
        m.method === "update" &&
        (m.params as { update: { sessionUpdate: string; status?: string } }).update.status ===
          "completed" &&
        (m.params as { update: { toolCallId?: string } }).update.toolCallId === "late-1",
    );
    expect(done).toBeGreaterThanOrEqual(0);
    expect(c.received.indexOf(end)).toBeGreaterThan(done);
    c.end();
  });

  it("ends cancelled on cancel and drains trailing in-flight chunks without opening a new turn", async () => {
    bridge = await startBridge(sb, [], {
      FAKE_LATE_TEXT: " Still going with several trailing words.",
      FAKE_LATE_PACE_MS: "35",
      FAKE_LATE_END: "quiet",
      HERDR_SWARM_AGENT_QUIET_MS: "20000",
    });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    await c.notification("turn.start", (p: { turn: number }) => p.turn === 2);
    await c.call("cancel");
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    expect(end.params).toEqual({ turn: 2, stopReason: "cancelled" });
    await sleep(300);
    expect((await c.call("state")) as State).toMatchObject({ running: false, turn: 2 });
    c.end();
  });

  it("ends with stopReason error if the agent exits during a turn of its own", async () => {
    bridge = await startBridge(sb, [], {
      FAKE_LATE_TEXT: " About to crash.",
      FAKE_LATE_PACE_MS: "20",
      FAKE_LATE_CRASH: "1",
    });
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    await c.notification("turn.start", (p: { turn: number }) => p.turn === 2);
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    expect(end.params).toEqual({ turn: 2, stopReason: "error" });
    expect((await bridge.exited).code).toBe(1);
    c.end();
  });

  it("on a terminal: takes the prompt mark's place, wraps as a reply, then draws the mark again", async () => {
    bridge = await startBridge(sb, [], { FAKE_LATE_TEXT: " The check passed." }, "fake", true);
    const { c } = await connectBridge(bridge);
    await c.call("prompt", { text: "ping" });
    await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    await sleep(300);
    // eslint-disable-next-line no-control-regex
    const out = bridge.stdout().replace(/\u001b\]7501;[^\u001b]*\u001b\\/g, "");
    // The mark erased, the marker, then the text whole, its leading space dropped, and the
    // prompt mark again as the last thing on the screen.
    expect(out).toContain(
      "❯\u001b[0m \r\u001b[2K\u001b[2m(continues on its own)\u001b[0m\r\nThe check passed.\r\n",
    );
    expect(out.trimEnd().endsWith("\u001b[1;36m❯\u001b[0m")).toBe(true);
    c.end();
    // The wrapper ends the bridge when its stdin closes.
    bridge.child.stdin!.end();
    expect((await bridge.exited).code).not.toBeNull();
  });
});
