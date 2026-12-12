/**
 * The shepherd's watcher against the fake hc: members that are plain
 * programs (TUI) and real bridges, as children and adopted.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  EVENT_REPLY_CAP,
  hereAddress,
  isLiveShepherd,
  Watcher,
  type GsdAdvisor,
  type Member,
  type SwarmEvent,
  type WatcherOptions,
} from "../src/shepherd.ts";
import { Caps, type GsdNext } from "../src/gsd/next.ts";
import { hcGet, type HcEvent, type HcEventsSnapshot, type HcTerminal } from "../src/hc.ts";
import { answerPermission, lastAgentText, prompt } from "../src/swarm.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { makeSandbox, sleep, type Sandbox } from "./helpers.ts";

/**
 * A program for a terminal. Each stdin line is `<state>[/<kind>] [msg]`, a
 * status report; `say <text>` prints text; `exit <code>` ends it.
 */
const PROBE = `
const report = (word, msg) => {
  const [state, kind] = word.split("/");
  const k = kind ? ":kind=" + kind : "";
  const m = msg ? ":msg=" + Buffer.from(msg).toString("base64") : "";
  process.stdout.write("\\x1b]7501;state=" + state + ":app=probe" + k + m + "\\x1b\\\\");
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  // \`hc interrupt\` types an Escape.
  const [word, ...rest] = line.replace(/\\x1b/g, "").trim().split(" ");
  if (word === "exit") process.exit(Number(rest[0] ?? 0));
  else if (word === "say") process.stdout.write(rest.join(" ") + "\\n");
  else report(word, rest.join(" "));
});
`;

const LABEL = "herdr.swarm.shepherd";
const BRIDGE_LABELS = ["--label", "herdr.swarm=acp", "--label", "herdr.swarm.agent=fake"];

let sb: Sandbox;
let fake: FakeHc;
let savedEnv: NodeJS.ProcessEnv;
let watchers: Watcher[] = [];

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

afterEach(() => {
  for (const w of watchers) w.close();
  watchers = [];
});

afterAll(async () => {
  process.env = savedEnv;
  await fake.close();
  sb.cleanup();
});

/** Start the probe program in a terminal; its address. */
async function probe(caller?: string, flags: string[] = []): Promise<string> {
  const started = await fake.run(
    [process.execPath, "-e", PROBE],
    ["--no-notify", ...flags],
    caller,
  );
  return started.address as string;
}

/**
 * A program for a template: the probe, except that hc's first message (a
 * line holding `<hc`) makes it report `working`, as a TUI that got its task,
 * and that it ignores what is no state. With the argument `ready` it reports
 * `idle` at once; without, nothing until told, as a TUI behind a dialog.
 */
const TUI = `
const STATES = ["idle", "working", "blocked", "done", "error"];
const report = (state) => process.stdout.write("\\x1b]7501;state=" + state + ":app=probe\\x1b\\\\");
if (process.argv[2] === "ready") report("idle");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const word = line.trim();
  if (line.includes("<hc")) report("working");
  else if (STATES.includes(word)) report(word);
});
`;

/** Write the templates `dialog` (silent) and `tui` (ready at once); hc reads them at each launch. */
function tuiTemplates(): void {
  const program = path.join(sb.dir, "tui-probe.cjs");
  writeFileSync(program, TUI);
  const dir = path.join(fake.home, ".config", "herdr-core", "templates");
  mkdirSync(dir, { recursive: true });
  for (const [name, arg] of [
    ["dialog", ""],
    ["tui", " ready"],
  ]) {
    writeFileSync(
      path.join(dir, `${name}.md`),
      `---\nname: ${name}\ncommand: "${process.execPath}" "${program}"${arg}\n---\nYou are a TUI.\n`,
    );
  }
}

/** Type a line into a terminal's program. */
function tell(address: string, line: string): void {
  fake.get(address)!.child!.stdin!.write(`${line}\n`);
}

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** A bridge with the fake agent under `parent`, labelled as `spawn` labels one. */
async function bridge(
  parent: string | undefined,
  flags: string[] = BRIDGE_LABELS,
): Promise<string> {
  const started = await fake.run(
    ["herdr-swarm", "run", "fake"],
    ["--no-notify", "--cwd", sb.work, ...flags],
    parent,
  );
  const address = started.address as string;
  await until(() => fake.get(address)?.status?.state === "idle", `${address} to be ready`);
  return address;
}

/** A bridge whose fake agent sees `env`, started through a shell: it labels itself once it runs. */
async function bridgeWithEnv(
  parent: string,
  env: Record<string, string>,
  args: string[] = [],
): Promise<string> {
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const line = `${assignments} exec herdr-swarm run fake ${args.join(" ")}`;
  const started = await fake.run(["sh", "-c", line], ["--no-notify", "--cwd", sb.work], parent);
  const address = started.address as string;
  await until(() => fake.get(address)?.status?.state === "idle", `${address} to be ready`);
  return address;
}

interface Watched {
  me: string;
  watcher: Watcher;
  events: SwarmEvent[];
  memberLists: Member[][];
  /** The events of one type, about one terminal when given. */
  of(type: string, terminal?: string): SwarmEvent[];
  /** Wait for the nth (default first) event of a type about a terminal. */
  next(type: string, terminal: string, n?: number): Promise<SwarmEvent>;
}

/** A shepherd terminal (a probe) and a started watcher for it. */
async function watch(opts: WatcherOptions = {}, me?: string): Promise<Watched> {
  const address = me ?? (await probe());
  const events: SwarmEvent[] = [];
  const memberLists: Member[][] = [];
  const watcher = new Watcher(address, {
    joinSettleMs: 5000,
    // The probes run in this repo: without this every pair of them shares a checkout.
    checkoutOf: () => Promise.resolve(null),
    ...opts,
    onEvent: (e) => events.push(e),
    onMembers: (m) => memberLists.push(m),
  });
  watchers.push(watcher);
  watcher.start();
  await watcher.ready();
  const of = (type: string, terminal?: string): SwarmEvent[] =>
    events.filter((e) => e.type === type && (terminal === undefined || e.terminal === terminal));
  return {
    me: address,
    watcher,
    events,
    memberLists,
    of,
    next: async (type, terminal, n = 1) => {
      await until(() => of(type, terminal).length >= n, `${type} #${n} about ${terminal}`);
      return of(type, terminal)[n - 1]!;
    },
  };
}

