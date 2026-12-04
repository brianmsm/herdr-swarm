/**
 * A fake herdr-core for tests: an in-process core that owns child processes
 * and answers the `hc` subcommands the swarm code uses, plus a CLI mode that
 * the `hc` shim on `binDir` runs (`node test/fake-hc.ts cli <args>`). The
 * shim carries the core's socket path in `FAKE_HC_SOCKET` and, for a program
 * running "on a machine", that machine's name in `FAKE_HC_MACHINE`. Shapes
 * mimic hc 0.1.18 (the event stream: 0.1.19) so `src/` never special-cases
 * tests.
 *
 * Templates: `hc run <template> "<task>"` waits for the program's first status
 * report and pastes the template body plus the task. A program that reports
 * none within `fake.settings.statusWaitMs` gets `first_message: {sent: false,
 * reason}` on its record, and the message is never sent, as with hc and a
 * program behind a dialog.
 *
 * Keys: `hc keys <t> <key>...` types each key's bytes into the program and
 * records its name in the terminal's `keys`; an unknown name is refused.
 *
 * Events: `hc events [--json] [--terminal t] [--children-of t] [--label k=v]...`
 * prints a snapshot line `{channel: null, seq, terminals}` and then one
 * `{"jsonrpc": "2.0", "method": "event", "params": {type, terminal, seq, data}}`
 * line per change (`created`, `status`, `turn`, `labels`, `finished`,
 * `removed`), until its client is killed. The filters combine (a terminal must
 * pass all of them); `--children-of` is direct children only. A terminal that
 * gains the labels a stream asks for shows up with that `labels` event, and
 * one that loses them leaves with it. The local core's stream also carries each
 * machine's terminals as `machine/tX`. `endEventStreams()` cuts every open
 * stream, as a core restart does: the `hc events` processes exit 1.
 *
 * Exits: as hc, a finished terminal has no status, and its `reason` is
 * `exited` or `killed`. `hc kill`, or a parent's own exit, finishes the
 * terminal's descendants too (`killed`), except those started with
 * `--outlive-parent` and what they started.
 *
 * Machines: `startFakeHc(dir, { machines: { lab: {} } })` adds a second core
 * named `lab` with its own home and terminals. From the local core, `--on lab`
 * (run, exec, file) and `lab/tX` addresses reach it, and its addresses come
 * back prefixed `lab/`; `hc ls` lists its terminals after the local ones and
 * `hc machine ls` names it. A program started there (run or exec) sees the
 * machine's namespace as its own. As hc does, a child started across machines
 * gets the calling terminal as its parent (kept there as `local/tX`, shown
 * here as the bare local address); an explicit `--parent` resolves on that
 * machine, `not_found` otherwise. Each machine answers `uname -s` and
 * `launchctl managername` by its options (`os`, `session`): a Mac in the
 * GUI session unless told otherwise.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseReports } from "../src/osc.ts";
import { findOnPath } from "../src/registry.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const STATUS_WAIT_MS = 5000;
const ENTER_DELAY_MS = 200;
const STARTED_WAIT_MS = 1000;
const EXEC_DEFAULT_TIMEOUT_S = 60;
const EXEC_MAX_TIMEOUT_S = 600;
const RUN_WAIT_MS = EXEC_MAX_TIMEOUT_S * 1000;

export interface FakeStatus {
  state: string;
  app?: string;
  kind?: string;
  msg?: string;
}

export interface FakeTerminal {
  address: string;
  argv: string[];
  cwd: string;
  labels: Record<string, string>;
  parent: string | null;
  state: "live" | "finished";
  status: FakeStatus | null;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  /** Ended by hc (`hc kill`, or its parent went away), not by itself. */
  killed: boolean;
  created_ms: number;
  finished_ms: number | null;
  /** A status report arrived at some point; `status_ms` is when the status last changed. */
  reported: boolean;
  status_ms: number | null;
  pid: number | null;
  name: string | null;
  template: string | null;
  turn: number;
  first_message?: Record<string, unknown>;
  /** Every key name `hc keys` pressed here, oldest first. */
  keys: string[];
  child: ChildProcess | null;
  output: string;
  pendingOsc: string;
  paste: boolean;
  notify: boolean;
  outlive: boolean;
  rm: boolean;
  waiters: Set<() => void>;
}

export interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface FakeMachineOptions {
  /**
   * `false` keeps herdr-swarm (the shim dir) off the PATH that `exec` sees on
   * that machine, so the swarm library falls back to driving its terminals
   * through hc; `run` still finds it, so a bridge can be started there.
   */
  herdrSwarm?: boolean;
  /** What `uname -s` prints there (default `Darwin`). */
  os?: string;
  /** What `launchctl managername` prints there (default `Aqua`, the GUI session). */
  session?: string;
  /** `true`: `hc machine ls` shows it as reached through a command (`--via`), not ssh. */
  via?: boolean;
}

export interface FakeMachine {
  name: string;
  home: string;
  terminals: Map<string, FakeTerminal>;
  /** Every hc command line this machine's core dispatched, oldest first. */
  commands: string[][];
}

export interface FakeHc {
  binDir: string;
  socketPath: string;
  home: string;
  /** `commands`: every hc command line the local core dispatched so far, oldest first. */
  state: { terminals: Map<string, FakeTerminal>; commands: string[][] };
  /** Run one hc command line as if typed by `caller` (its HC_TERMINAL_ID), on `machine` ("" local). */
  cli(args: string[], caller?: string, machine?: string): Promise<CliResult>;
  /** `hc run --bg --json [flags] -- argv...`, parsed; addresses come back as hc gives them. */
  run(argv: string[], flags?: string[], caller?: string): Promise<Record<string, unknown>>;
  /** A terminal by address, `tX` or `machine/tX`. */
  get(address: string): FakeTerminal | undefined;
  machine(name: string): FakeMachine;
  /** The argument lists of the `hc events` streams that are open now, oldest first. */
  eventStreams(): string[][];
  /** End every open `hc events` stream at once, as a core restart does; terminals stay. */
  endEventStreams(): void;
  /**
   * How long a template launch waits for the program's first status report
   * before it gives up on the first message (default 5 s; hc: up to 60 s). A
   * launch that gives up records `first_message: {sent: false, reason}` on the
   * terminal, as hc does for a program behind a dialog, and never sends it.
   */
  settings: FakeSettings;
  close(): Promise<void>;
}

export interface FakeSettings {
  statusWaitMs: number;
}

