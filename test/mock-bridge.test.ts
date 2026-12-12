import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { makeSandbox, sleep, TestClient, type Sandbox } from "./helpers.ts";
import type { SessionLoaded, State as BridgeState } from "../src/state.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const MOCK = path.join(ROOT, "tools", "mock-bridge.mjs");

interface Member {
  terminal: string;
  name: string | null;
  agent: string;
  kind: string;
  via: string;
  status: string | null;
  held?: { rule: string; reason: string };
}
interface SwarmEvent {
  id: number;
  type: string;
  terminal: string;
  batch: number | null;
  dropped?: true;
  next?: { action: string; rule: string; workflow: string };
}
interface Shepherd {
  paused: boolean;
  members: Member[];
  pending: number;
  events: SwarmEvent[];
}
interface State {
  status: { state: string; msg?: string };
  running: boolean;
  queued: number;
  shepherd: Shepherd | null;
}
/** The shepherd mod's model (mods/shepherd/bridge.js), which is plain JS. */
interface Model {
  state: State;
  shepherd: Shepherd;
  goal: string | null;
  latest: string | null;
  reset(state: unknown): void;
  refresh(state: unknown): void;
  apply(method: string, params: unknown): boolean;
}

/** The acp mod's model (mods/acp/bridge.js): the turns it draws. */
interface AcpModel {
  turns: { turn: number; items: { kind: string; text?: string; source?: string }[] }[];
  reset(state: unknown): void;
  apply(method: string, params: unknown): boolean;
}

let sb: Sandbox;
let child: ChildProcess | undefined;

afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  sb?.cleanup();
});