/** Nothing more arrives: give late events a moment, then compare. */
async function settled(w: Watched): Promise<string[]> {
  await sleep(300);
  return w.events.map((e) => `${e.type} ${e.terminal}`);
}

describe("shepherd watcher", () => {
  it("runs one hc events process per filter and ends them on close", async () => {
    const w = await watch();
    const mine = (): string[][] =>
      fake
        .eventStreams()
        .filter((args) => args.some((a) => a === w.me || a === `${LABEL}=${w.me}`));
    // Two processes: the fake, like hc's help text, gives a stream with both filters
    // only the terminals that pass both.
    expect(mine().sort((x, y) => x[1]!.localeCompare(y[1]!))).toEqual([
      ["--json", "--children-of", w.me],
      ["--json", "--label", `${LABEL}=${w.me}`],
    ]);
    expect(w.watcher.members()).toEqual([]);
    expect(w.watcher.working()).toBe(0);
    w.watcher.close();
    await until(() => mine().length === 0, "the streams to end");
  });

  it("follows a TUI child from its first report to its exit", async () => {
    const w = await watch();
    const child = await probe(w.me, ["--name", "scout"]);
    // Tracked at once; `joined` waits for the first status report.
    await until(() => w.watcher.members().length === 1, "the member");
    expect(w.events).toEqual([]);

    tell(child, "working");
    const joined = await w.next("joined", child);
    expect(joined).toMatchObject({
      type: "joined",
      terminal: child,
      name: "scout",
      agent: "probe",
      kind: "tui",
      via: "child",
    });
    expect(typeof joined.at).toBe("number");
    await until(() => w.watcher.working() === 1, "working");
    expect(w.watcher.members()).toEqual([
      {
        terminal: child,
        name: "scout",
        agent: "probe",
        kind: "tui",
        via: "child",
        status: "working",
        msg: null,
        turn: 0,
      },
    ]);

    tell(child, "say all 119 tests pass");
    tell(child, "done all good");
    const done = await w.next("done", child);
    expect(done).toMatchObject({ msg: "all good", turn: 1, kind: "tui", via: "child" });
    // The reply of a TUI member is its screen.
    expect(done.reply).toContain("all 119 tests pass");
    expect(done.truncated).toBeUndefined();
    expect(done.enrichError).toBeUndefined();
    expect(w.watcher.working()).toBe(0);

    // hc repeats reports; idle and working are tracked, not events.
    tell(child, "done all good");
    tell(child, "idle");
    tell(child, "working");
    await until(() => w.watcher.working() === 1, "working again");
    expect(w.of("done")).toHaveLength(1);
    tell(child, "done second");
    expect(await w.next("done", child, 2)).toMatchObject({ msg: "second", turn: 2 });

    tell(child, "working");
    tell(child, "blocked/question which branch?");
    const blocked = await w.next("blocked", child);
    expect(blocked).toMatchObject({ blocked: "question", msg: "which branch?" });
    expect(blocked.permissions).toBeUndefined();
    tell(child, "blocked/question which branch?");

    tell(child, "error it broke");
    expect(await w.next("error", child)).toMatchObject({ msg: "it broke" });
    expect(w.watcher.members()[0]).toMatchObject({ status: "error", msg: "it broke", turn: 3 });

    await fake.cli(["kill", child]);
    const exit = await w.next("exit", child);
    expect(exit).toMatchObject({ reason: "killed", exitCode: null, name: "scout", agent: "probe" });
    expect(w.watcher.members()).toEqual([]);
    await fake.cli(["rm", child]);
    expect(await settled(w)).toEqual(
      ["joined", "done", "done", "blocked", "error", "exit"].map((type) => `${type} ${child}`),
    );
    // Every change of the member list was announced, the last one empty.
    expect(w.memberLists.at(-1)).toEqual([]);
    expect(w.memberLists.some((list) => list[0]?.status === "blocked")).toBe(true);
  });

  it("reports an exit code, ignores grandchildren and never reports itself", async () => {
    const w = await watch({ joinSettleMs: 100 });
    const child = await probe(w.me);
    // No status report: `joined` goes out after the settle time, named by the program.
    expect(await w.next("joined", child)).toMatchObject({
      agent: path.basename(process.execPath),
      kind: "tui",
    });
    const grandchild = await probe(child);
    tell(grandchild, "working");
    tell(grandchild, "done deep");
    tell(w.me, "working");
    tell(w.me, "done me");
    await until(() => fake.get(grandchild)?.status?.state === "done", "the grandchild");
    await until(() => fake.get(w.me)?.status?.state === "done", "the shepherd");

    tell(child, "exit 3");
    expect(await w.next("exit", child)).toMatchObject({ reason: "exited", exitCode: 3 });
    expect(await settled(w)).toEqual([`joined ${child}`, `exit ${child}`]);
  });

  it("emits joined before whatever else a quick child does", async () => {
    const w = await watch();
    const child = await probe(w.me, ["--rm"]);
    await until(() => w.watcher.members().length === 1, "the member");
    tell(child, "exit 0");
    await w.next("exit", child);
    expect(await settled(w)).toEqual([`joined ${child}`, `exit ${child}`]);
  });

  it("says in joined that hc could not send a template member's task, and ready on its first idle", async () => {
    tuiTemplates();
    fake.settings.statusWaitMs = 600;
    try {
      const w = await watch({ joinSettleMs: 100, firstMessagePollMs: 50 });
      const launch = fake.run(["dialog", "fix the bug"], ["--no-notify", "--name", "ui"], w.me);
      await until(() => w.watcher.members().length === 1, "the member");
      // Past the settle time, hc is still trying: `joined` waits for its verdict.
      await sleep(300);
      expect(w.events).toEqual([]);
      expect(w.watcher.settling()).toBe(true);
      const started = await launch;
      const child = started.address as string;
      const reason = `it never reported its status, so it may be showing a dialog; check its screen (hc read ${child}), then hc send ${child}`;
      expect(started.first_message).toEqual({ sent: false, reason });
      expect((await hcGet(child)).first_message).toEqual({ sent: false, reason });

      const joined = await w.next("joined", child);
      expect(joined).toMatchObject({
        terminal: child,
        name: "ui",
        agent: "dialog",
        kind: "tui",
        via: "child",
        task: "not sent",
        reason,
      });
      expect(w.watcher.settling()).toBe(false);
      // The member list says so too, for the console's "Needs you".
      expect(w.watcher.members()[0]).toMatchObject({ terminal: child, task: "not sent" });

      // A watcher that starts now reads the same from its snapshot.
      const late = await watch({}, w.me);
      expect(await late.next("joined", child)).toMatchObject({ task: "not sent", reason });

      // The dialog is gone: the member is at its prompt, without a task.
      tell(child, "idle");
      const ready = await w.next("ready", child);
      expect(ready).toMatchObject({ terminal: child, name: "ui", kind: "tui", task: "not sent" });
      expect(ready.reason).toBeUndefined();
      await late.next("ready", child);
      expect(w.watcher.members()[0]!.task).toBeUndefined();
      expect(late.watcher.members()[0]!.task).toBeUndefined();

      // A watcher that first sees it idle, never prompted: joined and ready together.
      const later = await watch({}, w.me);
      expect(await later.next("joined", child)).toMatchObject({ task: "not sent", reason });
      expect(await later.next("ready", child)).toMatchObject({ task: "not sent" });
      expect(later.watcher.members()[0]!.task).toBeUndefined();

      // Once: neither a repeated report nor a later turn's end is another.
      tell(child, "idle");
      tell(child, "working");
      tell(child, "idle");
      await until(() => w.watcher.members()[0]?.turn === 1, "the turn");
      expect(await settled(w)).toEqual([`joined ${child}`, `ready ${child}`]);
      expect(await settled(late)).toEqual([`joined ${child}`, `ready ${child}`]);
      expect(await settled(later)).toEqual([`joined ${child}`, `ready ${child}`]);
      // After a turn it is a member like any other: a new watcher has nothing to add.
      const last = await watch({}, w.me);
      expect((await last.next("joined", child)).task).toBeUndefined();
      expect(await settled(last)).toEqual([`joined ${child}`]);
    } finally {
      fake.settings.statusWaitMs = 5000;
    }
  });

  it("has nothing to add when the task arrived after all, or was sent", async () => {
    tuiTemplates();
    fake.settings.statusWaitMs = 300;
    try {
      const w = await watch({ joinSettleMs: 100, firstMessagePollMs: 50 });
      const silent = (await fake.run(["dialog", "fix it"], ["--no-notify"], w.me))
        .address as string;
      expect(await w.next("joined", silent)).toMatchObject({ task: "not sent" });
      // Its first status is `working`: someone gave it the task.
      tell(silent, "working");
      await until(() => w.watcher.working() === 1, "working");
      tell(silent, "idle");
      await until(() => w.watcher.members()[0]?.status === "idle", "idle");

      // hc sent this one its first message.
      const started = await fake.run(["tui", "fix it"], ["--no-notify"], w.me);
      const fine = started.address as string;
      expect(started.first_message).toMatchObject({ sent: true });
      const joined = await w.next("joined", fine);
      expect(joined.task).toBeUndefined();
      expect(joined.reason).toBeUndefined();
      await until(() => w.watcher.working() === 1, "the task at work");
      tell(fine, "idle");
      await until(() => w.watcher.working() === 0, "idle");
      expect(await settled(w)).toEqual([`joined ${silent}`, `joined ${fine}`]);
    } finally {
      fake.settings.statusWaitMs = 5000;
    }
  });

  it("reports ready when hc gave up after joined went out", async () => {
    tuiTemplates();
    fake.settings.statusWaitMs = 500;
    try {
      const w = await watch({ joinSettleMs: 50, firstMessagePollMs: 20, firstMessageWaitMs: 150 });
      const launch = fake.run(["dialog", "fix it"], ["--no-notify"], w.me);
      await until(() => w.events.length === 1, "joined");
      // The watcher stopped waiting before hc did: a plain `joined`.
      expect(w.events[0]).toMatchObject({ type: "joined" });
      expect(w.events[0]!.task).toBeUndefined();
      const child = (await launch).address as string;
      tell(child, "idle");
      expect(await w.next("ready", child)).toMatchObject({ task: "not sent" });
      expect(await settled(w)).toEqual([`joined ${child}`, `ready ${child}`]);
    } finally {
      fake.settings.statusWaitMs = 5000;
    }
  });

  it("fetches a bridge member's reply and its pending permissions", async () => {
    const w = await watch();
    const worker = await bridge(w.me);
    expect(await w.next("joined", worker)).toMatchObject({
      agent: "fake",
      kind: "bridge",
      via: "child",
      name: null,
    });
    await prompt(worker, "ping");
    const done = await w.next("done", worker);
    expect(done).toMatchObject({ reply: "pong", turn: 1, kind: "bridge" });
    expect(done.msg).toBeUndefined();

    // Started through a shell, the bridge labels itself after `created`: the member
    // is still announced as a bridge.
    const asker = await bridgeWithEnv(w.me, { FAKE_PERMISSION: "1" }, ["--permissions", "parent"]);
    expect(await w.next("joined", asker)).toMatchObject({ agent: "fake", kind: "bridge" });
    await prompt(asker, "ping");
    const blocked = await w.next("blocked", asker);
    expect(blocked.blocked).toBe("permission");
    expect(blocked.msg).toBeTruthy();
    expect(blocked.permissions).toHaveLength(1);
    const request = blocked.permissions![0]!;
    expect(request.title).toBe(blocked.msg);
    expect(request.options.map((o) => o.optionId)).toContain("allow");
    expect(Object.keys(request.options[0]!).sort()).toEqual(["kind", "name", "optionId"]);

    await answerPermission(asker, request.requestId, "allow");
    expect(await w.next("done", asker)).toMatchObject({ reply: "pong (allow)" });
    expect(w.of("blocked")).toHaveLength(1);
  });

  it("hears a bridge member's turn of its own end as done, with that turn's reply", async () => {
    // As Claude Code goes on by itself when a background task it started ends: later than
    // the shepherd takes to fetch the first turn's reply.
    const w = await watch();
    const worker = await bridgeWithEnv(w.me, {
      FAKE_LATE_TEXT: "' The build passed.'",
      FAKE_LATE_DELAY_MS: "1500",
    });
    await w.next("joined", worker);
    await prompt(worker, "ping");
    expect(await w.next("done", worker)).toMatchObject({ reply: "pong", turn: 1 });
    expect(await w.next("done", worker, 2)).toMatchObject({
      reply: " The build passed.",
      turn: 2,
      kind: "bridge",
    });
  });

  it("fetches the reply of the turn that ended, not of one that started since", async () => {
    const w = await watch();
    // The agent's own turn starts at once and runs on: its text is out, its end is not.
    const worker = await bridgeWithEnv(w.me, {
      FAKE_LATE_TEXT: "' Still at it.'",
      FAKE_LATE_END: "quiet",
      HERDR_SWARM_AGENT_QUIET_MS: "20000",
    });
    await w.next("joined", worker);
    await prompt(worker, "ping");
    await w.next("done", worker);
    await until(() => fake.get(worker)?.status?.state === "working", "its own turn");
    await sleep(200);
    expect(await lastAgentText(worker)).toBe("pong");
  });

  it("caps a long reply and keeps an event whose details cannot be fetched", async () => {
    const w = await watch();
    const talker = await probe(w.me);
    tell(talker, "working");
    for (let i = 0; i < 60; i++)
      tell(talker, `say ${String(i).padStart(3, "0")} ${"x".repeat(96)}`);
    tell(talker, "say the end");
    tell(talker, "done");
    const long = await w.next("done", talker);
    expect(long.truncated).toBe(true);
    expect(long.reply).toHaveLength(EVENT_REPLY_CAP);
    expect(long.reply!.endsWith("the end")).toBe(true);

    // Labelled as a bridge, with no socket behind it: the fetch fails, the event goes out.
    const broken = await probe(w.me, ["--label", "herdr.swarm=acp"]);
    tell(broken, "working");
    tell(broken, "done half");
    const done = await w.next("done", broken);
    expect(done).toMatchObject({ kind: "bridge", msg: "half", turn: 1 });
    expect(done.reply).toBeUndefined();
    expect(done.enrichError).toBeTruthy();
    tell(broken, "working");
    tell(broken, "blocked/permission Run rm");
    const blocked = await w.next("blocked", broken);
    expect(blocked).toMatchObject({ blocked: "permission", msg: "Run rm" });
    expect(blocked.permissions).toBeUndefined();
    expect(blocked.enrichError).toBeTruthy();
  });

  it("takes a labelled terminal as an adopted member and lets it go with the label", async () => {
    const w = await watch();
    const loner = await probe(undefined, ["--name", "loner"]);
    tell(loner, "working");
    await until(() => fake.get(loner)?.status?.state === "working", "the loner");

    await fake.cli(["label", loner, `${LABEL}=${w.me}`]);
    expect(await w.next("joined", loner)).toMatchObject({
      name: "loner",
      agent: "probe",
      kind: "tui",
      via: "adopted",
    });
    expect(w.watcher.members()).toMatchObject([
      { terminal: loner, via: "adopted", status: "working" },
    ]);
    tell(loner, "done adopted");
    expect(await w.next("done", loner)).toMatchObject({ via: "adopted", msg: "adopted" });

    await fake.cli(["label", loner, `${LABEL}=`]);
    expect(await w.next("left", loner)).toMatchObject({ via: "adopted", name: "loner" });
    expect(w.watcher.members()).toEqual([]);
    tell(loner, "working");
    tell(loner, "done alone");
    await until(() => fake.get(loner)?.status?.msg === "alone", "the loner again");
    expect(await settled(w)).toEqual([`joined ${loner}`, `done ${loner}`, `left ${loner}`]);
  });

  it("adopt names the other members on the same checkout, and refuses nothing (S3)", async () => {
    const repo = path.join(sb.dir, "repo");
    const elsewhere = path.join(sb.dir, "elsewhere");
    for (const dir of [path.join(repo, "sub"), elsewhere]) mkdirSync(dir, { recursive: true });
    // A cwd under `repo` is in that checkout; anything else is in none.
    const checkoutOf = async (cwd: string): Promise<string | null> =>
      cwd === repo || cwd.startsWith(`${repo}${path.sep}`) ? repo : null;
    const w = await watch({ checkoutOf });
    const child = await probe(w.me, ["--cwd", repo]);
    await w.next("joined", child);

    const apart = await probe(undefined, ["--cwd", elsewhere]);
    const first = await w.watcher.adopt(apart);
    expect(first).not.toHaveProperty("sharedCheckout");

    const beside = await probe(undefined, ["--cwd", path.join(repo, "sub")]);
    const second = await w.watcher.adopt(beside);
    expect(second).toMatchObject({ terminal: beside, via: "adopted", sharedCheckout: [child] });
    // Asked again, the same answer.
    expect((await w.watcher.adopt(beside)).sharedCheckout).toEqual([child]);

    // Working it out fails: the adoption stands, without the warning.
    const w2 = await watch({
      checkoutOf: () => Promise.reject(new Error("git is not there")),
    });
    const lone = await probe(undefined, ["--cwd", repo]);
    expect(await w2.watcher.adopt(lone)).not.toHaveProperty("sharedCheckout");
    expect(w2.watcher.members().map((m) => m.terminal)).toEqual([lone]);
  });

  it("adopts and releases by its own rules", async () => {
    const w = await watch();
    const child = await probe(w.me);
    tell(child, "idle");
    await w.next("joined", child);

    await expect(w.watcher.adopt(w.me)).rejects.toThrow(/the shepherd itself/);
    await expect(w.watcher.adopt("t9999")).rejects.toThrow(/no terminal t9999/);
    const dead = await probe();
    await fake.cli(["kill", dead]);
    await until(() => fake.get(dead)?.state === "finished", "the dead one");
    await expect(w.watcher.adopt(dead)).rejects.toThrow(/has finished/);

    // Another live shepherd's member is refused; a stale label is overwritten.
    const other = await probe();
    await fake.cli(["label", other, "herdr.swarm.role=shepherd"]);
    expect(await isLiveShepherd(other)).toBe(true);
    expect(await isLiveShepherd(w.me)).toBe(false);
    const taken = await probe();
    await fake.cli(["label", taken, `${LABEL}=${other}`]);
    await expect(w.watcher.adopt(taken)).rejects.toThrow(
      new RegExp(`already belongs to the shepherd ${other}`),
    );
    expect(fake.get(taken)!.labels[LABEL]).toBe(other);
    await fake.cli(["label", other, "herdr.swarm.role="]);
    expect(await w.watcher.adopt(taken)).toMatchObject({ terminal: taken, via: "adopted" });
    expect(fake.get(taken)!.labels[LABEL]).toBe(w.me);

    // The GSD supervisor drives a terminal labelled shepherd=auto: one supervisor per terminal.
    const driven = await probe();
    await fake.cli(["label", driven, "shepherd=auto"]);
    await expect(w.watcher.adopt(driven)).rejects.toThrow(
      new RegExp(`${driven} is driven by the GSD supervisor.*shepherd optout ${driven}`),
    );
    expect(fake.get(driven)!.labels[LABEL]).toBeUndefined();
    await fake.cli(["kill", driven]);

    // A child is a member already: nothing changes, no label.
    expect(await w.watcher.adopt(child)).toMatchObject({ terminal: child, via: "child" });
    expect(fake.get(child)!.labels[LABEL]).toBeUndefined();

    const stray = await probe(undefined, ["--name", "stray"]);
    tell(stray, "done earlier");
    await until(() => fake.get(stray)?.status?.state === "done", "the stray");
    const member = await w.watcher.adopt(stray);
    expect(member).toEqual({
      terminal: stray,
      name: "stray",
      agent: "probe",
      kind: "tui",
      via: "adopted",
      status: "done",
      msg: "earlier",
      turn: 0,
    });
    // Adopting again answers the same member.
    expect(await w.watcher.adopt(stray)).toEqual(member);
    expect(w.watcher.members().map((m) => m.terminal)).toEqual([child, taken, stray]);

    expect(await w.watcher.release(child)).toBe(false);
    expect(await w.watcher.release("t9999")).toBe(false);
    expect(await w.watcher.release(stray)).toBe(true);
    expect(fake.get(stray)!.labels[LABEL]).toBeUndefined();
    expect(w.of("left", stray)).toHaveLength(1);
    expect(await w.watcher.release(stray)).toBe(false);

    expect(await w.watcher.releaseAll()).toEqual({ released: [taken], failed: [] });
    expect(fake.get(taken)!.labels[LABEL]).toBeUndefined();
    // One joined and one left each, whether the label's event or the call came first;
    // the status it had when adopted is not news.
    expect(await settled(w)).toEqual([
      `joined ${child}`,
      `joined ${taken}`,
      `joined ${stray}`,
      `left ${stray}`,
      `left ${taken}`,
    ]);
    expect(w.watcher.members().map((m) => m.terminal)).toEqual([child]);
  });

  it("refuses another shepherd's child and an unknown machine's terminal, and takes none once it leaves", async () => {
    const w = await watch();
    const other = await probe();
    await fake.cli(["label", other, "herdr.swarm.role=shepherd"]);
    const theirs = await probe(other);
    tell(theirs, "working");
    // A child carries no label, and is that shepherd's member all the same.
    await expect(w.watcher.adopt(theirs)).rejects.toThrow(
      new RegExp(`already belongs to the shepherd ${other}`),
    );
    expect(fake.get(theirs)!.labels[LABEL]).toBeUndefined();
    await fake.cli(["label", other, "herdr.swarm.role="]);
    expect(await w.watcher.adopt(theirs)).toMatchObject({ terminal: theirs, via: "adopted" });

    // A terminal of a machine hc does not have (remote.test.ts adopts across machines).
    await expect(w.watcher.adopt("lab/t1")).rejects.toThrow(/lab/);

    // The exit's release: an adoption under way is not left behind, and none follows.
    const late = await probe();
    const adopting = w.watcher.adopt(late);
    const refused = expect(adopting).rejects.toThrow(/the shepherd is closing/);
    expect(await w.watcher.releaseAll(true)).toEqual({ released: [theirs], failed: [] });
    await refused;
    expect(fake.get(late)!.labels[LABEL]).toBeUndefined();
    expect(fake.get(theirs)!.labels[LABEL]).toBeUndefined();
    await expect(w.watcher.adopt(late)).rejects.toThrow(/the shepherd is closing/);
    expect(fake.get(late)!.labels[LABEL]).toBeUndefined();
  });

  it("counts a member on both streams once, as a child", async () => {
    const w = await watch();
    const both = await probe(w.me, ["--label", `${LABEL}=${w.me}`]);
    tell(both, "working");
    expect(await w.next("joined", both)).toMatchObject({ via: "child" });
    tell(both, "done once");
    await w.next("done", both);
    tell(both, "working");
    tell(both, "blocked/auth log in");
    await w.next("blocked", both);
    expect(w.watcher.members()).toMatchObject([{ terminal: both, via: "child", turn: 2 }]);

    // Without the label it is still a child.
    expect(await w.watcher.release(both)).toBe(true);
    tell(both, "error still here");
    await w.next("error", both);
    await fake.cli(["kill", both]);
    await w.next("exit", both);
    expect(await settled(w)).toEqual(
      ["joined", "done", "blocked", "error", "exit"].map((type) => `${type} ${both}`),
    );
  });

  it("keeps what one stream said when the other's snapshot is older", async () => {
    const me = await probe();
    const both = await probe(me, ["--label", `${LABEL}=${me}`]);
    tell(both, "working");
    await until(() => fake.get(both)?.status?.state === "working", "the member to work");
    const record = { ...(await hcGet(both)), address: both };
    const events: SwarmEvent[] = [];
    // Not started: the lines are handed over in an order two processes can give them.
    const watcher = new Watcher(me, { onEvent: (e) => events.push(e) });
    watchers.push(watcher);
    const inner = watcher as unknown as {
      streams: unknown[];
      onSnapshot(stream: unknown, snapshot: HcEventsSnapshot): Promise<void>;
      onEvent(stream: unknown, event: HcEvent): Promise<void>;
    };
    const [children, label] = inner.streams;
    const done = (seq: number, msg: string): HcEvent => ({
      type: "status",
      terminal: both,
      seq,
      data: { status: { app: "probe", state: "done", msg } },
    });

    await inner.onSnapshot(children, { seq: 100, terminals: [record] });
    await inner.onEvent(children, done(101, "once"));
    // The label stream's snapshot was taken before that event and read after it.
    await inner.onSnapshot(label, { seq: 100, terminals: [record] });
    await inner.onEvent(label, done(101, "once"));
    expect(events.map((e) => e.type)).toEqual(["joined", "done"]);
    expect(watcher.members()).toMatchObject([{ terminal: both, status: "done", msg: "once" }]);

    // A stream whose own numbers go backwards is a core that counts from the start again.
    await inner.onSnapshot(children, { seq: 3, terminals: [record] });
    expect(watcher.members()).toMatchObject([{ terminal: both, status: "working" }]);
    await inner.onSnapshot(label, { seq: 3, terminals: [record] });
    await inner.onEvent(label, done(4, "twice"));
    await inner.onEvent(children, done(4, "twice"));
    expect(events.map((e) => e.type)).toEqual(["joined", "done", "done"]);
  });

  it("ends its hc events process when the program exits without closing it", async () => {
    const me = await probe();
    const script = path.join(sb.dir, "leak.mjs");
    const hc = pathToFileURL(path.resolve(import.meta.dirname, "../src/hc.ts")).href;
    writeFileSync(
      script,
      `import { hcEvents } from ${JSON.stringify(hc)};
hcEvents(["--children-of", ${JSON.stringify(me)}], {
  snapshot() { console.log("snapshot"); setTimeout(() => process.exit(3), 100); },
  event() {},
  exit() {},
});
`,
    );
    const mine = (): number => fake.eventStreams().filter((args) => args.includes(me)).length;
    const child = spawn(process.execPath, [script], {
      env: process.env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(out).toContain("snapshot");
    expect(code).toBe(3);
    await until(() => mine() === 0, "the stream of the program that exited", 3000);
  });

  it("restarts its streams and reconciles from the new snapshots", async () => {
    const w = await watch({ backoffMs: [1500, 50] });
    const finishes = await probe(w.me);
    const dies = await probe(w.me);
    const stays = await probe(w.me);
    const again = await probe(w.me);
    const leaves = await probe();
    const vanishes = await probe(w.me, ["--rm"]);
    for (const t of [finishes, dies, stays, again, leaves, vanishes]) tell(t, "working");
    tell(stays, "done before");
    tell(again, "done first");
    await w.next("done", stays);
    await w.next("done", again);
    await w.watcher.adopt(leaves);
    await until(() => w.watcher.working() === 4, "four working members");
    const before = w.events.length;

    fake.endEventStreams();
    tell(finishes, "say finished while away");
    tell(finishes, "done while away");
    tell(again, "working");
    tell(again, "done second");
    tell(vanishes, "exit 0");
    await fake.cli(["kill", dies]);
    await fake.cli(["label", leaves, `${LABEL}=`]);
    const arrives = await probe(w.me, ["--name", "late"]);
    tell(arrives, "working");
    await until(
      () =>
        fake.get(finishes)?.status?.state === "done" &&
        fake.get(again)?.turn === 2 &&
        fake.get(dies)?.state === "finished" &&
        fake.get(vanishes) === undefined &&
        fake.get(arrives)?.status?.state === "working",
      "the changes made while the streams were down",
    );
    // Nothing was seen of it.
    expect(w.events).toHaveLength(before);

    expect(await w.next("done", finishes)).toMatchObject({ msg: "while away", turn: 1 });
    expect(w.of("done", finishes)[0]!.reply).toContain("finished while away");
    expect(await w.next("done", again, 2)).toMatchObject({ msg: "second", turn: 2 });
    expect(await w.next("exit", dies)).toMatchObject({ reason: "killed" });
    expect(await w.next("exit", vanishes)).toMatchObject({ reason: "removed", exitCode: null });
    expect(await w.next("left", leaves)).toMatchObject({ via: "adopted" });
    expect(await w.next("joined", arrives)).toMatchObject({ name: "late", via: "child" });
    const news = (await settled(w)).slice(before).sort();
    expect(news).toEqual(
      [
        `done ${finishes}`,
        `done ${again}`,
        `exit ${dies}`,
        `exit ${vanishes}`,
        `left ${leaves}`,
        `joined ${arrives}`,
      ].sort(),
    );
    expect(
      w.watcher
        .members()
        .map((m) => `${m.terminal} ${m.status}`)
        .sort(),
    ).toEqual([`${finishes} done`, `${stays} done`, `${again} done`, `${arrives} working`].sort());

    // The new streams are live: a second cut is survived too, now with the short wait.
    fake.endEventStreams();
    await until(
      () => fake.eventStreams().filter((args) => args.includes(w.me)).length === 1,
      "the children stream again",
    );
    tell(arrives, "done at last");
    expect(await w.next("done", arrives)).toMatchObject({ msg: "at last" });
  });

  it("interrupts bridges over their socket and other members through hc", async () => {
    const w = await watch();
    const slow = await bridgeWithEnv(w.me, { FAKE_DELAY_MS: "20000" });
    const tui = await probe(w.me);
    const adopted = await probe();
    const broken = await probe(w.me, ["--label", "herdr.swarm=acp"]);
    for (const t of [tui, adopted, broken]) tell(t, "working");
    await w.watcher.adopt(adopted);
    await prompt(slow, "take your time");
    await until(() => w.watcher.working() === 4, "four working members");

    const only = await w.watcher.interruptAll("adopted");
    expect(only).toEqual({ interrupted: [adopted], failed: [] });

    const all = await w.watcher.interruptAll();
    expect(all.interrupted.sort()).toEqual([slow, tui, adopted].sort());
    expect(all.failed.map((f) => f.terminal)).toEqual([broken]);
    expect(all.failed[0]!.error).toBeTruthy();
    const interrupts = fake.state.commands.filter((c) => c[0] === "interrupt").map((c) => c[1]);
    expect(interrupts.filter((t) => t === adopted)).toHaveLength(2);
    expect(interrupts.filter((t) => t === tui)).toHaveLength(1);
    expect(interrupts).not.toContain(slow);
    // The bridge's turn was cancelled; every member is still alive.
    await w.next("done", slow);
    for (const t of [slow, tui, adopted, broken]) expect(fake.get(t)!.state).toBe("live");

    // After close nothing is announced, and the label can still be taken off.
    w.watcher.close();
    const count = w.events.length;
    expect(await w.watcher.releaseAll()).toEqual({ released: [adopted], failed: [] });
    expect(fake.get(adopted)!.labels[LABEL]).toBeUndefined();
    tell(tui, "done unseen");
    await until(() => fake.get(tui)?.status?.state === "done", "the tui");
    await sleep(200);
    expect(w.events).toHaveLength(count);
    await expect(w.watcher.adopt(tui)).rejects.toThrow(/closing/);
  });

  it("names a remote member by its full address in hc's reason", () => {
    const reason = "it may be showing a dialog; check its screen (hc read t1g), then hc send t1g";
    expect(hereAddress(reason, "t1g")).toBe(reason);
    expect(hereAddress(reason, "home/t1g")).toBe(
      "it may be showing a dialog; check its screen (hc read home/t1g), then hc send home/t1g",
    );
    // Already full, or another terminal's name: left alone.
    expect(hereAddress("hc read home/t1g and t1gx", "home/t1g")).toBe("hc read home/t1g and t1gx");
  });
});

/** A suggestion as `gsd/next.ts` makes one; an advance unless told otherwise. */
function suggestion(over: Partial<GsdNext> = {}): GsdNext {
  return {
    workflow: "core",
    root: "/tmp/demo",
    phase: "04",
    situation: "executing",
    action: "advance",
    rule: "advance",
    reason: "continue",
    command: "/gsd-progress --next",
    fingerprint: "f1",
    ...over,
  };
}

/** An advisor that answers what `answer` gives and records what it was asked. */
function advisor(
  answer: () => GsdNext | null,
): GsdAdvisor & { asked: { info: HcTerminal; screen: string | null }[] } {
  const asked: { info: HcTerminal; screen: string | null }[] = [];
  return {
    caps: new Caps(),
    asked,
    next: async (info, screen) => {
      asked.push({ info, screen });
      return answer();
    },
  };
}

describe("shepherd watcher with --gsd", () => {
  it("puts the rules' suggestion on a TUI member's done, holds it on a cap, and counts an advance", async () => {
    let answer: GsdNext | null = suggestion();
    const gsd = advisor(() => answer);
    const w = await watch({ gsd });
    const child = await probe(w.me, ["--name", "exec"]);
    tell(child, "working");
    tell(child, "say plan 03 complete");
    tell(child, "done");
    const first = await w.next("done", child);
    expect(first.next).toEqual(suggestion());
    expect(first.nextError).toBeUndefined();
    expect(first.reply).toContain("plan 03 complete");
    // Asked with a fresh record and the screen the reply was read from.
    expect(gsd.asked).toHaveLength(1);
    expect(gsd.asked[0]!.info).toMatchObject({ address: child, status: { state: "done" } });
    expect(gsd.asked[0]!.screen).toContain("plan 03 complete");
    expect(gsd.caps.all()).toEqual([]);

    // Its next turn is the advance: one confirmed send, once.
    tell(child, "working");
    await until(() => gsd.caps.all().length === 1, "the advance to be recorded");
    expect(gsd.caps.all()[0]).toMatchObject({
      kind: "sent",
      confirmed: true,
      root: "/tmp/demo",
      fingerprintBefore: "f1",
      phase: "04",
    });

    // A cap: the done still goes out, without a command, and the member is held.
    const reason = "last 2 advances left the state unchanged";
    answer = suggestion({ action: "inbox", rule: "stall", reason });
    delete answer.command;
    tell(child, "done");
    const stalled = await w.next("done", child, 2);
    expect(stalled.next).toMatchObject({ action: "inbox", rule: "stall" });
    expect(stalled.next!.command).toBeUndefined();
    expect(w.watcher.members()[0]!.held).toEqual({ rule: "stall", reason });
    expect(w.memberLists.at(-1)![0]!.held).toEqual({ rule: "stall", reason });

    // No advance was suggested: its next turn is not counted.
    tell(child, "working");
    await until(() => w.watcher.working() === 1, "working");
    expect(gsd.caps.all()).toHaveLength(1);

    // A rate cap holds it too; a later done without a cap lets it go.
    answer = suggestion({ action: "hold", rule: "rate-repo", reason: "6 advances this hour" });
    delete answer.command;
    tell(child, "done");
    await w.next("done", child, 3);
    expect(w.watcher.members()[0]!.held).toEqual({
      rule: "rate-repo",
      reason: "6 advances this hour",
    });
    tell(child, "working");
    answer = suggestion({ fingerprint: "f2" });
    tell(child, "done");
    expect((await w.next("done", child, 4)).next).toMatchObject({ action: "advance" });
    expect(w.watcher.members()[0]!.held).toBeUndefined();
    expect(w.memberLists.at(-1)![0]!.held).toBeUndefined();

    tell(child, "working");
    await until(() => gsd.caps.all().length === 2, "the second advance");
    tell(child, "idle");
    tell(child, "working");
    await until(() => w.watcher.working() === 1, "working again");
    await sleep(100);
    expect(gsd.caps.all().map((r) => r.fingerprintBefore)).toEqual(["f1", "f2"]);

    // Outside a GSD project the advisor has nothing: no next, and no record.
    answer = null;
    tell(child, "done");
    const plain = await w.next("done", child, 5);
    expect(plain.next).toBeUndefined();
    expect(plain.nextError).toBeUndefined();
  });

  it("asks the rules off the queue: other members' events pass, the member's own wait their turn", async () => {
    // The rules take a while for the first question, as a router can.
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const caps = new Caps();
    let asked = 0;
    const gsd: GsdAdvisor = {
      caps,
      next: async () => {
        asked += 1;
        if (asked === 1) await slow;
        return suggestion({ fingerprint: `f${asked}` });
      },
    };
    const w = await watch({ gsd });
    const busy = await probe(w.me, ["--name", "busy"]);
    const other = await probe(w.me, ["--name", "other"]);
    tell(busy, "working");
    tell(other, "working");
    await until(() => w.watcher.working() === 2, "both at work");
    tell(busy, "done");
    await until(() => asked === 1, "the rules to be asked");
    expect(w.watcher.settling()).toBe(true);

    // Another member's news is not held up by it, and neither is an adoption.
    tell(other, "error");
    await w.next("error", other);
    const stray = await probe();
    expect(await w.watcher.adopt(stray)).toMatchObject({ terminal: stray, via: "adopted" });
    expect(w.of("done", busy)).toEqual([]);

    // The member's own later events wait behind its done.
    tell(busy, "error");
    await until(
      () => w.watcher.members().find((m) => m.terminal === busy)?.status === "error",
      "error",
    );
    await sleep(200);
    expect(w.of("error", busy)).toEqual([]);

    release();
    const done = await w.next("done", busy);
    expect(done.next).toMatchObject({ fingerprint: "f1" });
    await w.next("error", busy);
    const order = w.events.filter((e) => e.terminal === busy).map((e) => e.type);
    expect(order.slice(order.indexOf("done"))).toEqual(["done", "error"]);
    // It had moved on before the suggestion came: no advance is armed for its next turn.
    tell(busy, "working");
    await until(() => w.watcher.working() === 1, "busy at work again");
    await sleep(200);
    expect(caps.all()).toEqual([]);
    await until(() => !w.watcher.settling(), "nothing on its way");
  }, 20_000);

  it("keeps the done event when the advisor fails", async () => {
    const gsd = advisor(() => {
      throw new Error("router exploded");
    });
    const w = await watch({ gsd });
    const child = await probe(w.me);
    tell(child, "working");
    tell(child, "say still here");
    tell(child, "done");
    const done = await w.next("done", child);
    expect(done.nextError).toBe("router exploded");
    expect(done.next).toBeUndefined();
    expect(done.reply).toContain("still here");
    expect(w.watcher.members()[0]!.held).toBeUndefined();
  });

  it("asks nothing for a bridge member, and nothing without --gsd", async () => {
    const gsd = advisor(() => suggestion());
    const w = await watch({ gsd });
    // Labelled as a bridge: its reply cannot be fetched, but it is a bridge member.
    const member = await probe(w.me, ["--label", "herdr.swarm=acp"]);
    tell(member, "working");
    tell(member, "done");
    const done = await w.next("done", member);
    expect(done.kind).toBe("bridge");
    expect(done.next).toBeUndefined();
    expect(done.nextError).toBeUndefined();
    expect(gsd.asked).toEqual([]);

    const plain = await watch();
    const tui = await probe(plain.me);
    tell(tui, "working");
    tell(tui, "done");
    const event = await plain.next("done", tui);
    expect(event.next).toBeUndefined();
    expect(event.nextError).toBeUndefined();
    expect(plain.watcher.members()[0]!.held).toBeUndefined();
  });
});

describe("shepherd watcher with --golden", () => {
  it("asks about a TUI member's blocked too, and an event the advisor handled says so", async () => {
    let answer: GsdNext | null = suggestion({
      action: "answer",
      rule: "golden-menu",
      reason: "golden path: which branch?",
      handled: "answered the menu: which branch? → main (Recommended)",
    });
    delete answer.command;
    const forgot: string[] = [];
    const gsd = {
      ...advisor(() => answer),
      blocked: true,
      forget: (t: string) => forgot.push(t),
    };
    const w = await watch({ gsd });
    const child = await probe(w.me, ["--name", "asker"]);
    tell(child, "blocked/question which branch?");
    const blocked = await w.next("blocked", child);
    expect(blocked).toMatchObject({ blocked: "question", msg: "which branch?" });
    expect(blocked.next).toMatchObject({ action: "answer", rule: "golden-menu" });
    expect(blocked.handled).toBe("answered the menu: which branch? → main (Recommended)");
    // A blocked member's screen is not read for it.
    expect(gsd.asked).toEqual([
      { info: expect.objectContaining({ address: child }), screen: null },
    ]);

    // An advance it made itself it has counted: the next turn is not counted again.
    answer = suggestion({ handled: "advanced: /clear, then /gsd-progress --next" });
    tell(child, "working");
    tell(child, "done");
    const done = await w.next("done", child);
    expect(done.handled).toBe("advanced: /clear, then /gsd-progress --next");
    tell(child, "working");
    await until(() => w.watcher.working() === 1, "working");
    await sleep(100);
    expect(gsd.caps.all()).toEqual([]);

    // Gone: the advisor forgets it.
    await fake.cli(["kill", child]);
    await w.next("exit", child);
    expect(forgot).toEqual([child]);
  });

  it("aborts the advisor's signal when it stops waiting, and the event goes out without it", async () => {
    let signal: AbortSignal | null = null;
    const gsd: GsdAdvisor = {
      caps: new Caps(),
      next: (_info, _screen, s) => {
        signal = s;
        return new Promise(() => undefined); // never answers
      },
    };
    const w = await watch({ gsd, gsdTimeoutMs: 300 });
    const child = await probe(w.me);
    tell(child, "working");
    tell(child, "done");
    const done = await w.next("done", child);
    expect(done.nextError).toBe("no answer within 0.3 s");
    expect(signal!.aborted).toBe(true);
  });

  it("an advisor's note is a note event, behind the member's waiting done, and a cap in it holds", async () => {
    let note: Parameters<NonNullable<GsdAdvisor["attach"]>>[0] | null = null;
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    let asked = false;
    const gsd: GsdAdvisor = {
      caps: new Caps(),
      next: async () => {
        asked = true;
        await slow;
        return suggestion();
      },
      attach: (n) => (note = n),
    };
    const w = await watch({ gsd });
    expect(note).not.toBeNull();
    const child = await probe(w.me);
    tell(child, "working");
    tell(child, "done");
    await until(() => asked, "the done to wait on the rules");
    // A note now waits behind that done.
    note!(child, {
      handled: "re-checked after the sibling hold; nothing done: inbox (stall)",
      next: suggestion({ action: "inbox", rule: "stall", reason: "unchanged" }),
    });
    await sleep(100);
    expect(w.events.filter((e) => e.terminal === child).map((e) => e.type)).toEqual(["joined"]);
    release();
    const done = await w.next("done", child);
    const n = await w.next("note", child);
    expect(w.events.indexOf(n)).toBeGreaterThan(w.events.indexOf(done));
    expect(n.handled).toBe("re-checked after the sibling hold; nothing done: inbox (stall)");
    expect(n.next).toMatchObject({ rule: "stall" });
    expect(w.watcher.members()[0]!.held).toEqual({ rule: "stall", reason: "unchanged" });
    // Nothing for a terminal that is not a member.
    note!("t999", { handled: "x" });
    await sleep(50);
    expect(w.events.some((e) => e.terminal === "t999")).toBe(false);
  });

  it("asks nothing about blocked without it", async () => {
    const gsd = advisor(() => suggestion({ action: "answer" }));
    const w = await watch({ gsd });
    const child = await probe(w.me);
    tell(child, "blocked/question which branch?");
    const blocked = await w.next("blocked", child);
    expect(blocked.next).toBeUndefined();
    expect(gsd.asked).toEqual([]);
  });
});
