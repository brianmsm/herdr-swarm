import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

import { findCommand } from "./registry.ts";
import { toError } from "./util.ts";

const execFileAsync = promisify(execFile);

/** `hc get --json`: the fields the swarm code reads; hc may add more. */
export interface HcTerminal {
  address: string;
  argv?: string[];
  cwd?: string;
  labels?: Record<string, string>;
  status?: { state?: string; app?: string; kind?: string; msg?: string } | null;
  state?: string;
  parent?: string | null;
  name?: string | null;
  template?: string | null;
  exit_code?: number | null;
  reason?: string | null;
  turn?: number;
  /**
   * A template launch with a task, once hc sent the first message or gave up
   * (up to 60 s after the start): `{sent: false, reason}` means the task was
   * not delivered, and hc does not try again.
   */
  first_message?: { sent?: boolean; reason?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface HcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Run hc without `HC_TERMINAL_ID`: `send` then types the text as it is,
   * not wrapped in `<hc from=...>`, which turns a slash command into chat.
   */
  untagged?: boolean;
}

/** The environment hc runs with: this process's, less `HC_TERMINAL_ID` when untagged. */
function hcEnv(opts: HcOptions): NodeJS.ProcessEnv {
  if (!opts.untagged) return process.env;
  const env = { ...process.env };
  delete env.HC_TERMINAL_ID;
  return env;
}

export function hcPath(): string | null {
  return findCommand("hc");
}

/** A terminal on another machine: `lab/t7`. */
export function isRemote(address: string): boolean {
  return address.includes("/");
}

/** `lab/t7` as its machine and bare address; a local address has machine null. */
export function splitAddress(address: string): { machine: string | null; terminal: string } {
  const slash = address.indexOf("/");
  if (slash < 0) return { machine: null, terminal: address };
  return { machine: address.slice(0, slash), terminal: address.slice(slash + 1) };
}

/** An hc failure with the `kind` of its JSON error when it gave one (`not_found`, `spawn_failed`, ...). */
export class HcError extends Error {
  readonly kind: string | null;
  constructor(message: string, kind: string | null, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "HcError";
    this.kind = kind;
  }
}

/** The `kind` and message of hc's `{"error": {...}}` on stderr, when that is what it wrote. */
function parseHcError(stderr: string): { kind: string; message: string } | null {
  try {
    const parsed = JSON.parse(stderr.trim()) as { error?: { kind?: unknown; message?: unknown } };
    const error = parsed.error;
    if (error && typeof error.kind === "string") {
      return { kind: error.kind, message: typeof error.message === "string" ? error.message : "" };
    }
  } catch {
    /* plain text */
  }
  return null;
}

/** Run `hc` with arguments and return stdout; throws with stderr on failure. */
export async function hc(args: string[], opts: HcOptions = {}): Promise<string> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 64 * 1024 * 1024,
      env: hcEnv(opts),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string; code?: unknown };
    const detail = (e.stderr ?? "").trim() || e.message || String(err);
    const kind = parseHcError(e.stderr ?? "")?.kind ?? null;
    throw new HcError(`hc ${args.slice(0, 2).join(" ")} failed: ${detail}`, kind, err);
  }
}

export interface HcRawResult {
  stdout: string;
  stderr: string;
  /** hc's own exit code: `exec` exits 0 even when the program failed (its code is in the JSON). */
  code: number;
}

/** Run hc and return its streams and exit code; only a failure to run hc itself throws. */
export function hcRaw(args: string[], opts: HcOptions = {}): Promise<HcRawResult> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: opts.timeoutMs ?? 15_000,
        maxBuffer: 64 * 1024 * 1024,
        env: hcEnv(opts),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        if (err && typeof code !== "number") {
          reject(new HcError(`hc ${args.slice(0, 2).join(" ")} failed: ${err.message}`, null, err));
          return;
        }
        resolve({ stdout, stderr, code: typeof code === "number" ? code : 0 });
      },
    );
  });
}

