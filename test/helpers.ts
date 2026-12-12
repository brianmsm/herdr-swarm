import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { oscReport } from "../src/osc.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
/**
 * The program the suites start: the source, or with `HERDR_SWARM_TEST_BUNDLE=1` the built
 * bundle, which starts on a third of the CPU. CI sets it: its runner has two cores and the
 * suites start the program hundreds of times.
 */
export const CLI =
  process.env.HERDR_SWARM_TEST_BUNDLE === "1"
    ? path.join(ROOT, "dist", "herdr-swarm.js")
    : path.join(ROOT, "src", "cli.ts");
export const FAKE_AGENT = path.join(ROOT, "test", "fake-agent.ts");

export interface Sandbox {
  dir: string;
  home: string;
  work: string;
  config: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

/** A temp HOME, work dir and registry file that points `fake` at the fake agent. */
export function makeSandbox(extraEnv: NodeJS.ProcessEnv = {}): Sandbox {
  const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-swarm-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const config = path.join(dir, "agents.json");
  writeFileSync(
    config,
    JSON.stringify({
      agents: { fake: { command: process.execPath, args: [FAKE_AGENT], bypassMode: "yolo" } },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    HERDR_SWARM_CONFIG: config,
    ...extraEnv,
  };
  for (const key of Object.keys(env)) if (key.startsWith("HC_")) delete env[key];
  // The developer's own config must not be read: `paths.ts` prefers these to HOME.
  for (const key of ["XDG_CONFIG_HOME", "HERDR_SWARM_REMOTES", "HERDR_SWARM_ORIGIN"]) {
    if (!(key in extraEnv)) delete env[key];
  }
  return {
    dir,
    home,
    work,
    config,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** A tiny line-JSON-RPC client that records every message it receives. */
export class TestClient {
  readonly received: Message[] = [];
  private socket!: net.Socket;
  private buffer = "";
  private nextId = 1;
  private waiters: ((m: Message) => boolean)[] = [];
  closed = false;

  async connect(port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.socket = net.connect({ port, host: "127.0.0.1" }, resolve);
      this.socket.setEncoding("utf8");
      this.socket.once("error", reject);
      this.socket.on("data", (chunk: string) => {
        this.buffer += chunk;
        let nl: number;
        while ((nl = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as Message;
          this.received.push(msg);
          this.waiters = this.waiters.filter((w) => !w(msg));
        }
      });
      this.socket.on("close", () => {
        this.closed = true;
        this.waiters = this.waiters.filter((w) => !w({ method: "__closed__" }));
      });
    });
  }

  raw(line: string): void {
    this.socket.write(line + "\n");
  }

  /** Send a request and resolve with its response message (result or error). */
  request(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    const p = this.next((m) => m.id === id);
    this.socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  }

  async call(method: string, params?: unknown): Promise<unknown> {
    const res = await this.request(method, params);
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.code });
    return res.result;
  }

  /** Resolve with the first message, already received or future, that `pred` accepts. */
  next(pred: (m: Message) => boolean, timeoutMs = 10_000): Promise<Message> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for message`)), timeoutMs);
      this.waiters.push((m) => {
        if (m.method === "__closed__") {
          clearTimeout(t);
          reject(new Error("socket closed"));
          return true;
        }
        if (!pred(m)) return false;
        clearTimeout(t);
        resolve(m);
        return true;
      });
    });
  }

  /** Wait for a notification that has not been seen before (after `from` index). */
  notification(
    method: string,
    pred: (params: never) => boolean = () => true,
    from = 0,
  ): Promise<Message> {
    const seen = this.received
      .slice(from)
      .find((m) => m.method === method && pred(m.params as never));
    if (seen) return Promise.resolve(seen);
    return this.next((m) => m.method === method && pred(m.params as never));
  }

  notifications(method: string): unknown[] {
    return this.received.filter((m) => m.method === method).map((m) => m.params);
  }

  end(): void {
    this.socket.end();
  }
}

export interface RunningBridge {
  child: ChildProcess;
  port: number;
  token: string;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * Runs its arguments on a pseudo-terminal of 100 columns and copies the terminal's output to
 * stdout and stdin to the terminal: `python3 -c PTY <argv...>`. The program sees a real
 * terminal, as in Herdr; stdout gets its bytes with the terminal's `\r\n` line ends. When its
 * stdin closes it ends the program with SIGTERM, and exits once the program has: a test that
 * is through, or gone, closes it.
 * A signal to the wrapper may not reach it: on macOS `python3` can be a launcher that runs
 * the interpreter as a process of its own.
 */
export const PTY = `
import fcntl, os, pty, select, signal, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    os.execvp(sys.argv[1], sys.argv[1:])
watch = [fd, 0]
while True:
    ready = select.select(watch, [], [])[0]
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if data:
            os.write(fd, data)
        else:
            # Still read the terminal: the program may write as it ends.
            watch.remove(0)
            os.kill(pid, signal.SIGTERM)
os._exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 0xFF)
`;

/**
 * Start `herdr-swarm run <agent>` (default `fake`) from source and wait for its port. With
 * `tty`, on a pseudo-terminal (`PTY`): the bridge styles and wraps the agent's text and shows
 * its prompt mark.
 */
export async function startBridge(
  sb: Sandbox,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
  agent = "fake",
  tty = false,
): Promise<RunningBridge> {
  const argv = [process.execPath, CLI, "run", agent, "--cwd", sb.work, ...args];
  const child = tty
    ? spawn("python3", ["-c", PTY, ...argv], {
        env: { ...sb.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      })
    : spawn(argv[0]!, argv.slice(1), {
        env: { ...sb.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (d: string) => (out += d));
  child.stderr!.on("data", (d: string) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const port = await new Promise<number>((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      // On a terminal the line is styled and ends in `\r\n`.
      // eslint-disable-next-line no-control-regex
      const m = /port (\d+)(?:\u001b\[0m)?\r?\n/.exec(out);
      if (m) return resolve(Number(m[1]));
      if (child.exitCode !== null) return reject(new Error(`bridge exited early: ${err}`));
      if (Date.now() - started > 10_000)
        return reject(new Error(`bridge did not start: ${out} ${err}`));
      setTimeout(tick, 20);
    };
    tick();
  });
  let token = "";
  try {
    // On a pseudo-terminal the bridge is the wrapper's child, with a pid of its own.
    const dir = path.join(sb.home, ".herdr", "swarm");
    const file = tty ? readdirSync(dir).find((f) => f.endsWith(".token")) : `${child.pid}.token`;
    token = readFileSync(path.join(dir, file ?? ""), "utf8");
  } catch {
    /* a bridge whose agent failed at once has already exited and removed it */
  }
  return { child, port, token, stdout: () => out, stderr: () => err, exited };
}

/** Connect and authenticate; waits until the session is ready (status idle). */
export async function connectBridge(
  bridge: RunningBridge,
  client = "test",
): Promise<{
  c: TestClient;
  hello: { bridge: Record<string, unknown>; state: Record<string, unknown> };
}> {
  const c = new TestClient();
  await c.connect(bridge.port);
  const hello = (await c.call("hello", { token: bridge.token, client })) as {
    bridge: Record<string, unknown>;
    state: { sessionId: string | null };
  };
  if (!hello.state.sessionId)
    await c.notification("status", (p: { state: string }) => p.state === "idle");
  return { c, hello: hello as { bridge: Record<string, unknown>; state: Record<string, unknown> } };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * A program that shows a dialog, as a TUI at its start: it reports no status
 * and answers every Enter with `answered <the bytes typed so far, as JSON>`.
 * Run it with `[process.execPath, "-e", DIALOG]`.
 */
export const DIALOG = `
process.stdout.write("Do you trust the files in this folder?\\n> 1. Yes\\n  2. No\\n");
let typed = "";
process.stdin.on("data", (d) => {
  typed += d.toString("utf8");
  if (!typed.includes("\\r")) return;
  process.stdout.write("answered " + JSON.stringify(typed) + "\\n");
  typed = "";
});
`;

/**
 * A program that draws Claude Code's input box (`❯ <text>` between two
 * rules) and reports `done` as the app claude-code. Its argument, JSON
 * `{box, ghost}`, is what the box holds at the start and whether that is a
 * suggestion (typing replaces it) or a draft (typing appends). Backspace
 * deletes; Enter prints `submitted <box as JSON>`, empties the box, and runs
 * a turn (working, then done) unless the box held `/clear`, which reports
 * idle and starts none. With `name`, the top rule carries it, as Claude Code
 * draws a session started with `--name`. Run it with `inputBoxArgv`.
 */
export const INPUT_BOX = `
const spec = JSON.parse(process.argv[1]);
let box = spec.box;
let ghost = spec.ghost;
const rule = "\u2500".repeat(40);
const report = (state) => process.stdout.write("\\x1b]7501;state=" + state + ":app=claude-code\\x1b\\\\");
const top = spec.name ? rule + " " + spec.name + " \u2500" : rule;
const draw = () => process.stdout.write("\\n" + top + "\\n\u276f " + box + "\\n" + rule + "\\n  footer\\n");
report("done");
draw();
process.stdin.on("data", (d) => {
  for (const ch of d.toString("utf8")) {
    if (ch === "\\r") {
      process.stdout.write("submitted " + JSON.stringify(box) + "\\n");
      const clear = box === "/clear";
      box = "";
      ghost = false;
      if (clear) report("idle");
      else {
        report("working");
        setTimeout(() => { report("done"); draw(); }, 100);
      }
    } else if (ch === "\\x7f" || ch === "\\b") {
      box = ghost ? "" : box.slice(0, -1);
      ghost = false;
    } else if (ghost) {
      box = ch;
      ghost = false;
    } else box += ch;
  }
  draw();
});
`;

/**
 * The argv of an `INPUT_BOX` program whose box starts with `box`, a
 * suggestion when `ghost`, its top rule carrying `name` when given.
 */
export function inputBoxArgv(box = "", ghost = false, name?: string): string[] {
  return [process.execPath, "-e", INPUT_BOX, JSON.stringify({ box, ghost, name })];
}

/** One question of a `MENU` dialog. */
export interface MenuQuestion {
  header: string;
  question: string;
  options: string[];
  multi?: boolean;
}

/**
 * A program that draws a Claude Code AskUserQuestion dialog (tab bar or
 * header, question, numbered options with "Type something." and, under a
 * rule, "Chat about this", the "Esc to cancel" footer, a footerless Submit
 * tab) and redraws it on up, down, space, enter, right and tab. Enter picks
 * a single-select option, space ticks a multi-select box, right or tab moves
 * to the next tab, Enter on "Submit answers" closes it. Every frame is 60
 * lines, so `hc read --lines 0` (the fake's last 50 lines) shows one frame.
 * It reports blocked (question) at the start and working once closed, and
 * then prints `picked {"chosen", "ticked", "esc"}`. Run it with `menuArgv`.
 */
export const MENU = `
const spec = JSON.parse(process.argv[1]);
const qs = spec.questions;
const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const RULE = "─".repeat(40);
const multiQ = qs.length > 1 || qs.some((q) => q.multi);
let tab = 0, cursor = 0, closed = false, esc = 0;
const ticked = qs.map(() => []);
const chosen = qs.map(() => null);
function opts() {
  return tab === qs.length ? ["Submit answers", "Cancel"] : qs[tab].options.concat(["Type something.", "Chat about this"]);
}
function draw() {
  const out = [];
  if (closed) {
    out.push("⏺ picked " + JSON.stringify({ chosen: chosen, ticked: ticked, esc: esc }), RULE, "❯ ", RULE);
  } else {
    out.push(RULE);
    out.push(multiQ ? "←  " + qs.map((q) => "☐ " + q.header).join("  ") + "  ✔ Submit  →" : " ☐ " + qs[0].header);
    const q = tab < qs.length ? qs[tab] : null;
    out.push(q ? q.question : "Review your answers");
    opts().forEach((text, i) => {
      if (q && i === q.options.length + 1) out.push(RULE);
      const box = q && q.multi && i < q.options.length ? (ticked[tab].includes(i) ? "[✔] " : "[ ] ") : "";
      out.push((i === cursor ? "❯" : " ") + " " + (i + 1) + ". " + box + text);
    });
    if (q) out.push("Enter to select · Tab/Arrow keys to navigate · Esc to cancel");
  }
  while (out.length < 60) out.unshift("");
  process.stdout.write(out.join(NL) + NL);
}
function key(k) {
  if (closed) return;
  const o = opts();
  const q = tab < qs.length ? qs[tab] : null;
  if (k === "down") cursor = Math.min(cursor + 1, o.length - 1);
  else if (k === "up") cursor = Math.max(cursor - 1, 0);
  else if (k === "right" || k === "tab") { tab = Math.min(tab + 1, qs.length); cursor = 0; }
  else if (k === "space") {
    if (q && q.multi && cursor < q.options.length) {
      const at = ticked[tab].indexOf(cursor);
      if (at < 0) ticked[tab].push(cursor); else ticked[tab].splice(at, 1);
    }
  } else if (k === "enter") {
    if (!q) { if (o[cursor] === "Submit answers") closed = true; }
    else if (!q.multi) {
      chosen[tab] = q.options[cursor];
      if (qs.length === 1) closed = true; else { tab += 1; cursor = 0; }
    }
  } else if (k === "esc") esc += 1;
  if (closed) process.stdout.write(spec.working);
}
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  while (buf.length) {
    const arrow = { A: "up", B: "down", C: "right", D: "left" }[buf.startsWith(ESC + "[") ? buf[2] : ""];
    if (arrow) { key(arrow); buf = buf.slice(3); continue; }
    const c = buf[0];
    buf = buf.slice(1);
    key(c === ESC ? "esc" : c === " " ? "space" : c === String.fromCharCode(13) ? "enter" : c === String.fromCharCode(9) ? "tab" : "other");
  }
  draw();
});
process.stdout.write(spec.blocked);
draw();
`;

/** The argv of a `MENU` program asking `questions`. */
export function menuArgv(questions: MenuQuestion[]): string[] {
  const spec = {
    questions,
    blocked: oscReport(
      { state: "blocked", kind: "question", msg: questions[0]?.question ?? "" },
      "claude-code",
    ),
    working: oscReport({ state: "working" }, "claude-code"),
  };
  return [process.execPath, "-e", MENU, JSON.stringify(spec)];
}