class FakeError extends Error {
  readonly kind: string;
  readonly hint: string;
  readonly code: number;
  constructor(kind: string, message: string, hint = "", code = 1) {
    super(message);
    this.kind = kind;
    this.hint = hint;
    this.code = code;
  }
}

/** hc's answer to a refused command: one JSON `error` line on stderr, and its exit code. */
function refused(e: FakeError): CliResult {
  const error = { kind: e.kind, message: e.message, hint: e.hint };
  return { stdout: "", stderr: `${JSON.stringify({ error })}\n`, code: e.code };
}

/** hc's refusal of `--on` a machine it does not have (as hc 0.1.18: exit 4). */
function unknownMachine(name: string, cores: Map<string, Core>): FakeError {
  const known = [...cores.keys()].filter((n) => n !== "");
  return new FakeError(
    "machine_unknown",
    `unknown machine "${name}"`,
    `machines: ${known.join(", ") || "none"}`,
    4,
  );
}

interface Flags {
  values: Record<string, string>;
  labels: string[];
  envs: string[];
  bools: Set<string>;
  rest: string[];
}

const VALUE_FLAGS = new Set([
  "name",
  "cwd",
  "on",
  "parent",
  "timeout",
  "lines",
  "if",
  "terminal",
  "children-of",
]);

/** hc-style flags: `--flag`, `--flag value`, `--flag=value`, `--label k=v` repeatable, `--` ends flags. */
function parseFlags(args: string[]): Flags {
  const out: Flags = { values: {}, labels: [], envs: [], bools: new Set(), rest: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      out.rest.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      out.rest.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (name === "label" || name === "env") {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (value) (name === "label" ? out.labels : out.envs).push(value);
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (value !== undefined) out.values[name] = value;
    } else out.bools.add(name);
  }
  return out;
}

/** The flags back as arguments, without `--on` (consumed by the routing). */
function stripOn(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (arg === "--on") {
      i++;
      continue;
    }
    if (arg.startsWith("--on=")) continue;
    out.push(arg);
  }
  return out;
}

/** `value` as one sh word. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function stripEscapes(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- stripping terminal sequences
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      // eslint-disable-next-line no-control-regex -- stripping terminal sequences
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // eslint-disable-next-line no-control-regex -- stripping terminal sequences
      .replace(/\x1b./g, "")
      .replace(/\r/g, "")
  );
}

interface Template {
  name: string;
  description: string;
  command: string;
  body: string;
}

function templateDir(home: string): string {
  return path.join(home, ".config", "herdr-core", "templates");
}

function parseTemplate(file: string): Template {
  const raw = readFileSync(file, "utf8");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!m) throw new Error("missing frontmatter");
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  if (!fields.command) throw new Error("missing command");
  return {
    name: fields.name ?? path.basename(file, ".md"),
    description: fields.description ?? "",
    command: fields.command,
    body: m[2]!.trim(),
  };
}

const NAMED_KEYS: Record<string, string> = {
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  space: " ",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
};

/** The bytes of a key name as `hc keys` takes them, or null for a name hc would refuse. */
function keyBytes(name: string): string | null {
  const key = name.toLowerCase();
  if (NAMED_KEYS[key] !== undefined) return NAMED_KEYS[key];
  if ([...name].length === 1) return name;
  const ctrl = /^ctrl\+([a-z])$/.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96);
  const alt = /^alt\+(.)$/.exec(name);
  if (alt) return `\x1b${alt[1]!}`;
  if (/^f([1-9]|1[0-2])$/.test(key)) return `\x1b[${key}~`;
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** `t7` as this core gives it; `lab/t7` once it crosses to the local core. */
const BARE_ADDRESS = /^t\d+$/;
/** How a machine's core keeps a parent that lives on the local core. */
const CROSS = "local/";

/** Prefix the terminal addresses in a result that crossed from machine `m`. */
function prefixAddresses(value: unknown, m: string): unknown {
  if (Array.isArray(value)) return value.map((v) => prefixAddresses(v, m));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "address" || key === "terminal" || key === "parent") && typeof v === "string") {
      // A parent on the local core comes back as the bare local address.
      if (key === "parent" && v.startsWith(CROSS)) out[key] = v.slice(CROSS.length);
      else out[key] = BARE_ADDRESS.test(v) ? `${m}/${v}` : v;
    } else out[key] = prefixAddresses(v, m);
  }
  return out;
}

type Handled = string | { stdout: string; code: number };

/** `k=v` pairs as a record; a pair without `=` is dropped. */
function labelPairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

type EventType = "created" | "status" | "turn" | "labels" | "finished" | "removed";

/** One open `hc events`: its filters, in the addresses its core uses, and where its lines go. */
interface EventStream {
  /** The core that was asked. The local one sees every machine's terminals too. */
  viewer: Core;
  args: string[];
  terminal: string | null;
  childrenOf: string | null;
  labels: Record<string, string>;
  write(line: string): void;
  /** Cut the stream from the core's side. */
  end(): void;
}

/** The event sequence and the open streams, shared by the local core and the machines. */
class EventHub {
  seq = 0;
  readonly streams = new Set<EventStream>();

  /** A terminal's address and parent as `viewer` shows them; null when it cannot see it. */
  view(
    viewer: Core,
    core: Core,
    t: FakeTerminal,
  ): { address: string; parent: string | null } | null {
    if (viewer === core) return { address: t.address, parent: t.parent };
    if (viewer.name !== "") return null;
    let parent = t.parent;
    if (parent !== null) {
      parent = parent.startsWith(CROSS) ? parent.slice(CROSS.length) : `${core.name}/${parent}`;
    }
    return { address: `${core.name}/${t.address}`, parent };
  }

  matches(
    stream: EventStream,
    view: { address: string; parent: string | null },
    labels: Record<string, string>,
  ): boolean {
    if (stream.terminal !== null && view.address !== stream.terminal) return false;
    if (stream.childrenOf !== null && view.parent !== stream.childrenOf) return false;
    return Object.entries(stream.labels).every(([k, v]) => labels[k] === v);
  }

