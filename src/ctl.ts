import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { hcGet, type HcTerminal } from "./hc.ts";
import { tokenDir, tokenFile } from "./paths.ts";
import { printJson, toError } from "./util.ts";

export interface CtlArgs {
  target: string;
  method: string;
  params: unknown;
  wait: boolean;
  token?: string;
}

const USAGE = "usage: herdr-swarm ctl <terminal|port> <method> [json-params] [--wait] [--token T]";

/** Parse `ctl` arguments: flags may appear anywhere; the third positional is JSON params. */
export function parseCtlArgs(argv: string[]): CtlArgs {
  const positional: string[] = [];
  let wait = false;
  let token: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--wait") wait = true;
    else if (arg === "--token") {
      token = argv[++i];
      if (token === undefined) throw new Error(`--token needs a value\n${USAGE}`);
    } else if (arg.startsWith("--token=")) token = arg.slice("--token=".length);
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else positional.push(arg);
  }
  const [target, method, raw, ...rest] = positional;
  if (!target || !method) throw new Error(USAGE);
  if (rest.length > 0) throw new Error(`unexpected argument ${rest[0]}\n${USAGE}`);
  let params: unknown = undefined;
  if (raw !== undefined) {
    try {
      params = JSON.parse(raw);
    } catch {
      throw new Error(`params must be JSON: ${raw}`);
    }
  }
  const out: CtlArgs = { target, method, params, wait };
  if (token !== undefined) out.token = token;
  return out;
}

export interface Endpoint {
  port: number;
  tokens: string[];
}

/** Resolve a terminal address or a port to the bridge port and candidate tokens.
 *  `info` is the terminal's `hc get` record when the caller already has it. */
export async function resolveEndpoint(
  target: string,
  token?: string,
  info?: HcTerminal,
): Promise<Endpoint> {
  if (/^\d+$/.test(target)) {
    const port = Number(target);
    const tokens = token
      ? [token]
      : process.env.HERDR_SWARM_TOKEN
        ? [process.env.HERDR_SWARM_TOKEN]
        : allTokens();
    if (tokens.length === 0) throw new Error(`no token for port ${port}: pass --token`);
    return { port, tokens };
  }
  info ??= await hcGet(target);
  const portLabel = info.labels?.["herdr.swarm.port"];
  if (!portLabel)
    throw new Error(`${target} has no herdr.swarm.port label; is a bridge running there?`);
  const port = Number(portLabel);
  if (token) return { port, tokens: [token] };
  const id = info.address.includes("/")
    ? info.address.slice(info.address.lastIndexOf("/") + 1)
    : info.address;
  try {
    return { port, tokens: [readFileSync(tokenFile(id), "utf8").trim()] };
  } catch {
    throw new Error(`no token file for ${target} (${tokenFile(id)})`);
  }
}

