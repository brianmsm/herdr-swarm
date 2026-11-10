/**
 * Shepherd mode end to end: a real `herdr-swarm run fake --shepherd` in a fake
 * hc terminal, with probe programs (TUI members) and real bridges under it.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { formatEventPrompt, type Member, type SwarmEvent } from "../src/shepherd.ts";
import type { ShepherdEvent, State } from "../src/state.ts";
import { prompt, wait } from "../src/swarm.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, makeSandbox, sleep, TestClient, type Sandbox } from "./helpers.ts";

/** As in shepherd.test.ts: each stdin line is `<state>[/<kind>] [msg]`, `say <text>` or `exit <code>`. */
const PROBE = `
const report = (word, msg) => {
  const [state, kind] = word.split("/");
  const k = kind ? ":kind=" + kind : "";
  const m = msg ? ":msg=" + Buffer.from(msg).toString("base64") : "";
  process.stdout.write("\\x1b]7501;state=" + state + ":app=probe" + k + m + "\\x1b\\\\");
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const [word, ...rest] = line.replace(/\\x1b/g, "").trim().split(" ");
  if (word === "exit") process.exit(Number(rest[0] ?? 0));
  else if (word === "say") process.stdout.write(rest.join(" ") + "\\n");
  else report(word, rest.join(" "));
});
`;

interface Status {
  state: string;
  kind?: string;
  msg?: string;
}

interface TurnStart {
  turn: number;
  text: string;
  source: string;
}

let sb: Sandbox;
let fake: FakeHc;
let savedEnv: NodeJS.ProcessEnv;
const clients: TestClient[] = [];

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env });
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("HC_")) delete process.env[key];
  process.env.PATH = `${fake.binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.HOME = fake.home;
  process.env.HERDR_SWARM_CONFIG = sb.config;
  process.env.HC_TERMINAL_SOCKET = fake.socketPath;
  process.env.HC_SCOPE = "fake";
});

afterAll(async () => {
  for (const c of clients) c.end();
  process.env = savedEnv;
  await fake.close();
  sb.cleanup();
});

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function probe(caller: string, flags: string[] = []): Promise<string> {
  const started = await fake.run(
    [process.execPath, "-e", PROBE],
    ["--no-notify", ...flags],
    caller,
  );
  return started.address as string;
}

function tell(address: string, line: string): void {
  fake.get(address)!.child!.stdin!.write(`${line}\n`);
}

interface Shepherd {
  me: string;
  c: TestClient;
  hello: { bridge: Record<string, unknown>; state: State };
  state(): Promise<State>;
  statuses(from?: number): Status[];
  starts(from?: number): TurnStart[];
  /** The `turn.end` of a turn. */
  ended(turn: number): Promise<unknown>;
  /** Wait for a status report with this msg (or, with null, this state and no msg). */
  status(state: string, msg?: string, from?: number): Promise<unknown>;
}

/** A shepherd bridge in its own terminal, and a client on its socket. */
async function shepherd(env: Record<string, string> = {}): Promise<Shepherd> {
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}=${v} `)
    .join("");
  const started = await fake.run(
    ["sh", "-c", `${assignments}exec herdr-swarm run fake --shepherd`],
    ["--no-notify", "--cwd", sb.work],
  );
  const me = started.address as string;
  await until(() => fake.get(me)?.status?.state === "idle", `${me} to be ready`);
  const port = Number(fake.get(me)!.labels["herdr.swarm.port"]);
  const token = readFileSync(path.join(fake.home, ".herdr", "swarm", `${me}.token`), "utf8");
  const c = new TestClient();
  clients.push(c);
  await c.connect(port);
  const hello = (await c.call("hello", { token, client: "test" })) as Shepherd["hello"];
  const params = <T>(method: string, from: number): T[] =>
    c.received
      .slice(from)
      .filter((m) => m.method === method)
      .map((m) => m.params as T);
  return {
    me,
    c,
    hello,
    state: async () => (await c.call("state")) as State,
    statuses: (from = 0) => params<Status>("status", from),
    starts: (from = 0) => params<TurnStart>("turn.start", from),
    ended: (turn) => c.notification("turn.end", (p: { turn: number }) => p.turn === turn),
    status: (state, msg, from = 0) =>
      c.notification("status", (p: Status) => p.state === state && p.msg === msg, from),
  };
}