  /** Number the change and write it to the streams that match `t`. A label change also
   *  reaches the streams that matched the labels as they were (`labelsBefore`). */
  emit(
    core: Core,
    t: FakeTerminal,
    type: EventType,
    data: unknown,
    labelsBefore?: Record<string, string>,
  ): void {
    const seq = ++this.seq;
    for (const stream of [...this.streams]) {
      const view = this.view(stream.viewer, core, t);
      if (!view) continue;
      const now = this.matches(stream, view, t.labels);
      if (!now && !(labelsBefore && this.matches(stream, view, labelsBefore))) continue;
      const params = {
        data: stream.viewer === core ? data : prefixAddresses(data, core.name),
        seq,
        terminal: view.address,
        type,
      };
      stream.write(JSON.stringify({ jsonrpc: "2.0", method: "event", params }));
    }
  }

  endAll(): void {
    for (const stream of [...this.streams]) stream.end();
  }
}

class Core {
  readonly terminals = new Map<string, FakeTerminal>();
  readonly commands: string[][] = [];
  private nextAddress = 1;
  private closed = false;

  readonly name: string;
  readonly home: string;
  /** The environment programs run with: the shim dir on PATH, this core as theirs. */
  private readonly env: NodeJS.ProcessEnv;
  /** What `exec` runs with: the same, or without the shim dir when herdr-swarm is "missing". */
  private readonly execEnv: NodeJS.ProcessEnv;
  private readonly socketPath: string;
  private readonly cores: Map<string, Core>;
  private readonly hub: EventHub;
  private readonly settings: FakeSettings;
  /** Whether `hc machine ls` shows this machine as reached through a command. */
  via = false;

  constructor(
    name: string,
    home: string,
    env: NodeJS.ProcessEnv,
    execEnv: NodeJS.ProcessEnv,
    socketPath: string,
    cores: Map<string, Core>,
    hub: EventHub,
    settings: FakeSettings,
  ) {
    this.settings = settings;
    this.name = name;
    this.home = home;
    this.env = env;
    this.execEnv = execEnv;
    this.socketPath = socketPath;
    this.cores = cores;
    this.hub = hub;
  }

  /** `signal` fires when the hc client went away; a pending `wait` then ends like hc's would,
   *  and so does an `events` stream. `stream` takes the lines of a command that prints while
   *  it runs (`events`); only the hc shim gives one. */
  async dispatch(
    args: string[],
    caller: string | undefined,
    cwd: string,
    signal?: AbortSignal,
    stdin?: string,
    stream?: (line: string) => void,
  ): Promise<CliResult> {
    const [command, ...rest] = args;
    this.commands.push([...args]);
    try {
      if (command === "events") {
        const out = await this.events(parseFlags(rest), rest, signal, stream);
        return { stdout: out, stderr: "", code: 0 };
      }
      const out = await this.handle(command ?? "", rest, caller, cwd, signal, stdin);
      return typeof out === "string"
        ? { stdout: out, stderr: "", code: 0 }
        : { stdout: out.stdout, stderr: "", code: out.code };
    } catch (err) {
      return refused(err instanceof FakeError ? err : new FakeError("internal", String(err)));
    }
  }

  private machine(name: string): Core {
    const core = this.cores.get(name);
    if (!core || name === "") throw unknownMachine(name, this.cores);
    return core;
  }

  /** Run `command` on machine `m` and bring its addresses back prefixed. */
  private async crossTo(
    m: string,
    command: string,
    args: string[],
    caller: string | undefined,
    cwd: string,
    signal: AbortSignal | undefined,
    stdin: string | undefined,
  ): Promise<Handled> {
    const target = this.machine(m);
    // The caller crosses with the run, as hc links a child to its calling terminal.
    const crossCaller = command === "run" && caller ? `${CROSS}${caller}` : undefined;
    const out = await target.handle(command, args, crossCaller, cwd, signal, stdin);
    const text = typeof out === "string" ? out : out.stdout;
    let prefixed = text;
    if (text.startsWith("{")) {
      try {
        prefixed = `${JSON.stringify(prefixAddresses(JSON.parse(text), m))}\n`;
      } catch {
        /* not JSON: as it is */
      }
    }
    return typeof out === "string" ? prefixed : { stdout: prefixed, code: out.code };
  }

  private async handle(
    command: string,
    args: string[],
    caller: string | undefined,
    cwd: string,
    signal?: AbortSignal,
    stdin?: string,
  ): Promise<Handled> {
    const flags = parseFlags(args);
    const on = flags.values.on;
    if (on !== undefined && (command === "run" || command === "exec" || command === "file")) {
      if (on === this.name) return this.handle(command, stripOn(args), caller, cwd, signal, stdin);
      return this.crossTo(on, command, stripOn(args), caller, cwd, signal, stdin);
    }
    const first = flags.rest[0];
    if (first && first.includes("/") && command !== "run" && command !== "exec") {
      const slash = first.indexOf("/");
      const m = first.slice(0, slash);
      const bare = first.slice(slash + 1);
      const rewritten = args.map((a) => (a === first ? bare : a));
      return this.crossTo(m, command, rewritten, caller, cwd, signal, stdin);
    }
    switch (command) {
      case "run":
        return this.run(flags, caller, cwd, signal);
      case "exec":
        return this.exec(flags, signal);
      case "get":
        return `${JSON.stringify(this.terminalJson(this.require(flags.rest[0])))}\n`;
      case "ls":
        return this.ls(flags);
      case "machine":
        if (flags.rest[0] !== "ls") throw new FakeError("usage", "the fake hc only has machine ls");
        return `${JSON.stringify({ machines: this.machineViews() })}\n`;
      case "file":
        return this.file(flags, stdin);
      case "label": {
        const t = this.require(flags.rest[0]);
        const before = { ...t.labels };
        // As hc: `key=value` sets a label, `key=` removes it.
        for (const [key, value] of Object.entries(labelPairs(flags.rest.slice(1)))) {
          if (value === "") delete t.labels[key];
          else t.labels[key] = value;
        }
        if (JSON.stringify(before) !== JSON.stringify(t.labels)) {
          this.hub.emit(this, t, "labels", { labels: { ...t.labels } }, before);
        }
        return flags.bools.has("json") ? `${JSON.stringify({ labels: t.labels })}\n` : "";
      }
      case "send":
        return this.send(flags, caller);
      case "read":
        return this.read(flags);
      case "wait":
        return this.wait(flags, signal);
      case "keys":
        return this.keys(flags);
      case "interrupt": {
        const t = this.requireLive(flags.rest[0]);
        this.type(t, "\x1b");
        return "";
      }
      case "kill": {
        const t = this.requireLive(flags.rest[0]);
        // Its descendants follow when it exits: see onExit.
        this.end(t, "SIGTERM");
        return flags.bools.has("json") ? `${JSON.stringify({ terminal: t.address })}\n` : "";
      }
      case "rm": {
        const t = this.require(flags.rest[0]);
        if (t.state !== "finished")
          throw new FakeError("live", `${t.address} is still running`, "hc kill it first");
        this.remove(t);
        return "";
      }
      case "templates":
        return this.templates();
      default:
        throw new FakeError("usage", `unknown command ${command}`, "see hc --help");
    }
  }

