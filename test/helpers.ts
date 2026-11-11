import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
export const CLI = path.join(ROOT, "src", "cli.ts");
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

/** Start `herdr-swarm run <agent>` (default `fake`) from source and wait for its port. */
export async function startBridge(
  sb: Sandbox,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
  agent = "fake",
): Promise<RunningBridge> {
  const child = spawn(process.execPath, [CLI, "run", agent, "--cwd", sb.work, ...args], {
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
      const m = /port (\d+)\n/.exec(out);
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
    token = readFileSync(path.join(sb.home, ".herdr", "swarm", `${child.pid}.token`), "utf8");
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
