/**
 * A fake herdr-core for tests: an in-process core that owns child processes
 * and answers the `hc` subcommands the swarm code uses, plus a CLI mode that
 * the `hc` shim on `binDir` runs (`node test/fake-hc.ts cli <args>`). The
 * shim carries the core's socket path in `FAKE_HC_SOCKET`. Shapes mimic hc
 * 0.1.18 so `src/` never special-cases tests.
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
  pid: number | null;
  name: string | null;
  template: string | null;
  turn: number;
  first_message?: Record<string, unknown>;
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

export interface FakeHc {
  binDir: string;
  socketPath: string;
  home: string;
  /** `commands`: every hc command line dispatched so far, oldest first. */
  state: { terminals: Map<string, FakeTerminal>; commands: string[][] };
  /** Run one hc command line as if typed by `caller` (its HC_TERMINAL_ID). */
  cli(args: string[], caller?: string): Promise<CliResult>;
  /** `hc run --bg --json [flags] -- argv...`, parsed. */
  run(argv: string[], flags?: string[], caller?: string): Promise<Record<string, unknown>>;
  get(address: string): FakeTerminal | undefined;
  close(): Promise<void>;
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

interface Flags {
  values: Record<string, string>;
  labels: string[];
  bools: Set<string>;
  rest: string[];
}

const VALUE_FLAGS = new Set(["name", "cwd", "on", "parent", "timeout", "lines", "if"]);

/** hc-style flags: `--flag`, `--flag value`, `--flag=value`, `--label k=v` repeatable, `--` ends flags. */
function parseFlags(args: string[]): Flags {
  const out: Flags = { values: {}, labels: [], bools: new Set(), rest: [] };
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
    if (name === "label") {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (value) out.labels.push(value);
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (value !== undefined) out.values[name] = value;
    } else out.bools.add(name);
  }
  return out;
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

class Core {
  readonly terminals = new Map<string, FakeTerminal>();
  readonly commands: string[][] = [];
  private nextAddress = 1;
  private closed = false;

  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly socketPath: string;

  constructor(home: string, env: NodeJS.ProcessEnv, socketPath: string) {
    this.home = home;
    this.env = env;
    this.socketPath = socketPath;
  }