  // ---- run -----------------------------------------------------------------

  private async run(
    flags: Flags,
    caller: string | undefined,
    callerCwd: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!flags.bools.has("json"))
      throw new FakeError("unsupported", "the fake hc only supports run --json");
    const argv = flags.rest;
    if (argv.length === 0) throw new FakeError("usage", "run needs a program");
    const address = `t${this.nextAddress++}`;
    const cwd = flags.values.cwd ? path.resolve(callerCwd, flags.values.cwd) : callerCwd;
    let parent: string | null = null;
    if (!flags.bools.has("no-parent")) {
      const explicit = flags.values.parent;
      if (explicit !== undefined) {
        // As hc: resolved on this machine, whoever asked.
        if (!this.terminals.has(explicit)) {
          throw new FakeError("not_found", `no terminal "${explicit}"`, "hc ls");
        }
        parent = explicit;
      } else if (caller && (caller.startsWith(CROSS) || this.terminals.has(caller))) {
        parent = caller;
      }
    }
    const labels = labelPairs(flags.labels);
    const t: FakeTerminal = {
      address,
      argv,
      cwd,
      labels,
      parent,
      state: "live",
      status: null,
      exit_code: null,
      signal: null,
      reason: null,
      killed: false,
      created_ms: Date.now(),
      finished_ms: null,
      reported: false,
      status_ms: null,
      pid: null,
      name: flags.values.name ?? null,
      template: null,
      turn: 0,
      keys: [],
      child: null,
      output: "",
      pendingOsc: "",
      paste: false,
      notify: !flags.bools.has("no-notify"),
      outlive: flags.bools.has("outlive-parent"),
      rm: flags.bools.has("rm"),
      waiters: new Set(),
    };

    const templateFile = path.join(templateDir(this.home), `${argv[0]}.md`);
    let template: Template | null = null;
    if (!argv[0]!.includes("/") && existsSync(templateFile)) {
      template = parseTemplate(templateFile);
      t.template = template.name;
    }

    const env: NodeJS.ProcessEnv = {
      ...this.env,
      HC_TERMINAL_ID: address,
      HC_TERMINAL_SOCKET: this.socketPath,
      HC_SCOPE: "fake",
    };
    let file: string;
    let args: string[];
    if (template) {
      file = "/bin/sh";
      args = ["-c", template.command];
    } else {
      const found = findOnPath(argv[0]!, env);
      if (!found) throw new FakeError("spawn", `${argv[0]}: command not found`);
      file = found;
      args = argv.slice(1);
    }
    const child = spawn(file, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    t.child = child;
    t.pid = child.pid ?? null;
    this.terminals.set(address, t);
    this.hub.emit(this, t, "created", this.terminalJson(t));
    child.stdin!.on("error", () => undefined);
    child.stdout!.on("data", (d: Buffer) => this.onOutput(t, d.toString("utf8")));
    child.stderr!.on("data", (d: Buffer) => this.onOutput(t, d.toString("utf8")));
    child.on("error", (err) => {
      this.onOutput(t, `${err.message}\n`);
      this.onExit(t, 127, null);
    });
    child.on("exit", (code, signal) => this.onExit(t, code, signal));

    if (template) {
      const task = argv.slice(1).join(" ");
      t.first_message = await this.firstMessage(t, template, task, caller);
    }
    if (!flags.bools.has("bg")) {
      // As hc without --bg: wait for the exit, then answer with what the program printed.
      await this.until(t, () => t.state === "finished", RUN_WAIT_MS, signal);
      return `${JSON.stringify({ ...this.runJson(t), output: t.output })}\n`;
    }
    return `${JSON.stringify(this.runJson(t))}\n`;
  }

  /** Once the program reports status, paste the template body plus the task as hc does. */
  private async firstMessage(
    t: FakeTerminal,
    template: Template,
    task: string,
    caller: string | undefined,
  ): Promise<Record<string, unknown>> {
    const reported = await this.until(
      t,
      () => t.status !== null || t.state === "finished",
      this.settings.statusWaitMs,
    );
    if (!reported || t.state === "finished") {
      // hc 0.1.19's words for a program that never reported.
      const silent = `it never reported its status, so it may be showing a dialog; check its screen (hc read ${t.address}), then hc send ${t.address}`;
      return { sent: false, reason: t.state === "finished" ? "exited" : silent };
    }
    const from = caller ?? "hc";
    const text = `<hc from="${from}" reach="hc send ${from} when done or stuck">${template.body}\n\n${task}</hc>`;
    const before = t.turn;
    await this.paste(t, text);
    const started = await this.until(t, () => this.startedSince(t, before), STARTED_WAIT_MS);
    return { sent: true, started, turn: t.turn };
  }

  /** The program went working since `turn` (or already finished that turn in one chunk). */
  private startedSince(t: FakeTerminal, turn: number): boolean {
    return t.turn > turn || t.status?.state === "working";
  }

  private runJson(t: FakeTerminal): Record<string, unknown> {
    const out: Record<string, unknown> = {
      address: t.address,
      agent: path.basename(t.argv[0]!),
      cwd: t.cwd,
      parent: t.parent,
      state: t.state,
      turn: t.turn,
    };
    if (t.first_message) out.first_message = t.first_message;
    return out;
  }

  // ---- exec, files, machines --------------------------------------------------