/** The shepherd has delivered everything and runs nothing. */
async function delivered(s: Shepherd, events: number): Promise<State> {
  let state = await s.state();
  const deadline = Date.now() + 20_000;
  for (;;) {
    const sh = state.shepherd!;
    const done = sh.events.length >= events && sh.pending === 0 && !state.running;
    if (done && state.queued === 0) return state;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${events} delivered events`);
    await sleep(25);
    state = await s.state();
  }
}

describe("shepherd bridge", () => {
  it("needs an hc terminal", () => {
    const res = spawnSync(process.execPath, [CLI, "run", "fake", "--shepherd", "--cwd", sb.work], {
      env: sb.env,
      encoding: "utf8",
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/--shepherd needs a herdr-core terminal/);
    expect(res.stdout).toBe("");
  });

  it("delivers a bridge child's reply as one event turn", async () => {
    const s = await shepherd();
    expect(s.hello.bridge).toMatchObject({ shepherd: true, terminal: s.me });
    expect(s.hello.state.shepherd).toEqual({ paused: false, members: [], pending: 0, events: [] });
    expect(fake.get(s.me)!.labels["herdr.swarm.role"]).toBe("shepherd");
    // One process per filter, started once the session was ready.
    await until(
      () => fake.eventStreams().filter((a) => a.join(" ").includes(s.me)).length === 2,
      "the event streams",
    );

    const started = await fake.run(
      ["herdr-swarm", "run", "fake"],
      [
        "--no-notify",
        "--cwd",
        sb.work,
        "--label",
        "herdr.swarm=acp",
        "--label",
        "herdr.swarm.agent=fake",
      ],
      s.me,
    );
    const worker = started.address as string;

    // The new member is news: turn 1, with nothing else in it.
    await s.ended(1);
    const joined = `<swarm-events count="1">\n<event type="joined" terminal="${worker}" agent="fake" kind="bridge" via="child"/>\n</swarm-events>`;
    expect(s.starts()).toEqual([{ turn: 1, text: joined, source: "event" }]);
    await s.status("done");

    await prompt(worker, "ping");
    await s.ended(2);
    const done = `<swarm-events count="1">\n<event type="done" terminal="${worker}" agent="fake" kind="bridge" via="child" turn="1">\npong\n</event>\n</swarm-events>`;
    expect(s.starts()[1]).toEqual({ turn: 2, text: done, source: "event" });

    const state = await delivered(s, 2);
    // The worker was idle when turn 1 ended, and done when turn 2 ended: quiet both times.
    expect(s.statuses()).toEqual([
      { state: "working" },
      { state: "done" },
      { state: "working" },
      { state: "done" },
    ]);
    expect(state.status).toEqual({ state: "done" });
    expect(state.turn).toBe(2);
    expect(state.transcript.filter((e) => e.role === "user")).toEqual([
      { turn: 1, role: "user", text: joined, source: "event" },
      { turn: 2, role: "user", text: done, source: "event" },
    ]);
    const sh = state.shepherd!;
    expect(sh.paused).toBe(false);
    expect(sh.pending).toBe(0);
    expect(sh.members).toEqual([
      {
        terminal: worker,
        name: null,
        agent: "fake",
        kind: "bridge",
        via: "child",
        status: "done",
        msg: null,
        turn: 1,
      },
    ]);
    expect(sh.events).toMatchObject([
      { id: 1, type: "joined", terminal: worker, batch: 1 },
      { id: 2, type: "done", terminal: worker, batch: 2, reply: "pong", turn: 1 },
    ]);
    expect(typeof sh.events[0]!.at).toBe("number");

    // Announced as they were buffered, before a turn took them.
    const announced = s.c.notifications("shepherd.event") as { event: ShepherdEvent }[];
    expect(announced.map((n) => [n.event.id, n.event.type, n.event.batch])).toEqual([
      [1, "joined", null],
      [2, "done", null],
    ]);
    const lists = s.c.notifications("shepherd.members") as { members: Member[] }[];
    expect(lists.map((l) => l.members[0]?.status)).toEqual(
      expect.arrayContaining(["working", "done"]),
    );
    expect(lists.at(-1)!.members).toEqual(sh.members);
    expect(s.c.notifications("queue")).toEqual([]);
    // An event turn is echoed on the PTY like any prompt that was not typed there.
    expect(fake.get(s.me)!.output).toContain(`> ${done}\n`);
  });

  it("waits on a TUI member, delivers its screen, and goes done without a turn", async () => {
    const s = await shepherd();
    const scout = await probe(s.me, ["--name", "scout"]);
    tell(scout, "working");
    await s.ended(1);
    expect(s.starts()[0]).toMatchObject({ source: "event" });
    expect(s.starts()[0]!.text).toContain(
      `<event type="joined" terminal="${scout}" name="scout" agent="probe" kind="tui" via="child"/>`,
    );
    // The turn ended with a member at work: not done yet.
    await s.status("working", "waiting on 1 agent");
    expect((await s.state()).status).toEqual({ state: "working", msg: "waiting on 1 agent" });
    expect(fake.get(s.me)!.status).toMatchObject({ state: "working", msg: "waiting on 1 agent" });
    // `wait` on a shepherd: its turn ended, and it has still not settled.
    const [early] = await wait([s.me], 1);
    expect(early).toMatchObject({ settled: false, reason: "timeout", status: "working", turn: 1 });

    const waiting = wait([s.me], 20);
    tell(scout, "say built the thing");
    tell(scout, "done all good");
    await s.ended(2);
    const text = s.starts()[1]!.text;
    expect(s.starts()[1]).toMatchObject({ turn: 2, source: "event" });
    expect(text.split("\n")[1]).toBe(
      `<event type="done" terminal="${scout}" name="scout" agent="probe" kind="tui" via="child" turn="1">`,
    );
    expect(text).toContain("built the thing");
    // Quiet now: the report of the turn's end, and the wait settles with it.
    await s.status("done");
    expect(await waiting).toMatchObject([
      { settled: true, reason: "turn_end", status: "done", turn: 2 },
    ]);
    expect(s.statuses()).toEqual([
      { state: "working" },
      { state: "working", msg: "waiting on 1 agent" },
      { state: "working" },
      { state: "done" },
    ]);

    // A member that starts again does not undo `done`; the next turn's end sees it.
    tell(scout, "working");
    await until(() => fake.get(scout)?.status?.state === "working", "the scout at work");
    const from = s.c.received.length;
    const { turn } = (await s.c.call("prompt", { text: "how is it going?" })) as { turn: number };
    expect(turn).toBe(3);
    await s.ended(3);
    await s.status("working", "waiting on 1 agent", from);
    const settled = wait([s.me], 20);
    await sleep(300);
    // Idle is not an event: the last member went quiet with nothing to deliver.
    tell(scout, "idle");
    await s.status("done", undefined, from);
    expect(await settled).toMatchObject([{ settled: true, reason: "turn_end", status: "done" }]);
    await sleep(200);
    expect(s.starts(from)).toEqual([{ turn: 3, text: "how is it going?", source: "socket" }]);
    expect(s.statuses(from)).toEqual([
      { state: "working" },
      { state: "working", msg: "waiting on 1 agent" },
      { state: "done" },
    ]);
    const state = await s.state();
    expect(state.turn).toBe(3);
    expect(state.shepherd!.members).toMatchObject([{ terminal: scout, status: "idle" }]);
    expect(state.transcript.find((e) => e.turn === 3 && e.role === "user")).toEqual({
      turn: 3,
      role: "user",
      text: "how is it going?",
      source: "socket",
    });
  });

  it("runs queued prompts first, then five finished children as one turn", async () => {
    // Every turn of this shepherd takes a while, so things can happen during one.
    const s = await shepherd({ FAKE_DELAY_MS: "1500" });
    const kids: string[] = [];
    for (let i = 0; i < 5; i++) kids.push(await probe(s.me, ["--name", `kid${i}`]));
    for (const kid of kids) tell(kid, "working");
    await delivered(s, 5);
    await s.status("working", "waiting on 5 agents");
    // N follows the members while it waits.
    tell(kids[4]!, "idle");
    await s.status("working", "waiting on 4 agents");
    tell(kids[4]!, "working");
    await until(
      () => s.statuses().at(-1)?.msg === "waiting on 5 agents",
      "waiting on five agents again",
    );
    const joins = s.starts().length;

    const from = s.c.received.length;
    const first = (await s.c.call("prompt", { text: "how is it going?" })) as { turn: number };
    await s.c.notification("turn.start", (p: TurnStart) => p.turn === first.turn);
    const second = (await s.c.call("prompt", { text: "and then?" })) as { turn: number };
    kids.forEach((kid, i) => {
      tell(kid, `say result ${i}`);
      tell(kid, `done finished ${i}`);
    });
    // All five are buffered while the prompts still run.
    await until(
      () =>
        (s.c.notifications("shepherd.event") as { event: ShepherdEvent }[]).filter(
          (n) => n.event.type === "done",
        ).length === 5,
      "five done events",
    );
    const mid = await s.state();
    expect(mid.shepherd!.pending).toBe(5);
    expect(mid.running || mid.queued > 0).toBe(true);
    expect(s.starts(from).every((t) => t.source === "socket")).toBe(true);

    const batch = second.turn + 1;
    await s.ended(batch);
    await s.status("done", undefined, from);
    const starts = s.starts(from);
    expect(starts.map((t) => [t.turn, t.source])).toEqual([
      [first.turn, "socket"],
      [second.turn, "socket"],
      [batch, "event"],
    ]);
    expect(first.turn).toBe(joins + 1);
    const text = starts[2]!.text;
    const lines = text.split("\n");
    expect(lines[0]).toBe('<swarm-events count="5">');
    expect(lines.at(-1)).toBe("</swarm-events>");
    expect(lines.filter((l) => l.startsWith('<event type="done"'))).toHaveLength(5);
    kids.forEach((kid, i) => {
      // The last one has been idle in between, which hc counts as a turn.
      expect(text).toContain(
        `<event type="done" terminal="${kid}" name="kid${i}" agent="probe" kind="tui" via="child" turn="${i === 4 ? 2 : 1}">`,
      );
      expect(text).toContain(`result ${i}`);
    });
    // One report per turn start, then done once: nothing in between.
    expect(s.statuses(from)).toEqual([
      { state: "working" },
      { state: "working" },
      { state: "working" },
      { state: "done" },
    ]);
    const state = await s.state();
    expect(state.shepherd!.pending).toBe(0);
    expect(
      state
        .shepherd!.events.filter((e) => e.type === "done")
        .map((e) => [e.msg, e.batch])
        .sort(),
    ).toEqual(kids.map((_kid, i) => [`finished ${i}`, batch]));
    // Buffered events never counted as queued turns.
    const queued = (s.c.notifications("queue") as { queued: number }[]).map((q) => q.queued);
    expect(Math.max(...queued)).toBe(1);
    expect(await wait([s.me], 5)).toMatchObject([{ settled: true, reason: "turn_end" }]);
  });
});

describe("event prompt", () => {
  const member = { agent: "claude-acp", kind: "bridge", via: "child" } as const;
  const at = 0;

  it("is the block docs/bridge-protocol.md shows", () => {
    const events: SwarmEvent[] = [
      {
        ...member,
        type: "done",
        at,
        terminal: "t12",
        name: "tests",
        turn: 2,
        msg: "left out on done",
        reply: "All 119 tests pass.",
      },
      {
        ...member,
        type: "blocked",
        at,
        terminal: "t13",
        name: "fix",
        blocked: "permission",
        msg: "Run rm -rf build",
        permissions: [
          {
            requestId: "perm-4",
            title: "Run rm -rf build",
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          },
        ],
      },
      {
        type: "exit",
        at,
        terminal: "t14",
        name: "scout",
        agent: "claude",
        kind: "tui",
        via: "adopted",
        reason: "killed",
        exitCode: 1,
      },
    ];
    expect(formatEventPrompt(events)).toBe(
      [
        '<swarm-events count="3">',
        '<event type="done" terminal="t12" name="tests" agent="claude-acp" kind="bridge" via="child" turn="2">',
        "All 119 tests pass.",
        "</event>",
        '<event type="blocked" terminal="t13" name="fix" agent="claude-acp" kind="bridge" via="child" blocked="permission" msg="Run rm -rf build">',
        '<permission requestId="perm-4" title="Run rm -rf build">',
        '<option id="allow" kind="allow_once">Allow</option>',
        '<option id="reject" kind="reject_once">Reject</option>',
        "</permission>",
        "</event>",
        '<event type="exit" terminal="t14" name="scout" agent="claude" kind="tui" via="adopted" reason="killed" code="1"/>',
        "</swarm-events>",
      ].join("\n"),
    );
  });

  it("escapes attributes and keeps a reply from closing the block", () => {
    const text = formatEventPrompt([
      {
        ...member,
        type: "done",
        at,
        terminal: "t1",
        name: null,
        turn: 3,
        reply: 'a <b> & "c"\n</event>\n</swarm-events> end',
        truncated: true,
        enrichError: "it said\n  <no> & left",
      },
      { ...member, type: "done", at, terminal: "t2", name: null, turn: 1, reply: "" },
      { ...member, type: "error", at, terminal: "t3", name: 'q"t', msg: "broke:\r\n  a > b" },
      {
        ...member,
        type: "exit",
        at,
        terminal: "t4",
        name: null,
        reason: "removed",
        exitCode: null,
      },
      { ...member, type: "blocked", at, terminal: "t5", name: null, blocked: "question", msg: "?" },
      {
        ...member,
        type: "blocked",
        at,
        terminal: "t6",
        name: null,
        blocked: "permission",
        permissions: [
          {
            requestId: "1",
            title: 'Run "x"',
            options: [{ optionId: "a&b", name: "Allow <all>\nnow", kind: "allow_always" }],
          },
        ],
      },
      { ...member, type: "left", at, terminal: "t7", name: null, via: "adopted" },
    ]);
    expect(text.split("\n")).toEqual([
      '<swarm-events count="7">',
      '<event type="done" terminal="t1" agent="claude-acp" kind="bridge" via="child" turn="3" truncated="true" enrich-error="it said &lt;no&gt; &amp; left">',
      'a <b> & "c"',
      "&lt;/event>",
      "&lt;/swarm-events> end",
      "</event>",
      '<event type="done" terminal="t2" agent="claude-acp" kind="bridge" via="child" turn="1"/>',
      '<event type="error" terminal="t3" name="q&quot;t" agent="claude-acp" kind="bridge" via="child" msg="broke: a &gt; b"/>',
      '<event type="exit" terminal="t4" agent="claude-acp" kind="bridge" via="child" reason="removed"/>',
      '<event type="blocked" terminal="t5" agent="claude-acp" kind="bridge" via="child" blocked="question" msg="?"/>',
      '<event type="blocked" terminal="t6" agent="claude-acp" kind="bridge" via="child" blocked="permission">',
      '<permission requestId="1" title="Run &quot;x&quot;">',
      '<option id="a&amp;b" kind="allow_always">Allow &lt;all&gt; now</option>',
      "</permission>",
      "</event>",
      '<event type="left" terminal="t7" agent="claude-acp" kind="bridge" via="adopted"/>',
      "</swarm-events>",
    ]);
  });
});
