/**
 * The fake hc's `events` stream, read as `src/` will read it: through the `hc`
 * shim, one JSON line at a time.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { makeSandbox, sleep, type Sandbox } from "./helpers.ts";

/** A program for a terminal: each stdin line `<state> [msg]` becomes a status report;
 *  `exit <code>` ends it. */
const PROBE = `
const say = (state, msg) => {
  const m = msg ? ":msg=" + Buffer.from(msg).toString("base64") : "";
  process.stdout.write("\\x1b]7501;state=" + state + ":app=probe" + m + "\\x1b\\\\");
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const [state, ...rest] = line.trim().split(" ");
  if (state === "exit") process.exit(Number(rest[0] ?? 0));
  say(state, rest.join(" "));
});
`;

interface EventParams {
  type: string;
  terminal: string;
  seq: number;
  data: unknown;
}

interface Snapshot {
  channel: null;
  seq: number;
  terminals: Record<string, unknown>[];
}

/** One `hc events` process and the lines it printed. */
class Stream {
  readonly lines: Record<string, unknown>[] = [];
  readonly proc: ChildProcess;
  readonly exit: Promise<number | null>;
  stderr = "";
  private buffer = "";
  private taken = 0;

  constructor(hc: string, env: NodeJS.ProcessEnv, args: string[]) {
    this.proc = spawn(hc, ["events", "--json", ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(JSON.parse(this.buffer.slice(0, nl)) as Record<string, unknown>);
        this.buffer = this.buffer.slice(nl + 1);
      }
    });
    this.proc.stderr!.setEncoding("utf8");
    this.proc.stderr!.on("data", (chunk: string) => (this.stderr += chunk));
    this.exit = new Promise((resolve) => this.proc.once("exit", (code) => resolve(code)));
  }

  /** The first line: the snapshot. */
  async snapshot(): Promise<Snapshot> {
    for (let i = 0; i < 100 && this.lines.length === 0; i++) await sleep(50);
    expect(this.lines.length).toBeGreaterThan(0);
    this.taken = Math.max(this.taken, 1);
    return this.lines[0] as unknown as Snapshot;
  }

  /** Every event so far, in order. */
  events(): EventParams[] {
    return this.lines.slice(1).map((line) => {
      expect(line).toMatchObject({ jsonrpc: "2.0", method: "event" });
      return line.params as EventParams;
    });
  }

  /** The next event not yet taken that passes `want`; the ones before it are skipped. */
  async next(want: (e: EventParams) => boolean, what: string): Promise<EventParams> {
    await this.snapshot();
    for (let i = 0; i < 100; i++) {
      for (let at = this.taken; at < this.lines.length; at++) {
        const e = this.lines[at]!.params as EventParams;
        if (want(e)) {
          this.taken = at + 1;
          return e;
        }
      }
      await sleep(50);
    }
    throw new Error(`no ${what} event; got ${JSON.stringify(this.events())}`);
  }

  type(type: string, terminal?: string): Promise<EventParams> {
    return this.next(
      (e) => e.type === type && (terminal === undefined || e.terminal === terminal),
      `${type} ${terminal ?? ""}`,
    );
  }

  close(): void {
    this.proc.kill("SIGTERM");
  }
}