  /** `hc exec [--json] [--timeout s] [--env K=V] [--cwd d] -- argv`: the program's output and exit code. */
  private async exec(flags: Flags, signal?: AbortSignal): Promise<Handled> {
    const argv = flags.rest;
    if (argv.length === 0) throw new FakeError("usage", "exec needs a program");
    const seconds = Math.min(
      EXEC_MAX_TIMEOUT_S,
      Number(flags.values.timeout ?? EXEC_DEFAULT_TIMEOUT_S),
    );
    const env: NodeJS.ProcessEnv = { ...this.execEnv };
    for (const pair of flags.envs) {
      const eq = pair.indexOf("=");
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const cwd = flags.values.cwd ? path.resolve(this.home, flags.values.cwd) : this.home;
    // No shell: a relative program is from the cwd, a bare one from PATH.
    const program = argv[0]!.includes("/") ? path.resolve(cwd, argv[0]!) : argv[0]!;
    const file = findOnPath(program, env);
    if (!file) throw new FakeError("spawn_failed", `${argv[0]}: not found`, "install it there");
    const started = Date.now();
    const child = spawn(file, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (d: Buffer) => out.push(d));
    child.stderr!.on("data", (d: Buffer) => err.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, seconds * 1000);
    const onAbort = (): void => {
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.on("error", () => resolve({ code: 127, signal: null }));
        child.on("close", (code, sig) => resolve({ code, signal: sig }));
      },
    );
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    const result = {
      code: ended.code,
      ms: Date.now() - started,
      signal: ended.signal ? os.constants.signals[ended.signal] : null,
      stderr: Buffer.concat(err).toString("base64"),
      stdout: Buffer.concat(out).toString("base64"),
      timed_out: timedOut,
      truncated: false,
    };
    // As hc: the program's exit code is in the result; hc itself exits 0.
    if (flags.bools.has("json")) return { stdout: `${JSON.stringify(result)}\n`, code: 0 };
    return { stdout: Buffer.concat(out).toString("utf8"), code: 0 };
  }

  /**
   * `hc file write [--json] <path>`: stdin becomes the file, under this machine's
   * home when relative. `hc file read <path>` prints the file as it is.
   */
  private file(flags: Flags, stdin: string | undefined): string {
    const [sub, target] = flags.rest;
    if ((sub !== "write" && sub !== "read") || !target) {
      throw new FakeError("usage", "the fake hc only has file read and file write");
    }
    const file = path.isAbsolute(target) ? target : path.join(this.home, target);
    if (sub === "read") {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        throw new FakeError("not_found", `no file ${file}`, "check the path, or hc exec ls", 3);
      }
      if (!flags.bools.has("json")) return text;
      // As hc 0.1.23: the lines it gave and the file's count beside the text.
      const lines = text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
      return `${JSON.stringify({ first: 1, last: lines, lines, text })}\n`;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const data = stdin ?? "";
    writeFileSync(file, data);
    const result = { bytes: Buffer.byteLength(data), path: file };
    return flags.bools.has("json") ? `${JSON.stringify(result)}\n` : `wrote ${file}\n`;
  }

  private machineViews(): Record<string, unknown>[] {
    if (this.name !== "") return [];
    return [...this.cores.values()]
      .filter((c) => c.name !== "")
      .map((c) => ({
        name: c.name,
        host: `${c.name}.fake`,
        id: `fake-${c.name}`,
        session: null,
        state: "connected",
        since_ms: null,
        target: c.name,
        temporary: false,
        version: "0.1.18",
        via: c.via,
        why: null,
      }));
  }

  // ---- output, status, exit --------------------------------------------------

  private onOutput(t: FakeTerminal, chunk: string): void {
    t.output += chunk;
    t.pendingOsc += chunk;
    if (t.pendingOsc.includes("\x1b[?2004h")) t.paste = true;
    if (t.pendingOsc.lastIndexOf("\x1b[?2004l") > t.pendingOsc.lastIndexOf("\x1b[?2004h"))
      t.paste = false;
    const reports = parseReports(t.pendingOsc);
    for (const rec of reports) {
      const prev = t.status?.state ?? null;
      if (rec.state === "clear") t.status = null;
      else {
        const status: FakeStatus = { state: rec.state ?? "idle" };
        if (rec.app) status.app = rec.app;
        if (rec.kind) status.kind = rec.kind;
        if (rec.msg) status.msg = Buffer.from(rec.msg, "base64").toString("utf8");
        t.status = status;
      }
      t.reported = true;
      t.status_ms = Date.now();
      // Every report is an event, a repeated one too: a reader has to cope with both.
      this.hub.emit(this, t, "status", this.statusData(t));
      if (prev === "working" && t.status?.state !== "working") {
        t.turn += 1;
        this.hub.emit(this, t, "turn", { state: t.status?.state ?? null, turn: t.turn });
      }
    }
    if (reports.length > 0) this.wake(t);
    // Keep only a possibly unterminated tail for the next chunk.
    const lastOsc = t.pendingOsc.lastIndexOf("\x1b]7501;");
    const lastEnd = Math.max(t.pendingOsc.lastIndexOf("\x1b\\"), t.pendingOsc.lastIndexOf("\x07"));
    t.pendingOsc = lastOsc > lastEnd ? t.pendingOsc.slice(lastOsc) : t.pendingOsc.slice(-16);
  }

  private onExit(t: FakeTerminal, code: number | null, signal: NodeJS.Signals | null): void {
    if (t.state === "finished") return;
    t.state = "finished";
    t.exit_code = code;
    t.signal = signal;
    t.reason = t.killed ? "killed" : "exited";
    t.finished_ms = Date.now();
    // As hc: the status goes with the program, and that is an event of its own.
    if (t.status) {
      t.status = null;
      t.status_ms = t.finished_ms;
      this.hub.emit(this, t, "status", this.statusData(t));
    }
    this.hub.emit(this, t, "finished", {
      exit_code: code,
      finished_ms: t.finished_ms,
      reason: t.reason,
      signal: signal ? (os.constants.signals[signal] ?? null) : null,
    });
    this.wake(t);
    if (this.closed) return;
    // Die with the parent: each child's own exit takes its children in turn.
    for (const child of this.terminals.values()) {
      if (child.parent === t.address && child.state === "live" && !child.outlive)
        this.end(child, "SIGHUP");
    }
    const parent = t.parent ? this.terminals.get(t.parent) : undefined;
    if (t.notify && parent && parent.state === "live" && parent.status) {
      const last = stripEscapes(t.output).trim().split("\n").slice(-3).join("\n");
      const note = `<hc>${t.address} exited (${t.reason}). Last lines:\n${last}\nRead: hc read ${t.address}</hc>`;
      void this.paste(parent, note);
    }
    if (t.rm) this.remove(t);
  }

  /** hc ends a terminal: `how`, then SIGKILL a second later for a program that stays. */
  private end(t: FakeTerminal, how: NodeJS.Signals): void {
    t.killed = true;
    t.child?.kill(how);
    setTimeout(() => {
      if (t.state === "live") t.child?.kill("SIGKILL");
    }, 1000).unref();
  }