/** Starts the mock in a sandbox home, outside hc, and says hello. */
async function startMock(
  args: string[],
): Promise<{ c: TestClient; hello: { bridge: Record<string, unknown>; state: State } }> {
  sb = makeSandbox();
  const proc = spawn(process.execPath, [MOCK, "--cwd", sb.work, ...args], {
    env: sb.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child = proc;
  let out = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d: string) => (out += d));
  let port = 0;
  for (let i = 0; i < 500 && !port; i++) {
    port = Number(/port (\d+)\n/.exec(out)?.[1] ?? 0);
    if (!port) await sleep(20);
  }
  expect(port).toBeGreaterThan(0);
  const token = readFileSync(path.join(sb.home, ".herdr", "swarm", `${proc.pid}.token`), "utf8");
  const c = new TestClient();
  await c.connect(port);
  const hello = (await c.call("hello", { token, client: "test" })) as {
    bridge: Record<string, unknown>;
    state: State;
  };
  return { c, hello };
}

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await ok()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${what}`);
}

describe("tools/mock-bridge.mjs", () => {
  it("provides a completed native-history snapshot and starts the next turn after it", async () => {
    const { c, hello } = await startMock(["--resume", "mock-history", "--pace", "2"]);
    const initial = hello.state as unknown as BridgeState;
    const loaded = initial.sessionId
      ? initial
      : ((await c.notification("session.loaded")).params as SessionLoaded).state;
    expect(loaded.sessionId).toBe("mock-history");
    expect(loaded.turn).toBe(1);
    expect(loaded.running).toBe(false);
    expect(loaded.transcript.map((e) => [e.role, e.text])).toEqual([
      ["user", "A historical question"],
      ["agent", "A historical answer"],
    ]);
    expect(((await c.call("state")) as BridgeState).transcript).toEqual(loaded.transcript);
    expect(await c.call("prompt", { text: "continue" })).toEqual({ turn: 2 });
    c.end();
  });

  it("offers a model and an effort, sets them with config.set and records what it offers", async () => {
    interface Option {
      id: string;
      category: string | null;
      current: string;
      options: { value: string; group?: string }[];
    }
    const current = (config: Option[]): Record<string, string> =>
      Object.fromEntries(config.map((o) => [o.id, o.current]));
    const { c, hello } = await startMock(["--model", "large", "--effort=high"]);
    // Not a shepherd: no modes.
    expect(hello.bridge).toMatchObject({
      shepherd: false,
      gsd: false,
      golden: false,
      triage: null,
    });
    const config = (hello.state as unknown as { config: Option[] }).config;
    expect(config.map((o) => [o.id, o.category])).toEqual([
      ["model", "model"],
      ["effort", "thought_level"],
      ["mode", "mode"],
    ]);
    expect(current(config)).toEqual({ model: "large", effort: "high", mode: "normal" });
    expect(config[0]!.options.map((v) => v.group)).toContain("Pinned");

    const set = (await c.call("config.set", { id: "model", value: "small" })) as {
      config: Option[];
    };
    expect(current(set.config)).toEqual({ model: "small", effort: "high", mode: "normal" });
    const told = await c.notification("config");
    expect(current((told.params as { config: Option[] }).config).model).toBe("small");
    await expect(c.call("config.set", { id: "nope", value: "x" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("unknown option: nope"),
    });
    await expect(c.call("config.set", { id: "model", value: "huge" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("unknown value for model: huge"),
    });
    // The mode option and the mode move together.
    await c.call("config.set", { id: "mode", value: "yolo" });
    await c.call("set_mode", { modeId: "normal" });
    const state = (await c.call("state")) as { config: Option[]; modes: { current: string } };
    expect(state.modes.current).toBe("normal");
    expect(current(state.config)).toEqual({ model: "small", effort: "high", mode: "normal" });

    // The mods' models fold the notification the way the bridge's state says.
    for (const mod of ["acp", "shepherd"]) {
      const { Model, configOption } = (await import(
        pathToFileURL(path.join(ROOT, "mods", mod, "bridge.js")).href
      )) as {
        Model: new () => {
          state: { config: Option[] };
          reset(state: unknown): void;
          apply(method: string, params: unknown): boolean;
        };
        configOption(config: Option[], key: string): Option | undefined;
      };
      const model = new Model();
      model.reset(hello.state);
      expect(configOption(model.state.config, "effort")!.id).toBe("effort");
      expect(configOption(model.state.config, "model")!.current).toBe("large");
      for (const m of c.received) if (m.method) model.apply(m.method, m.params);
      expect(model.state.config).toEqual(state.config);
      // A bridge from before config options: no chips, nothing thrown.
      model.reset({});
      expect(model.state.config).toEqual([]);
      expect(configOption(model.state.config, "model")).toBeUndefined();
    }

    // Its defaults, whatever this run was started on.
    const cache = JSON.parse(
      readFileSync(path.join(sb.home, ".herdr", "swarm", "agents", "mock.json"), "utf8"),
    ) as { agent: string; config: Option[] };
    expect(cache.agent).toBe("mock");
    expect(current(cache.config)).toEqual({ model: "default", effort: "default", mode: "normal" });
    c.end();
  });

  it("is not a shepherd without --shepherd", async () => {
    const { c, hello } = await startMock([]);
    expect(hello.bridge.shepherd).toBe(false);
    expect(hello.state.shepherd).toBeNull();
    for (const method of [
      "shepherd.pause",
      "shepherd.resume",
      "shepherd.stop",
      "shepherd.adopt",
      "shepherd.release",
    ])
      await expect(c.call(method, { terminal: "t1" })).rejects.toMatchObject({
        code: -32602,
        message: "not a shepherd",
      });
    c.end();
  });

  it("serves a shepherd: members, event turns, pause, stop, adopt and release", async () => {
    const { c, hello } = await startMock([
      "--shepherd",
      "--loop",
      "--pace",
      "0.02",
      "--task",
      "Ship the greeting",
    ]);
    expect(hello.bridge.shepherd).toBe(true);
    expect(hello.state.shepherd).toMatchObject({ paused: false });
    const state = async (): Promise<State> => (await c.call("state")) as State;

    // The three scripted members join, and their news arrives as event turns.
    let joined: Member[] = [];
    await until(
      "three members",
      async () => (joined = (await state()).shepherd!.members).length === 3,
    );
    expect(joined.map((m) => [m.terminal, m.kind, m.via])).toEqual([
      ["mock-1", "bridge", "child"],
      ["mock-2", "bridge", "child"],
      ["mock-3", "tui", "adopted"],
    ]);
    const start = await c.notification(
      "turn.start",
      (p: { source: string }) => p.source === "event",
    );
    const { turn, text } = start.params as { turn: number; text: string };
    expect(text).toMatch(
      /^<swarm-events count="\d+">\n<event type="\w+" terminal="mock-\d" name="\w+" agent="[\w-]+" kind="\w+" via="\w+"/,
    );
    expect(text.endsWith("</swarm-events>")).toBe(true);
    expect((await state()).shepherd!.events.filter((e) => e.batch === turn).length).toBe(
      Number(/count="(\d+)"/.exec(text)![1]),
    );
    await c.notification(
      "shepherd.event",
      (p: { event: SwarmEvent & { permissions?: unknown[] } }) =>
        p.event.type === "blocked" && p.event.permissions?.length === 1,
    );
    await c.notification(
      "status",
      (p: { state: string; msg?: string }) =>
        p.state === "working" && /^waiting on \d agents?$/.test(p.msg ?? ""),
    );

    // Paused, events are held; resume delivers them as one turn.
    await c.call("shepherd.pause");
    expect((c.notifications("shepherd.paused").at(-1) as { paused: boolean }).paused).toBe(true);
    await until("held events", async () => {
      const s = await state();
      return !s.running && s.shepherd!.pending > 1;
    });
    const before = c.received.length;
    await c.call("shepherd.resume");
    const resumed = await c.notification(
      "turn.start",
      (p: { source: string }) => p.source === "event",
      before,
    );
    expect(
      Number(/count="(\d+)"/.exec((resumed.params as { text: string }).text)![1]),
    ).toBeGreaterThan(1);

    // Stop: paused, the buffer dropped, every member interrupted, `stopped`.
    await c.call("shepherd.pause");
    await until("held events", async () => (await state()).shepherd!.pending > 0);
    const stopped = (await c.call("shepherd.stop")) as { interrupted: string[]; failed: unknown[] };
    expect(stopped.failed).toEqual([]);
    expect(stopped.interrupted).toEqual((await state()).shepherd!.members.map((m) => m.terminal));
    await c.notification(
      "status",
      (p: { state: string; msg?: string }) => p.state === "idle" && p.msg === "stopped",
    );
    const after = await state();
    expect(after.shepherd!.paused).toBe(true);
    expect(after.shepherd!.events.some((e) => e.dropped && e.batch === null)).toBe(true);
    expect(after.shepherd!.pending).toBe(
      after.shepherd!.events.filter((e) => e.batch === null && !e.dropped).length,
    );
    expect(after.shepherd!.members.some((m) => m.status === "working")).toBe(false);

    // Adopt and release.
    await expect(c.call("shepherd.adopt", {})).rejects.toMatchObject({ code: -32602 });
    const adopted = (await c.call("shepherd.adopt", { terminal: "x9" })) as Member;
    expect(adopted).toMatchObject({ terminal: "x9", via: "adopted", kind: "tui" });
    expect(await c.call("shepherd.adopt", { terminal: "x9" })).toEqual(adopted);
    expect((await state()).shepherd!.events.at(-1)).toMatchObject({
      type: "joined",
      terminal: "x9",
    });
    expect(await c.call("shepherd.release", { terminal: "mock-1" })).toBeNull();
    expect((await state()).shepherd!.members.some((m) => m.terminal === "mock-1")).toBe(true);
    expect(await c.call("shepherd.release", { terminal: "x9" })).toBeNull();
    const released = (await state()).shepherd!;
    expect(released.members.some((m) => m.terminal === "x9")).toBe(false);
    expect(released.events.at(-1)).toMatchObject({ type: "left", terminal: "x9" });
    c.end();
  });

  it("gives the shepherd mod's model what the bridge's state says", async () => {
    const mod = (await import(
      pathToFileURL(path.join(ROOT, "mods", "shepherd", "bridge.js")).href
    )) as { Model: new () => Model };
    const { c, hello } = await startMock([
      "--shepherd",
      "--pace",
      "0.02",
      "--task",
      "Ship the greeting",
    ]);
    const model = new mod.Model();
    model.reset(hello.state);
    let fed = 0;
    /** Asks for the state and feeds the model every notification sent before the answer. */
    const snap = async (): Promise<State> => {
      const res = await c.request("state");
      const end = c.received.indexOf(res);
      for (const m of c.received.slice(fed, end)) if (m.method) model.apply(m.method, m.params);
      fed = end;
      return res.result as State;
    };
    await c.notification("turn.start", (p: { source: string }) => p.source === "task");
    await c.call("prompt", { text: "and say it loudly" });
    await c.notification("turn.start", (p: { source: string }) => p.source === "socket");
    await c.notification("shepherd.event", (p: { event: SwarmEvent }) => p.event.type === "exit");
    let snapshot = await snap();
    expect(model.goal).toBe("Ship the greeting");
    expect(model.latest).toBe("and say it loudly");
    expect(model.shepherd).toEqual(snapshot.shepherd);
    expect(model.state.status).toEqual(snapshot.status);
    expect(model.state.running).toBe(snapshot.running);
    expect(model.state.queued).toBe(snapshot.queued);
    expect(model.shepherd.events.some((e) => e.batch !== null)).toBe(true);

    // Nothing announces what Stop dropped: the fold alone misses it, a refresh does not.
    await c.call("shepherd.pause");
    await until(
      "held events",
      async () => ((await c.call("state")) as State).shepherd!.pending > 0,
    );
    await c.call("shepherd.stop");
    await c.notification("status", (p: { state: string; msg?: string }) => p.msg === "stopped");
    snapshot = await snap();
    expect(snapshot.shepherd!.events.some((e) => e.dropped)).toBe(true);
    expect(model.shepherd.events.some((e) => e.dropped)).toBe(false);
    model.refresh(snapshot);
    expect(model.shepherd).toEqual(snapshot.shepherd);
    expect(model.goal).toBe("Ship the greeting");
    expect(model.latest).toBe("and say it loudly");
    c.end();
  });

  it("plays its round of events once without --loop", async () => {
    const { c } = await startMock(["--shepherd", "--pace", "0.02"]);
    const events = async () => ((await c.call("state")) as State).shepherd!.events;
    const lastExits = async () =>
      (await events()).filter((e) => e.type === "exit" && e.terminal === "mock-4").length;
    await until("the round's last event", async () => (await lastExits()) === 1);
    // A round takes about 0.6 s at this pace: three more would have played by now.
    await sleep(2000);
    expect(await lastExits()).toBe(1);
    expect(
      (await events()).filter((e) => e.type === "done" && e.terminal === "mock-1").length,
    ).toBe(1);
  });

  it("shows a --gsd shepherd's suggestion and a held member", async () => {
    const { c } = await startMock(["--shepherd", "--pace", "0.02"]);
    const held = await c.notification("shepherd.members", (p: { members: Member[] }) =>
      p.members.some((m) => m.held),
    );
    expect((held.params as { members: Member[] }).members.find((m) => m.held)).toMatchObject({
      terminal: "mock-3",
      held: { rule: "stall" },
    });
    const done = (await c.call("state")) as State;
    const event = done.shepherd!.events.find((e) => e.next)!;
    expect(event).toMatchObject({ type: "done", terminal: "mock-3", kind: "tui" });
    expect(event.next).toMatchObject({ action: "inbox", rule: "stall", workflow: "core" });
    const turn = await c.notification(
      "turn.start",
      (p: { source: string; text: string }) => p.source === "event" && p.text.includes("<next "),
    );
    expect((turn.params as { text: string }).text).toContain(
      '<next action="inbox" rule="stall" reason="last 2 advances left the state unchanged" workflow="core" phase="04"/>',
    );
    c.end();
  });

  it("marks an event turn for the acp pane, live and from a snapshot", async () => {
    const mod = (await import(pathToFileURL(path.join(ROOT, "mods", "acp", "bridge.js")).href)) as {
      Model: new () => AcpModel;
      eventSummary(text: string): { count: number; events: { type: string; terminal: string }[] };
    };
    const { c, hello } = await startMock(["--shepherd", "--pace", "0.02", "--task", "Ship it"]);
    const live = new mod.Model();
    live.reset(hello.state);
    const start = (
      await c.notification("turn.start", (p: { source: string }) => p.source === "event")
    ).params as { text: string };
    // The mock starts its task 300 ms in, after the first events.
    await c.notification("turn.start", (p: { source: string }) => p.source === "task");
    const res = await c.request("state");
    for (const m of c.received.slice(0, c.received.indexOf(res)))
      if (m.method) live.apply(m.method, m.params);
    const late = new mod.Model();
    late.reset(res.result);
    for (const model of [live, late]) {
      const users = model.turns.flatMap((t) => t.items.filter((i) => i.kind === "user"));
      expect(users.find((i) => i.text === "Ship it")?.source).toBe("task");
      const card = users.find((i) => i.text === start.text);
      expect(card?.source).toBe("event");
      // One user item per turn: the event prompt is not drawn twice.
      const turn = model.turns.find((t) => t.items.includes(card!))!;
      expect(turn.items.filter((i) => i.kind === "user")).toHaveLength(1);
    }
    const summary = mod.eventSummary(start.text);
    expect(summary.count).toBeGreaterThan(0);
    expect(summary.events).toHaveLength(summary.count);
    expect(summary.events.every((e) => e.type && e.terminal.startsWith("mock-"))).toBe(true);
    c.end();
  });

  it("follows a prompt about the background with a turn of its own, which the acp pane marks", async () => {
    const mod = (await import(pathToFileURL(path.join(ROOT, "mods", "acp", "bridge.js")).href)) as {
      Model: new () => AcpModel;
    };
    const { c, hello } = await startMock(["--pace", "0.05"]);
    const live = new mod.Model();
    live.reset(hello.state);
    await c.call("prompt", { text: "run the tests in the background" });
    const own = await c.notification("turn.start", (p: { source: string }) => p.source === "agent");
    expect(own.params).toEqual({ turn: 2, text: "", source: "agent" });
    const end = await c.notification("turn.end", (p: { turn: number }) => p.turn === 2);
    expect(end.params).toEqual({ turn: 2, stopReason: "end_turn" });
    const res = await c.request("state");
    for (const m of c.received.slice(0, c.received.indexOf(res)))
      if (m.method) live.apply(m.method, m.params);
    const late = new mod.Model();
    late.reset(res.result);
    for (const model of [live, late]) {
      const turn = model.turns.find((t) =>
        t.items.some((i) => i.kind === "user" && i.source === "agent"),
      )!;
      expect(turn.items.filter((i) => i.kind === "user")).toEqual([
        expect.objectContaining({ text: "", source: "agent" }),
      ]);
      expect(turn.items.some((i) => i.kind === "agent" && i.text?.includes("42 tests"))).toBe(true);
    }
    c.end();
  });

  it("reads an event prompt's count and events for the card", async () => {
    const mod = (await import(pathToFileURL(path.join(ROOT, "mods", "acp", "bridge.js")).href)) as {
      eventSummary(text: unknown): { count: number; events: { type: string; terminal: string }[] };
    };
    const text = [
      '<swarm-events count="2">',
      '<event type="done" terminal="t12" name="tests" agent="claude-acp" kind="bridge" via="child" turn="2">',
      "All 119 tests pass.",
      "</event>",
      '<event type="exit" terminal="t14" agent="claude" kind="tui" via="adopted" reason="killed" code="1"/>',
      "</swarm-events>",
    ].join("\n");
    expect(mod.eventSummary(text)).toEqual({
      count: 2,
      events: [
        { type: "done", terminal: "t12" },
        { type: "exit", terminal: "t14" },
      ],
    });
    // A reply that quotes an event adds none: the body of an event is not read.
    const quoting = [
      '<swarm-events count="1">',
      '<event type="done" terminal="t12" agent="claude-acp" kind="bridge" via="child" turn="2">',
      "I saw this earlier:",
      '<event type="exit" terminal="t99" agent="claude" kind="tui" via="child"/>',
      '<event type="done" terminal="t98" agent="claude" kind="tui" via="child">',
      "&lt;/event>",
      "</event>",
      "</swarm-events>",
    ].join("\n");
    expect(mod.eventSummary(quoting)).toEqual({
      count: 1,
      events: [{ type: "done", terminal: "t12" }],
    });
    // Not an event prompt: nothing to count.
    expect(mod.eventSummary("hello")).toEqual({ count: 0, events: [] });
    expect(mod.eventSummary(undefined)).toEqual({ count: 0, events: [] });
  });
});