  /** `signal` fires when the hc client went away; a pending `wait` then ends like hc's would. */
  async dispatch(
    args: string[],
    caller: string | undefined,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CliResult> {
    const [command, ...rest] = args;
    this.commands.push([...args]);
    try {
      const stdout = await this.handle(command ?? "", rest, caller, cwd, signal);
      return { stdout, stderr: "", code: 0 };
    } catch (err) {
      const e = err instanceof FakeError ? err : new FakeError("internal", String(err));
      const error = { kind: e.kind, message: e.message, hint: e.hint };
      return { stdout: "", stderr: `${JSON.stringify({ error })}\n`, code: e.code };
    }
  }

  private async handle(
    command: string,
    args: string[],
    caller: string | undefined,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const flags = parseFlags(args);
    switch (command) {
      case "run":
        return this.run(flags, caller, cwd);
      case "get":
        return `${JSON.stringify(this.terminalJson(this.require(flags.rest[0])))}\n`;
      case "ls":
        return this.ls(flags);
      case "label": {
        const t = this.require(flags.rest[0]);
        for (const pair of flags.rest.slice(1)) {
          const eq = pair.indexOf("=");
          if (eq > 0) t.labels[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
        return flags.bools.has("json") ? `${JSON.stringify({ labels: t.labels })}\n` : "";
      }
      case "send":
        return this.send(flags, caller);
      case "read":
        return this.read(flags);
      case "wait":
        return this.wait(flags, signal);
      case "interrupt": {
        const t = this.requireLive(flags.rest[0]);
        this.type(t, "\x1b");
        return "";
      }
      case "kill": {
        const t = this.requireLive(flags.rest[0]);
        t.child?.kill("SIGTERM");
        setTimeout(() => {
          if (t.state === "live") t.child?.kill("SIGKILL");
        }, 1000).unref();
        return flags.bools.has("json") ? `${JSON.stringify({ terminal: t.address })}\n` : "";
      }
      case "rm": {
        const t = this.require(flags.rest[0]);
        if (t.state !== "finished")
          throw new FakeError("live", `${t.address} is still running`, "hc kill it first");
        this.terminals.delete(t.address);
        return "";
      }
      case "templates":
        return this.templates();
      default:
        throw new FakeError("usage", `unknown command ${command}`, "see hc --help");
    }
  }

  // ---- run -----------------------------------------------------------------

  private async run(flags: Flags, caller: string | undefined, callerCwd: string): Promise<string> {
    if (!flags.bools.has("bg") || !flags.bools.has("json"))
      throw new FakeError("unsupported", "the fake hc only supports run --bg --json");
    const argv = flags.rest;
    if (argv.length === 0) throw new FakeError("usage", "run needs a program");
    const address = `t${this.nextAddress++}`;
    const cwd = flags.values.cwd ? path.resolve(callerCwd, flags.values.cwd) : callerCwd;
    let parent: string | null = null;
    if (!flags.bools.has("no-parent")) {
      const wanted = flags.values.parent ?? caller;
      if (wanted && this.terminals.has(wanted)) parent = wanted;
    }
    const labels: Record<string, string> = {};
    for (const pair of flags.labels) {
      const eq = pair.indexOf("=");
      if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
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
      pid: null,
      name: flags.values.name ?? null,
      template: null,
      turn: 0,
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
      STATUS_WAIT_MS,
    );
    if (!reported || t.state === "finished") {
      return { sent: false, reason: t.state === "finished" ? "exited" : "no status report" };
    }
    const from = caller ?? "hc";
    const text = `<hc from="${from}" reach="hc send ${from} when done or stuck">${template.body}\n\n${task}</hc>`;
    await this.paste(t, text);
    const started = await this.until(t, () => t.status?.state === "working", STARTED_WAIT_MS);
    return { sent: true, started, turn: t.turn };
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
      if (prev === "working" && t.status?.state !== "working") t.turn += 1;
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
    t.reason = signal ? `signal ${signal}` : `exit ${code ?? 0}`;
    this.wake(t);
    if (this.closed) return;
    for (const child of this.terminals.values()) {
      if (child.parent === t.address && child.state === "live" && !child.outlive)
        child.child?.kill("SIGHUP");
    }
    const parent = t.parent ? this.terminals.get(t.parent) : undefined;
    if (t.notify && parent && parent.state === "live" && parent.status) {
      const last = stripEscapes(t.output).trim().split("\n").slice(-3).join("\n");
      const note = `<hc>${t.address} exited (${t.reason}). Last lines:\n${last}\nRead: hc read ${t.address}</hc>`;
      void this.paste(parent, note);
    }
    if (t.rm) this.terminals.delete(t.address);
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
    await this.paste(t, `<hc from="${caller ?? "hc"}">${text}</hc>`);
    const started = await this.until(t, () => t.status?.state === "working", STARTED_WAIT_MS);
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

  private async wait(flags: Flags, signal?: AbortSignal): Promise<string> {
    const t = this.require(flags.rest[0]);
    const timeoutMs = Number(flags.values.timeout ?? 60) * 1000;
    let reason: string;
    if (t.state === "finished") reason = "exit";
    else if (t.status?.state !== "working") reason = "status";
    else {
      const changed = await this.until(
        t,
        () => t.state === "finished" || t.status?.state !== "working",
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

  private ls(flags: Flags): string {
    const wanted: Record<string, string> = {};
    for (const pair of flags.labels) {
      const eq = pair.indexOf("=");
      if (eq > 0) wanted[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const rows = [...this.terminals.values()]
      .filter((t) => flags.bools.has("all") || t.state === "live")
      .filter((t) => Object.entries(wanted).every(([k, v]) => t.labels[k] === v))
      .map((t) => {
        const row: Record<string, unknown> = {
          address: t.address,
          agent: path.basename(t.argv[0]!),
          cwd: t.cwd,
          state: t.state,
          turn: t.turn,
        };
        if (t.status) row.status = t.status.state;
        return row;
      });
    return `${JSON.stringify({ terminals: rows })}\n`;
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
      pid: t.pid,
      name: t.name,
      template: t.template,
      turn: t.turn,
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

/** Start a fake core for a sandbox; `env` is the environment its children inherit. */
export async function startFakeHc(
  sandboxDir: string,
  opts: { env?: NodeJS.ProcessEnv; home?: string } = {},
): Promise<FakeHc> {
  const home = opts.home ?? path.join(sandboxDir, "home");
  const binDir = path.join(sandboxDir, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const socketPath = path.join(sandboxDir, "hc.sock");
  const base = { ...(opts.env ?? process.env) };
  for (const key of Object.keys(base)) if (key.startsWith("HC_")) delete base[key];
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    PATH: [binDir, path.dirname(process.execPath), base.PATH ?? ""].filter(Boolean).join(":"),
  };
  const shim = (file: string, body: string): void => {
    writeFileSync(path.join(binDir, file), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(binDir, file), 0o755);
  };
  const self = fileURLToPath(import.meta.url);
  shim("hc", `FAKE_HC_SOCKET="${socketPath}" exec "${process.execPath}" "${self}" cli "$@"`);
  shim("herdr-swarm", `exec "${process.execPath}" "${path.join(ROOT, "src", "cli.ts")}" "$@"`);

  const core = new Core(home, env, socketPath);
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl);
      buffer = "";
      const req = JSON.parse(line) as { args: string[]; caller?: string; cwd: string };
      void core.dispatch(req.args, req.caller, req.cwd, gone.signal).then((res) => {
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

  return {
    binDir,
    socketPath,
    home,
    state: { terminals: core.terminals, commands: core.commands },
    cli: (args, caller) => core.dispatch(args, caller, process.cwd()),
    run: async (argv, flags = [], caller) => {
      const res = await core.dispatch(
        ["run", "--bg", "--json", ...flags, "--", ...argv],
        caller,
        process.cwd(),
      );
      if (res.code !== 0) throw new Error(res.stderr);
      return JSON.parse(res.stdout) as Record<string, unknown>;
    },
    get: (address) => core.terminals.get(address),
    close: async () => {
      await core.close();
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
  const req = {
    args: process.argv.slice(3),
    caller: process.env.HC_TERMINAL_ID,
    cwd: process.cwd(),
  };
  const socket = net.connect(socketPath);
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk: string) => (buffer += chunk));
  socket.on("error", (err) => {
    process.stderr.write(
      `{"error":{"kind":"fake","message":${JSON.stringify(err.message)},"hint":""}}\n`,
    );
    process.exit(2);
  });
  socket.on("close", () => {
    const res = JSON.parse(buffer.trim() || '{"stdout":"","stderr":"","code":2}') as CliResult;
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