  private remove(t: FakeTerminal): void {
    if (this.terminals.delete(t.address)) this.hub.emit(this, t, "removed", null);
  }

  private statusData(t: FakeTerminal): Record<string, unknown> {
    return { records: {}, reported: t.reported, status: t.status ? { ...t.status } : null };
  }

  // ---- events ----------------------------------------------------------------------

  /** A filter's terminal has to exist, here or on the machine it names (as hc: `not_found`). */
  private known(address: string | undefined): string | null {
    if (address === undefined) return null;
    const slash = address.indexOf("/");
    const core = slash < 0 ? this : this.machine(address.slice(0, slash));
    if (!core.terminals.has(address.slice(slash + 1))) {
      throw new FakeError("not_found", `no terminal "${address}"`, "see `hc ls --all`");
    }
    return address;
  }

  /** The records a stream starts from: this core's terminals, finished ones included, and
   *  from the local core each machine's, prefixed. */
  private snapshot(stream: EventStream): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const core of this.cores.values()) {
      for (const t of core.terminals.values()) {
        const view = this.hub.view(this, core, t);
        if (!view || !this.hub.matches(stream, view, t.labels)) continue;
        const json = core.terminalJson(t);
        out.push(core === this ? json : (prefixAddresses(json, core.name) as typeof json));
      }
    }
    return out;
  }

  /** `hc events`: the snapshot line, then every matching change, until the client goes away
   *  (`signal`) or the streams are cut (a refusal, as when the real core goes away). */
  private events(
    flags: Flags,
    args: string[],
    signal: AbortSignal | undefined,
    write: ((line: string) => void) | undefined,
  ): Promise<string> {
    if (!write)
      throw new FakeError("unsupported", "the fake hc streams events to the hc shim only");
    const stream: EventStream = {
      viewer: this,
      args: [...args],
      terminal: this.known(flags.values.terminal),
      childrenOf: this.known(flags.values["children-of"]),
      labels: labelPairs(flags.labels),
      write,
      end: () => undefined,
    };
    write(JSON.stringify({ channel: null, seq: this.hub.seq, terminals: this.snapshot(stream) }));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return resolve("");
      const onAbort = (): void => {
        this.hub.streams.delete(stream);
        resolve("");
      };
      stream.end = () => {
        this.hub.streams.delete(stream);
        signal?.removeEventListener("abort", onAbort);
        reject(new FakeError("disconnected", "the core went away", "hc server status"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.hub.streams.add(stream);
    });
  }

  private wake(t: FakeTerminal): void {
    for (const fn of [...t.waiters]) fn();
  }

  /** Resolve true when `cond()` holds within `ms`, re-checked on every status change or
   *  exit; false on the deadline or when `signal` fires. Pending ones show in `t.waiters`. */
  private until(
    t: FakeTerminal,
    cond: () => boolean,
    ms: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      if (cond()) return resolve(true);
      if (signal?.aborted) return resolve(false);
      const done = (value: boolean): void => {
        clearTimeout(timer);
        t.waiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(false), ms);
      const check = (): void => {
        if (cond()) done(true);
      };
      t.waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ---- typing into a terminal ----------------------------------------------------

  private type(t: FakeTerminal, text: string): void {
    const stdin = t.child?.stdin;
    if (stdin && stdin.writable) stdin.write(text);
  }

  /** Paste `text` as hc does: bracketed when the program asked for it, then Enter 200 ms later. */
  private async paste(t: FakeTerminal, text: string): Promise<void> {
    this.type(t, t.paste ? `${PASTE_START}${text}${PASTE_END}` : text);
    await sleep(ENTER_DELAY_MS);
    this.type(t, "\r");
  }

  /**
   * `hc keys [--json] <terminal> <keys...>`: each named key goes to the program
   * as the bytes a terminal sends for it, and is kept in the terminal's `keys`.
   * An unknown name fails the whole call; nothing is pressed.
   */
  private keys(flags: Flags): string {
    const t = this.requireLive(flags.rest[0]);
    const names = flags.rest.slice(1);
    if (names.length === 0) throw new FakeError("usage", "keys needs at least one key");
    const bytes = names.map((name) => {
      const b = keyBytes(name);
      if (b === null) throw new FakeError("usage", `unknown key "${name}"`, "see hc keys --help");
      return b;
    });
    for (const [i, b] of bytes.entries()) {
      t.keys.push(names[i]!);
      this.type(t, b);
    }
    const result = { status: t.status?.state ?? null, turn: t.turn };
    return flags.bools.has("json") ? `${JSON.stringify(result)}\n` : "";
  }

  private async send(flags: Flags, caller: string | undefined): Promise<string> {
    const t = this.requireLive(flags.rest[0]);
    const text = flags.rest.slice(1).join(" ");
    if (!text) throw new FakeError("usage", "send needs text");
    if (t.status?.state === "blocked" && !flags.bools.has("force")) {
      throw new FakeError("blocked", `${t.address} is blocked`, "pass --force to send anyway", 9);
    }
    const cond = flags.values.if;
    if (cond && (t.status?.state ?? "idle") !== cond) {
      throw new FakeError("condition", `${t.address} is not ${cond}`, "drop --if to send anyway");
    }
    const before = t.turn;
    // hc wraps what a terminal sends (HC_TERMINAL_ID set); from outside one, the text goes as it is.
    await this.paste(t, caller ? `<hc from="${caller}">${text}</hc>` : text);
    const started = await this.until(t, () => this.startedSince(t, before), STARTED_WAIT_MS);
    const result = { started, status: t.status?.state ?? null, turn: t.turn };
    return flags.bools.has("json") ? `${JSON.stringify(result)}\n` : `sent to ${t.address}\n`;
  }

  // ---- queries ---------------------------------------------------------------------

  private read(flags: Flags): string {
    const t = this.require(flags.rest[0]);
    const history = Number(flags.values.lines ?? 0);
    const lines = stripEscapes(t.output).split("\n");
    const text = lines.slice(-(history + 50)).join("\n");
    const result = { text, complete: true, how: "fake" };
    return flags.bools.has("json") ? `${JSON.stringify(result)}\n` : `${text}\n`;
  }

  /** As hc: a program that never reported status counts as working until it exits. */
  private async wait(flags: Flags, signal?: AbortSignal): Promise<string> {
    const t = this.require(flags.rest[0]);
    const timeoutMs = Number(flags.values.timeout ?? 60) * 1000;
    const notWorking = (): boolean => t.status !== null && t.status.state !== "working";
    let reason: string;
    if (t.state === "finished") reason = "exit";
    else if (notWorking()) reason = "status";
    else {
      const changed = await this.until(
        t,
        () => t.state === "finished" || notWorking(),
        timeoutMs,
        signal,
      );
      reason = !changed ? "timeout" : (t.state as string) === "finished" ? "exit" : "status";
    }
    const result = {
      terminal: t.address,
      // Real hc: `ended` is true for a status change and for an exit; only a timeout is false.
      ended: reason !== "timeout",
      reason,
      status: t.status?.state ?? null,
      turn: t.turn,
      exit_code: t.exit_code,
      signal: t.signal,
      children: [],
    };
    return flags.bools.has("json") ? `${JSON.stringify(result)}\n` : `${reason}\n`;
  }

  /** This core's rows, then (from the local core) each machine's, prefixed, as hc lists them. */
  private ls(flags: Flags): string {
    const wanted = labelPairs(flags.labels);
    // A parent as hc shows it from here: on the machine `m/tX`, the local caller bare.
    const parentOf = (t: FakeTerminal, prefix: string): string | null => {
      if (t.parent === null) return null;
      if (t.parent.startsWith(CROSS)) return t.parent.slice(CROSS.length);
      return `${prefix}${t.parent}`;
    };
    const rows = (core: Core, prefix: string): Record<string, unknown>[] =>
      [...core.terminals.values()]
        .filter((t) => flags.bools.has("all") || t.state === "live")
        .filter((t) => Object.entries(wanted).every(([k, v]) => t.labels[k] === v))
        .map((t) => {
          const row: Record<string, unknown> = {
            address: `${prefix}${t.address}`,
            agent: path.basename(t.argv[0]!),
            cwd: t.cwd,
            parent: parentOf(t, prefix),
            state: t.state,
            turn: t.turn,
          };
          if (t.status) row.status = t.status.state;
          return row;
        });
    const terminals = rows(this, "");
    if (this.name === "") {
      for (const core of this.cores.values()) {
        if (core.name !== "") terminals.push(...rows(core, `${core.name}/`));
      }
    }
    return `${JSON.stringify({ terminals, machines: this.machineViews(), hidden_finished: 0 })}\n`;
  }

  terminalJson(t: FakeTerminal): Record<string, unknown> {
    const out: Record<string, unknown> = {
      address: t.address,
      argv: t.argv,
      cwd: t.cwd,
      labels: { ...t.labels },
      parent: t.parent,
      state: t.state,
      status: t.status ? { ...t.status } : null,
      exit_code: t.exit_code,
      reason: t.reason,
      signal: t.signal ? (os.constants.signals[t.signal as NodeJS.Signals] ?? null) : null,
      pid: t.pid,
      name: t.name,
      template: t.template,
      turn: t.turn,
      created_ms: t.created_ms,
      finished_ms: t.finished_ms,
      die_with_parent: t.parent !== null && !t.outlive,
      notify: t.notify,
      rm: t.rm,
      reported: t.reported,
      status_ms: t.status_ms,
    };
    if (t.first_message) out.first_message = t.first_message;
    return out;
  }

  private templates(): string {
    const dir = templateDir(this.home);
    let files: string[] = [];
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .sort();
    } catch {
      /* no templates */
    }
    const templates = files.map((f) => {
      try {
        const t = parseTemplate(path.join(dir, f));
        return { name: t.name, description: t.description, command: t.command };
      } catch (err) {
        return { name: path.basename(f, ".md"), error: String(err) };
      }
    });
    return `${JSON.stringify({ templates })}\n`;
  }

  private require(address: string | undefined): FakeTerminal {
    const t = address ? this.terminals.get(address) : undefined;
    if (!t) throw new FakeError("not_found", `no terminal ${address ?? ""}`, "hc ls");
    return t;
  }

  private requireLive(address: string | undefined): FakeTerminal {
    const t = this.require(address);
    if (t.state !== "live") throw new FakeError("finished", `${t.address} has finished`, "hc rm");
    return t;
  }

  async close(): Promise<void> {
    this.closed = true;
    const exits: Promise<void>[] = [];
    for (const t of this.terminals.values()) {
      if (t.state !== "live" || !t.child) continue;
      exits.push(new Promise((resolve) => t.child!.once("exit", () => resolve())));
      t.child.kill("SIGKILL");
    }
    await Promise.race([Promise.all(exits), sleep(2000)]);
  }
}