describe("fake hc events", () => {
  let sb: Sandbox;
  let fake: FakeHc;
  let streams: Stream[];

  beforeEach(async () => {
    sb = makeSandbox();
    fake = await startFakeHc(sb.dir, { env: sb.env, machines: { lab: {} } });
    streams = [];
  });

  afterEach(async () => {
    for (const s of streams) s.close();
    await fake.close();
    sb.cleanup();
  });

  function open(...args: string[]): Stream {
    const s = new Stream(path.join(fake.binDir, "hc"), sb.env, args);
    streams.push(s);
    return s;
  }

  /** Start the probe program in a terminal; its address. */
  async function probe(flags: string[] = [], caller?: string): Promise<string> {
    const started = await fake.run(
      [process.execPath, "-e", PROBE],
      ["--no-notify", ...flags],
      caller,
    );
    return started.address as string;
  }

  /** Type a line into a terminal's program. */
  function tell(address: string, line: string): void {
    fake.get(address)!.child!.stdin!.write(`${line}\n`);
  }

  async function finished(address: string): Promise<void> {
    for (let i = 0; i < 100 && fake.get(address)?.state !== "finished"; i++) await sleep(50);
    expect(fake.get(address)?.state).toBe("finished");
  }

  it("starts with a snapshot of the matching terminals", async () => {
    const parent = await probe();
    const child = await probe(["--label", "team=x", "--name", "kid"], parent);

    const all = await open().snapshot();
    expect(all.channel).toBeNull();
    expect(typeof all.seq).toBe("number");
    expect(all.terminals.map((t) => t.address)).toEqual([parent, child]);
    expect(all.terminals[1]).toMatchObject({
      address: child,
      parent,
      name: "kid",
      labels: { team: "x" },
      state: "live",
      status: null,
      turn: 0,
      exit_code: null,
      reason: null,
      signal: null,
      template: null,
      die_with_parent: true,
      reported: false,
    });
    expect(all.terminals[1]!.argv).toEqual([process.execPath, "-e", PROBE]);

    expect(
      (await open("--children-of", parent).snapshot()).terminals.map((t) => t.address),
    ).toEqual([child]);
    expect((await open("--label", "team=x").snapshot()).terminals.map((t) => t.address)).toEqual([
      child,
    ]);
    expect((await open("--terminal", parent).snapshot()).terminals.map((t) => t.address)).toEqual([
      parent,
    ]);
    expect((await open("--label", "team=y").snapshot()).terminals).toEqual([]);
    expect(fake.eventStreams()).toHaveLength(5);
  });

  it("refuses a filter on a terminal that does not exist", async () => {
    const s = open("--children-of", "t99");
    expect(await s.exit).toBe(1);
    expect(JSON.parse(s.stderr)).toMatchObject({ error: { kind: "not_found" } });
    expect(s.lines).toEqual([]);
    expect(fake.eventStreams()).toEqual([]);
  });

  it("streams created, status, turn, labels, finished and removed", async () => {
    const parent = await probe();
    const s = open("--children-of", parent);
    const snapshot = await s.snapshot();
    expect(snapshot.terminals).toEqual([]);

    const child = await probe(["--label", "herdr.swarm=acp"], parent);
    const created = await s.type("created");
    expect(created.terminal).toBe(child);
    expect(created.seq).toBeGreaterThan(snapshot.seq);
    expect(created.data).toMatchObject({
      address: child,
      parent,
      labels: { "herdr.swarm": "acp" },
      state: "live",
      status: null,
    });

    tell(child, "working");
    expect((await s.type("status")).data).toEqual({
      records: {},
      reported: true,
      status: { app: "probe", state: "working" },
    });

    tell(child, "done all good");
    expect(await s.type("status")).toMatchObject({
      terminal: child,
      data: { status: { app: "probe", state: "done", msg: "all good" } },
    });
    expect((await s.type("turn")).data).toEqual({ state: "done", turn: 1 });

    await fake.cli(["label", child, "where=here"]);
    expect((await s.type("labels")).data).toEqual({
      labels: { "herdr.swarm": "acp", where: "here" },
    });

    await fake.cli(["kill", child]);
    // The status goes with the program, then the exit.
    expect((await s.type("status")).data).toMatchObject({ status: null });
    const end = await s.type("finished");
    expect(end.terminal).toBe(child);
    expect(end.data).toMatchObject({ exit_code: null, reason: "killed", signal: 15 });
    expect(typeof (end.data as { finished_ms: unknown }).finished_ms).toBe("number");
    expect(fake.get(child)).toMatchObject({ state: "finished", status: null, reason: "killed" });

    await fake.cli(["rm", child]);
    expect(await s.type("removed")).toMatchObject({ terminal: child, data: null });

    const seqs = s.events().map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(s.events().every((e) => e.terminal === child)).toBe(true);
  });

  it("reports a program's own exit, and the removal of an --rm terminal", async () => {
    const parent = await probe();
    const s = open("--children-of", parent);
    await s.snapshot();
    const child = await probe(["--rm"], parent);
    tell(child, "exit 3");
    expect((await s.type("finished")).data).toMatchObject({
      exit_code: 3,
      reason: "exited",
      signal: null,
    });
    expect((await s.type("removed")).terminal).toBe(child);
    // It never reported a status, so none was cleared.
    expect(s.events().map((e) => e.type)).toEqual(["created", "finished", "removed"]);
  });

  it("--children-of follows direct children only", async () => {
    const parent = await probe();
    const s = open("--children-of", parent);
    await s.snapshot();
    const child = await probe([], parent);
    const grandchild = await probe([], child);
    tell(grandchild, "done deep");
    await fake.cli(["label", grandchild, "k=v"]);
    await fake.cli(["kill", grandchild]);
    await finished(grandchild);
    // Something of the child's, after all of the grandchild's.
    await fake.cli(["label", child, "mark=1"]);
    await s.type("labels", child);
    expect(s.events().map((e) => [e.type, e.terminal])).toEqual([
      ["created", child],
      ["labels", child],
    ]);
    expect(
      (await open("--children-of", parent).snapshot()).terminals.map((t) => t.address),
    ).toEqual([child]);
  });

  it("--label follows a terminal from the event that gains the label to the one that loses it", async () => {
    const s = open("--label", "herdr.swarm.shepherd=t1");
    expect((await s.snapshot()).terminals).toEqual([]);
    const loner = await probe();
    const other = await probe();
    tell(loner, "working");
    for (let i = 0; i < 100 && !fake.get(loner)?.status; i++) await sleep(50);

    await fake.cli(["label", loner, "herdr.swarm.shepherd=t1", "extra=1"]);
    const gained = await s.type("labels");
    expect(gained.terminal).toBe(loner);
    expect(gained.data).toEqual({ labels: { "herdr.swarm.shepherd": "t1", extra: "1" } });
    // Nothing from before the label: no created, no status.
    expect(s.events()).toHaveLength(1);

    tell(loner, "done adopted");
    expect((await s.type("status")).data).toMatchObject({ status: { state: "done" } });
    expect((await s.type("turn")).data).toEqual({ state: "done", turn: 1 });

    // Another shepherd's label is not this stream's.
    await fake.cli(["label", other, "herdr.swarm.shepherd=t2"]);

    // `key=` removes the label: the event that says so is the last one.
    const res = await fake.cli(["label", "--json", loner, "herdr.swarm.shepherd="]);
    expect(JSON.parse(res.stdout)).toEqual({ labels: { extra: "1" } });
    const lost = await s.type("labels");
    expect(lost).toMatchObject({ terminal: loner, data: { labels: { extra: "1" } } });

    tell(loner, "working");
    await fake.cli(["kill", loner]);
    await finished(loner);
    // A new member shows the stream is still open and saw nothing of the old one.
    await fake.cli(["label", other, "herdr.swarm.shepherd=t1"]);
    await s.type("labels", other);
    expect(s.events().map((e) => [e.type, e.terminal])).toEqual([
      ["labels", loner],
      ["status", loner],
      ["turn", loner],
      ["labels", loner],
      ["labels", other],
    ]);
  });

  it("combines filters: every label, and the parent", async () => {
    const parent = await probe();
    const both = await probe(["--label", "a=1", "--label", "b=2"], parent);
    const one = await probe(["--label", "a=1"], parent);
    const stray = await probe(["--label", "a=1", "--label", "b=2"]);

    const labels = open("--label", "a=1", "--label", "b=2");
    expect((await labels.snapshot()).terminals.map((t) => t.address)).toEqual([both, stray]);
    const mixed = open("--children-of", parent, "--label", "b=2");
    expect((await mixed.snapshot()).terminals.map((t) => t.address)).toEqual([both]);

    for (const t of [stray, one, both]) tell(t, "done");
    await mixed.type("status", both);
    await labels.type("status", both);
    expect(new Set(mixed.events().map((e) => e.terminal))).toEqual(new Set([both]));
    expect(new Set(labels.events().map((e) => e.terminal))).toEqual(new Set([stray, both]));
  });

  it("kill finishes the descendants too, except what outlives its parent", async () => {
    const s = open();
    await s.snapshot();
    const top = await probe();
    const child = await probe([], top);
    const grandchild = await probe([], child);
    const free = await probe(["--outlive-parent"], top);
    const freeChild = await probe([], free);

    await fake.cli(["kill", top]);
    for (const t of [top, child, grandchild]) {
      const end = await s.next((e) => e.type === "finished" && e.terminal === t, `finished ${t}`);
      expect(end.data).toMatchObject({ reason: "killed" });
    }
    await sleep(300);
    expect(fake.get(free)).toMatchObject({ state: "live", reason: null });
    expect(fake.get(freeChild)).toMatchObject({ state: "live", reason: null });
    expect(fake.get(grandchild)).toMatchObject({ state: "finished", reason: "killed" });
    const ended = s.events().filter((e) => e.type === "finished");
    expect(ended.map((e) => e.terminal).sort()).toEqual([top, child, grandchild].sort());
  });

  it("a parent's own exit finishes its descendants as killed", async () => {
    const top = await probe();
    const child = await probe([], top);
    const grandchild = await probe([], child);
    const s = open("--children-of", child);
    await s.snapshot();

    tell(top, "exit 0");
    expect((await s.type("finished")).data).toMatchObject({ reason: "killed", signal: 1 });
    await finished(grandchild);
    expect(fake.get(top)).toMatchObject({ reason: "exited", exit_code: 0 });
    expect(fake.get(child)).toMatchObject({ reason: "killed" });
    expect(fake.get(grandchild)).toMatchObject({ reason: "killed" });
  });

  it("endEventStreams cuts every stream, and a new one starts from a fresh snapshot", async () => {
    const parent = await probe();
    const a = open("--children-of", parent);
    await a.snapshot();
    const b = open("--label", "x=1");
    await b.snapshot();
    expect(fake.eventStreams()).toEqual([
      ["--json", "--children-of", parent],
      ["--json", "--label", "x=1"],
    ]);

    fake.endEventStreams();
    expect(await a.exit).toBe(1);
    expect(await b.exit).toBe(1);
    expect(JSON.parse(a.stderr)).toMatchObject({ error: { kind: "disconnected" } });
    expect(fake.eventStreams()).toEqual([]);

    // What happened while nothing listened is in the next snapshot, not replayed.
    const child = await probe([], parent);
    tell(child, "done while away");
    for (let i = 0; i < 100 && fake.get(child)?.status?.state !== "done"; i++) await sleep(50);
    const again = open("--children-of", parent);
    const snapshot = await again.snapshot();
    expect(snapshot.terminals).toHaveLength(1);
    expect(snapshot.terminals[0]).toMatchObject({
      address: child,
      status: { state: "done", msg: "while away" },
      turn: 0,
      reported: true,
    });
    expect(again.events()).toEqual([]);
    expect(fake.get(parent)!.state).toBe("live");
  });

  it("a killed client closes its stream", async () => {
    const s = open();
    await s.snapshot();
    expect(fake.eventStreams()).toHaveLength(1);
    s.close();
    await s.exit;
    for (let i = 0; i < 100 && fake.eventStreams().length > 0; i++) await sleep(50);
    expect(fake.eventStreams()).toEqual([]);
    // The core goes on without it.
    await probe();
  });

  it("the local stream carries a machine's terminals under the machine's name", async () => {
    const parent = await probe();
    const s = open("--children-of", parent);
    await s.snapshot();
    const started = await fake.run(
      [process.execPath, "-e", PROBE],
      ["--no-notify", "--on", "lab"],
      parent,
    );
    expect(started.address).toBe("lab/t1");
    const created = await s.type("created");
    expect(created).toMatchObject({
      terminal: "lab/t1",
      data: { address: "lab/t1", parent },
    });
    tell("lab/t1", "done far away");
    expect(await s.type("status")).toMatchObject({
      terminal: "lab/t1",
      data: { status: { state: "done" } },
    });
    expect(
      (await open("--children-of", parent).snapshot()).terminals.map((t) => t.address),
    ).toEqual(["lab/t1"]);
  });
});