/** hc's cap on `exec --timeout`. */
export const EXEC_MAX_SECONDS = 600;
/** `ExecResult` stdout and stderr are base64 (verified on hc 0.1.18, `--json` too). */
export function decodeExecOutput(value: unknown): string {
  if (typeof value !== "string") return "";
  return Buffer.from(value, "base64").toString("utf8");
}

export interface HcExecResult {
  /** The program's exit code; null when a signal ended it. */
  code: number | null;
  signal: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface HcExecOptions {
  /** Seconds before hc ends the program (default 60, at most 600). */
  timeoutSeconds?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * `hc exec --on <machine> --json --timeout <s> [--env K=V] -- argv`: run a
 * program there without a terminal. A non-zero exit is a result; hc refusing
 * (no such machine, the program not found there: kind `spawn_failed`) throws.
 */
export async function hcExec(
  machine: string,
  argv: string[],
  opts: HcExecOptions = {},
): Promise<HcExecResult> {
  const seconds = Math.min(EXEC_MAX_SECONDS, Math.max(1, Math.ceil(opts.timeoutSeconds ?? 60)));
  const args = ["exec", "--on", machine, "--json", "--timeout", String(seconds)];
  for (const [key, value] of Object.entries(opts.env ?? {})) args.push("--env", `${key}=${value}`);
  args.push("--", ...argv);
  const res = await hcRaw(args, {
    timeoutMs: (seconds + 15) * 1000,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.stdout.trim()) {
    const parsed = parseHcError(res.stderr);
    const detail = res.stderr.trim() || `exit ${res.code}`;
    throw new HcError(`hc exec --on ${machine} failed: ${detail}`, parsed?.kind ?? null);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`hc exec --on ${machine}: not JSON: ${res.stdout.slice(0, 200)}`);
  }
  return {
    code: typeof parsed.code === "number" ? parsed.code : null,
    signal: typeof parsed.signal === "number" ? parsed.signal : null,
    stdout: decodeExecOutput(parsed.stdout),
    stderr: decodeExecOutput(parsed.stderr),
    timedOut: parsed.timed_out === true,
    truncated: parsed.truncated === true,
  };
}

/** One row of `hc machine ls --json` (a `MachineView`); hc may add more fields. */
export interface HcMachine {
  name: string;
  host?: string;
  /** connecting, connected, needs_login or unreachable. */
  state?: string;
  version?: string;
  temporary?: boolean;
  [key: string]: unknown;
}

/** The machines added here, as hc lists them. */
export async function hcMachines(opts: HcOptions = {}): Promise<HcMachine[]> {
  const res = await hcJson<{ machines?: HcMachine[] }>(["machine", "ls", "--json"], opts);
  return res.machines ?? [];
}

/** Run `hc` and parse its JSON stdout. */
export async function hcJson<T>(args: string[], opts: HcOptions = {}): Promise<T> {
  const out = await hc(args, opts);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new Error(`hc ${args.slice(0, 2).join(" ")}: not JSON: ${out.slice(0, 200)}`);
  }
}

/** Set labels on a terminal. Failures are returned, not thrown, so callers can log them. */
export async function hcLabel(
  terminal: string,
  labels: Record<string, string>,
): Promise<Error | null> {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
  if (pairs.length === 0) return null;
  try {
    await hc(["label", terminal, ...pairs]);
    return null;
  } catch (err) {
    return toError(err);
  }
}

/** `hc keys --json`: the terminal's status and turn after the keys went in. */
export interface HcKeysResult {
  status?: string | null;
  turn?: number;
}

/**
 * Press named keys in a terminal (`enter`, `esc`, `down`, `ctrl+c`, `a`, ...).
 * The names go to hc as they are: an unknown one is hc's error.
 */
export async function hcKeys(terminal: string, keys: string[]): Promise<HcKeysResult> {
  // Flags before `--`, as for `send`: a key may be `-`.
  return hcJson<HcKeysResult>(["keys", terminal, "--json", "--", ...keys]);
}

export interface HcSendResult {
  started?: boolean;
  status?: string | null;
  turn?: number;
}

/**
 * `hc send --json -- <text>` untagged: paste the text as it is and press
 * Enter, as a person typing it. Plain prompts go through `prompt`, tagged.
 */
export async function hcSendUntagged(terminal: string, text: string): Promise<HcSendResult> {
  return hcJson<HcSendResult>(["send", terminal, "--json", "--", text], {
    untagged: true,
    timeoutMs: 30_000,
  });
}

export async function hcGet(terminal: string): Promise<HcTerminal> {
  return hcJson<HcTerminal>(["get", terminal, "--json"]);
}

/** One row of `hc templates --json`; a file hc could not parse carries `error`. */
export interface HcTemplate {
  name: string;
  description?: string;
  command?: string;
  error?: string;
}

/** The templates hc knows, usable ones first in hc's order; broken ones keep their `error`. */
export async function hcTemplates(opts: HcOptions = {}): Promise<HcTemplate[]> {
  const res = await hcJson<{ templates?: HcTemplate[] }>(["templates", "--json"], opts);
  return res.templates ?? [];
}

/** The first line of `hc events`, and what it prints again to a reader that fell behind. */
export interface HcEventsSnapshot {
  seq: number;
  /** Full records of the matching terminals, finished ones included. */
  terminals: HcTerminal[];
}

/** One change: `created`, `status`, `turn`, `labels`, `finished`, `removed`; hc may add types. */
export interface HcEvent {
  type: string;
  terminal: string;
  seq: number;
  data: unknown;
}

export interface HcEventsHandlers {
  snapshot(snapshot: HcEventsSnapshot): void;
  event(event: HcEvent): void;
  /** The process ended (the core went away, hc refused the filter): what it left on stderr. */
  exit(detail: string): void;
}

export interface HcEventStream {
  /** End the process; `exit` is not called afterwards. */
  close(): void;
}

/** The `hc events` processes still running: one `exit` listener ends them all. */
const eventStreams = new Set<ChildProcess>();
let reaping = false;

/** One listener for every stream: a listener each would pass node's limit of ten (a warning). */
function reapAtExit(child: ChildProcess): void {
  if (!reaping) {
    reaping = true;
    process.once("exit", () => {
      for (const stream of eventStreams) stream.kill("SIGTERM");
    });
  }
  eventStreams.add(child);
}

/**
 * `hc events --json <filter>`: a long-lived process that prints a snapshot and
 * then one JSON line per change. Lines that are neither are skipped.
 */
export function hcEvents(filter: string[], on: HcEventsHandlers): HcEventStream {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  const child = spawn(bin, ["events", "--json", ...filter], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let closed = false;
  let ended = false;
  let buffer = "";
  let stderr = "";
  // An exit that never reaches `close` (an uncaught error, a `process.exit`
  // elsewhere) must not leave the process behind: it would wait on the core for ever.
  reapAtExit(child);
  const end = (detail: string): void => {
    if (ended) return;
    ended = true;
    eventStreams.delete(child);
    if (!closed) on.exit(detail);
  };
  const line = (text: string): void => {
    if (closed || !text.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (Array.isArray(msg.terminals)) {
      on.snapshot({
        seq: typeof msg.seq === "number" ? msg.seq : 0,
        terminals: msg.terminals as HcTerminal[],
      });
      return;
    }
    const params = msg.params as Partial<HcEvent> | undefined;
    if (msg.method !== "event" || !params || typeof params.type !== "string") return;
    if (typeof params.terminal !== "string") return;
    on.event({
      type: params.type,
      terminal: params.terminal,
      seq: typeof params.seq === "number" ? params.seq : 0,
      data: params.data,
    });
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      line(text);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.on("error", (err) => end(err.message));
  child.on("close", (code, signal) => {
    const parsed = parseHcError(stderr);
    end(parsed?.message || stderr.trim() || (signal ? `signal ${signal}` : `exit ${code ?? 1}`));
  });
  return {
    close: () => {
      closed = true;
      child.kill("SIGTERM");
    },
  };
}