function allTokens(): string[] {
  try {
    return readdirSync(tokenDir())
      .filter((f) => f.endsWith(".token"))
      .map((f) => readFileSync(path.join(tokenDir(), f), "utf8").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

interface RpcResponse {
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: unknown;
}

/** How long the other end has to close after `end()`. */
const END_GRACE_MS = 1000;

/** A minimal line-JSON-RPC client over TCP for one request plus optional notification wait. */
export class BridgeClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private waiters = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private listeners = new Set<(method: string, params: unknown) => void>();
  private closed = false;
  private closeError: Error | null = null;

  async connect(port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.setEncoding("utf8");
      socket.once("connect", resolve);
      socket.once("error", (err) => {
        this.closeError = err;
        reject(err);
      });
      socket.on("data", (chunk: string) => this.onData(chunk));
      socket.on("close", () => this.onClose());
      this.socket = socket;
    });
  }

  /**
   * How long a request waits for its answer; null waits for as long as the connection lasts.
   * A bridge whose process is stopped still accepts the connection and then says nothing.
   */
  timeoutMs: number | null = null;

  request(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    if (!this.socket || this.closed) {
      return Promise.reject(this.closeError ?? new Error("connection closed"));
    }
    const id = this.nextId++;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) msg.params = params;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.waiters.delete(id);
              // A bridge that says nothing will not close its end either: the socket goes,
              // or it would keep this process alive after the error.
              this.socket?.destroy();
              reject(new Error(`the bridge did not answer ${method} within ${timeoutMs / 1000} s`));
            }, timeoutMs);
      const settle =
        <T>(fn: (v: T) => void) =>
        (v: T): void => {
          if (timer) clearTimeout(timer);
          fn(v);
        };
      this.waiters.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.socket!.write(JSON.stringify(msg) + "\n");
    });
  }

  onNotification(fn: (method: string, params: unknown) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolve with the params of the first notification `match` accepts. */
  waitFor(match: (method: string, params: unknown) => boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closeError ?? new Error("connection closed"));
      const off = this.onNotification((method, params) => {
        if (match(method, params)) {
          off();
          offClose();
          resolve(params);
        }
      });
      const offClose = this.onNotification((method) => {
        if (method === "__closed__") {
          off();
          reject(this.closeError ?? new Error("connection closed"));
        }
      });
    });
  }

  end(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.end();
    // The other end closes in answer; one that does not must not keep this process alive.
    setTimeout(() => socket.destroy(), END_GRACE_MS).unref();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && this.waiters.has(msg.id)) {
        const waiter = this.waiters.get(msg.id)!;
        this.waiters.delete(msg.id);
        if (msg.error) {
          const err = new Error(`${msg.error.message} (${msg.error.code})`) as Error & {
            code?: number;
            data?: unknown;
          };
          err.code = msg.error.code;
          err.data = msg.error.data;
          waiter.reject(err);
        } else waiter.resolve(msg.result ?? null);
      } else if (typeof msg.method === "string") {
        for (const fn of this.listeners) fn(msg.method, msg.params);
      }
    }
  }

  private onClose(): void {
    this.closed = true;
    const err = this.closeError ?? new Error("connection closed");
    for (const waiter of this.waiters.values()) waiter.reject(err);
    this.waiters.clear();
    for (const fn of this.listeners) fn("__closed__", undefined);
  }
}

export type NotificationListener = (method: string, params: unknown) => void;

/**
 * Connect and authenticate, trying each candidate token in order. `listener`
 * is registered before `hello` goes out: the client dispatches every line of a
 * chunk at once, so a notification that shares a chunk with the hello reply
 * would otherwise be lost. It sees nothing from a connection whose token was
 * refused.
 */
/** A live bridge answers `hello` at once. */
export const HELLO_TIMEOUT_MS = 10_000;

export async function connectBridge(
  endpoint: Endpoint,
  clientName: string,
  listener?: NotificationListener,
  helloTimeoutMs = HELLO_TIMEOUT_MS,
): Promise<{ client: BridgeClient; hello: unknown }> {
  let lastError: Error | null = null;
  for (const token of endpoint.tokens) {
    const client = new BridgeClient();
    const off = listener ? client.onNotification(listener) : null;
    await client.connect(endpoint.port);
    try {
      const hello = await client.request("hello", { token, client: clientName }, helloTimeoutMs);
      return { client, hello };
    } catch (err) {
      lastError = toError(err);
      off?.();
      client.end();
      if ((lastError as { code?: number }).code !== -32001) throw lastError;
    }
  }
  throw lastError ?? new Error("no token accepted");
}

export async function runCtl(args: CtlArgs): Promise<number> {
  const endpoint = await resolveEndpoint(args.target, args.token);
  const { client } = await connectBridge(endpoint, "herdr-swarm ctl");
  try {
    // Every turn's end from before the request on: the reply that names the turn can share a
    // chunk with that turn's end, which is then dispatched before the reply is looked at.
    const ends = new Map<number, unknown>();
    const waiting = args.wait && args.method === "prompt";
    if (waiting) {
      client.onNotification((method, params) => {
        const turn = (params as { turn?: unknown } | null)?.turn;
        if (method === "turn.end" && typeof turn === "number") ends.set(turn, params);
      });
    }
    const result = await client.request(args.method, args.params);
    if (waiting) {
      const turn = (result as { turn?: number }).turn;
      if (typeof turn !== "number") {
        printJson(result);
        return 0;
      }
      const seen = ends.has(turn);
      const end = seen
        ? ends.get(turn)
        : await client.waitFor(
            (method, params) =>
              method === "turn.end" && (params as { turn?: number }).turn === turn,
          );
      printJson(end);
      return 0;
    }
    printJson(result);
    return 0;
  } finally {
    client.end();
  }
}