export interface StartFakeHcOptions {
  /** The environment children inherit (default: this process's). */
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Machines reachable from the local core, by name. */
  machines?: Record<string, FakeMachineOptions>;
}

/** Start a fake core for a sandbox; `env` is the environment its children inherit. */
export async function startFakeHc(
  sandboxDir: string,
  opts: StartFakeHcOptions = {},
): Promise<FakeHc> {
  const home = opts.home ?? path.join(sandboxDir, "home");
  const binDir = path.join(sandboxDir, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const socketPath = path.join(sandboxDir, "hc.sock");
  const base = { ...(opts.env ?? process.env) };
  for (const key of Object.keys(base)) if (key.startsWith("HC_")) delete base[key];
  delete base.FAKE_HC_MACHINE;
  const nodeDir = path.dirname(process.execPath);
  // Without herdr-swarm, the PATH is hc (always on its own machine), node and the
  // system dirs only: this machine's own ~/.local/bin (a real herdr-swarm) must not
  // stand in for the missing one.
  const hcOnlyDir = path.join(binDir, "hc-only");
  mkdirSync(hcOnlyDir, { recursive: true });
  // A machine's own `uname` and `launchctl` (its `sysDir`) come first on both PATHs.
  const envFor = (
    machineHome: string,
    name: string,
    withShim: boolean,
    sysDir?: string,
  ): NodeJS.ProcessEnv => ({
    ...base,
    HOME: machineHome,
    PATH: [
      sysDir ?? "",
      ...(withShim ? [binDir, nodeDir, base.PATH ?? ""] : [hcOnlyDir, nodeDir, "/usr/bin", "/bin"]),
    ]
      .filter(Boolean)
      .join(":"),
    ...(name ? { FAKE_HC_MACHINE: name } : {}),
  });
  const shim = (file: string, body: string): void => {
    writeFileSync(path.join(binDir, file), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(binDir, file), 0o755);
  };
  const self = fileURLToPath(import.meta.url);
  shim("hc", `FAKE_HC_SOCKET="${socketPath}" exec "${process.execPath}" "${self}" cli "$@"`);
  shim(
    "hc-only/hc",
    `FAKE_HC_SOCKET="${socketPath}" exec "${process.execPath}" "${self}" cli "$@"`,
  );
  shim(
    "herdr-swarm",
    `exec "${process.execPath}" "${
      process.env.HERDR_SWARM_TEST_BUNDLE === "1"
        ? path.join(ROOT, "dist", "herdr-swarm.js")
        : path.join(ROOT, "src", "cli.ts")
    }" "$@"`,
  );

  const cores = new Map<string, Core>();
  const hub = new EventHub();
  const settings: FakeSettings = { statusWaitMs: STATUS_WAIT_MS };
  const local = new Core(
    "",
    home,
    envFor(home, "", true),
    envFor(home, "", true),
    socketPath,
    cores,
    hub,
    settings,
  );
  cores.set("", local);
  for (const [name, machine] of Object.entries(opts.machines ?? {})) {
    if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error(`machine name ${name}: letters, digits, - _`);
    const machineHome = path.join(sandboxDir, "machines", name);
    mkdirSync(machineHome, { recursive: true });
    const withShim = machine.herdrSwarm !== false;
    // The machine's kernel name and launchd session, as programs there see them.
    const sysDir = path.join(binDir, "machines", name);
    mkdirSync(sysDir, { recursive: true });
    const kernel = shellQuote(machine.os ?? "Darwin");
    const session = shellQuote(machine.session ?? "Aqua");
    shim(
      `machines/${name}/uname`,
      [
        `case "\${1:-}" in ""|-s) echo ${kernel}; exit 0 ;; esac`,
        'for real in /usr/bin/uname /bin/uname; do [ -x "$real" ] && exec "$real" "$@"; done',
        "exit 127",
      ].join("\n"),
    );
    shim(
      `machines/${name}/launchctl`,
      [
        `[ "\${1:-}" = managername ] && { echo ${session}; exit 0; }`,
        'echo "fake launchctl: $*" >&2',
        "exit 1",
      ].join("\n"),
    );
    const core = new Core(
      name,
      machineHome,
      envFor(machineHome, name, true, sysDir),
      envFor(machineHome, name, withShim, sysDir),
      socketPath,
      cores,
      hub,
      settings,
    );
    core.via = machine.via === true;
    cores.set(name, core);
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl);
      buffer = "";
      const req = JSON.parse(line) as {
        args: string[];
        caller?: string;
        cwd: string;
        machine?: string;
        stdin?: string;
      };
      const core = cores.get(req.machine ?? "");
      // A command that prints while it runs: each line goes out as `{"out": line}`,
      // ahead of the result.
      const stream = (out: string): void => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ out })}\n`);
      };
      const pending = core
        ? core.dispatch(req.args, req.caller, req.cwd, gone.signal, req.stdin, stream)
        : Promise.resolve(refused(unknownMachine(req.machine ?? "", cores)));
      void pending.then((res) => {
        socket.end(`${JSON.stringify(res)}\n`);
      });
    });
    // The shim process died (its caller aborted): nothing waits for the answer.
    const gone = new AbortController();
    socket.on("close", () => gone.abort());
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  const lookup = (address: string): FakeTerminal | undefined => {
    const slash = address.indexOf("/");
    if (slash < 0) return local.terminals.get(address);
    return cores.get(address.slice(0, slash))?.terminals.get(address.slice(slash + 1));
  };
  return {
    binDir,
    socketPath,
    home,
    state: { terminals: local.terminals, commands: local.commands },
    cli: (args, caller, machine = "") => {
      const core = cores.get(machine);
      if (!core) throw new Error(`no machine ${machine}`);
      return core.dispatch(args, caller, process.cwd());
    },
    run: async (argv, flags = [], caller) => {
      const res = await local.dispatch(
        ["run", "--bg", "--json", ...flags, "--", ...argv],
        caller,
        process.cwd(),
      );
      if (res.code !== 0) throw new Error(res.stderr);
      return JSON.parse(res.stdout) as Record<string, unknown>;
    },
    get: lookup,
    machine: (name) => {
      const core = cores.get(name);
      if (!core || name === "") throw new Error(`no machine ${name}`);
      return { name, home: core.home, terminals: core.terminals, commands: core.commands };
    },
    eventStreams: () => [...hub.streams].map((s) => [...s.args]),
    endEventStreams: () => hub.endAll(),
    settings,
    close: async () => {
      hub.endAll();
      await Promise.all([...cores.values()].map((c) => c.close()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- CLI mode: `node test/fake-hc.ts cli <args>` from the hc shim -------------------

async function cliMain(): Promise<void> {
  const socketPath = process.env.FAKE_HC_SOCKET ?? process.env.HC_TERMINAL_SOCKET;
  if (!socketPath) {
    process.stderr.write('{"error":{"kind":"fake","message":"FAKE_HC_SOCKET unset","hint":""}}\n');
    process.exit(2);
  }
  const args = process.argv.slice(3);
  let stdin: string | undefined;
  if (args[0] === "file" && args.includes("write")) {
    try {
      stdin = readFileSync(0, "utf8");
    } catch {
      stdin = "";
    }
  }
  const req = {
    args,
    caller: process.env.HC_TERMINAL_ID,
    cwd: process.cwd(),
    machine: process.env.FAKE_HC_MACHINE ?? "",
    ...(stdin !== undefined ? { stdin } : {}),
  };
  const socket = net.connect(socketPath);
  socket.setEncoding("utf8");
  let buffer = "";
  let result: CliResult | undefined;
  // One JSON object per line: `{"out": line}` for a line to print now (`events`), and
  // last the result.
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as CliResult | { out: string };
      if ("out" in msg) process.stdout.write(`${msg.out}\n`);
      else result = msg;
    }
  });
  // Whoever read the stream closed it.
  process.stdout.on("error", () => process.exit(0));
  socket.on("error", (err) => {
    process.stderr.write(
      `{"error":{"kind":"fake","message":${JSON.stringify(err.message)},"hint":""}}\n`,
    );
    process.exit(2);
  });
  socket.on("close", () => {
    const res = result ?? { stdout: "", stderr: "", code: 2 };
    process.stdout.write(res.stdout);
    process.stderr.write(res.stderr);
    process.exitCode = res.code;
  });
  socket.write(`${JSON.stringify(req)}\n`);
}

if (
  process.argv[2] === "cli" &&
  path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)
) {
  void cliMain();
}
