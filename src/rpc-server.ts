import net from "node:net";
import { timingSafeEqual } from "node:crypto";
import { errorMessage } from "./util.ts";

/** JSON-RPC error codes used by the bridge protocol. */
export const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unauthorized: -32001,
  unknownRequest: -32002,
  noSession: -32003,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface RpcClient {
  readonly id: number;
  name: string;
  authed: boolean;
}

export type RpcHandler = (method: string, params: unknown, client: RpcClient) => Promise<unknown>;

export interface RpcServerOptions {
  token: string;
  /** Called with the `hello` params once the token matched; its result answers `hello`. */
  onHello: (params: unknown, client: RpcClient) => unknown;
  handle: RpcHandler;
}

interface Conn {
  socket: net.Socket;
  client: RpcClient;
  buffer: string;
  /** Where the next newline search starts, so partial lines are not rescanned. */
  scan: number;
}

/** Buffer caps: small until `hello` succeeds, generous after. */
const PRE_AUTH_BUFFER_CAP = 64 * 1024;
const BUFFER_CAP = 16 * 1024 * 1024;
/** A connection that has not said `hello` within this time is dropped. */
const HELLO_TIMEOUT_MS = 5000;
/** A client that stops reading is dropped rather than buffered without bound. */
const MAX_WRITE_BACKLOG = 8 << 20;

/**
 * The bridge's newline JSON-RPC server on 127.0.0.1. The first message on a
 * connection must be `hello` with the token; notifications fan out to every
 * authenticated client.
 */
export class RpcServer {
  private server: net.Server | null = null;
  private conns = new Set<Conn>();
  private nextId = 1;

  private readonly opts: RpcServerOptions;

  constructor(opts: RpcServerOptions) {
    this.opts = opts;
  }

  get clientCount(): number {
    return [...this.conns].filter((c) => c.client.authed).length;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket));
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("could not read listening port"));
          return;
        }
        this.server = server;
        resolve(addr.port);
      });
    });
  }

  /** Send a notification to every authenticated client. */
  broadcast(method: string, params: unknown): void {
    const line = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    for (const conn of this.conns) {
      if (!conn.client.authed || !conn.socket.writable) continue;
      if (conn.socket.writableLength > MAX_WRITE_BACKLOG) {
        conn.socket.destroy();
        continue;
      }
      conn.socket.write(line);
    }
  }

  /** Flush pending writes to every client and close the server. */
  async close(): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const conn of this.conns) {
      waits.push(
        new Promise<void>((resolve) => {
          if (conn.socket.destroyed) return resolve();
          conn.socket.end(() => resolve());
          setTimeout(resolve, 500).unref();
        }),
      );
    }
    await Promise.all(waits);
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      for (const conn of this.conns) conn.socket.destroy();
    });
  }

  private accept(socket: net.Socket): void {
    const conn: Conn = {
      socket,
      client: { id: this.nextId++, name: "", authed: false },
      buffer: "",
      scan: 0,
    };
    this.conns.add(conn);
    socket.setEncoding("utf8");
    socket.setTimeout(HELLO_TIMEOUT_MS, () => {
      if (!conn.client.authed) socket.destroy();
    });
    socket.on("data", (chunk: string) => {
      conn.buffer += chunk;
      let nl: number;
      while ((nl = conn.buffer.indexOf("\n", conn.scan)) >= 0) {
        const line = conn.buffer.slice(0, nl).trim();
        conn.buffer = conn.buffer.slice(nl + 1);
        conn.scan = 0;
        if (line) void this.onLine(conn, line);
      }
      conn.scan = conn.buffer.length;
      const cap = conn.client.authed ? BUFFER_CAP : PRE_AUTH_BUFFER_CAP;
      if (conn.buffer.length > cap) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.conns.delete(conn));
  }

  private send(conn: Conn, message: unknown): Promise<void> {
    return new Promise((resolve) => {
      if (!conn.socket.writable) return resolve();
      conn.socket.write(JSON.stringify(message) + "\n", () => resolve());
    });
  }

  private respond(conn: Conn, id: unknown, result: unknown): Promise<void> {
    return this.send(conn, { jsonrpc: "2.0", id, result: result === undefined ? null : result });
  }

  private fail(
    conn: Conn,
    id: unknown,
    code: number,
    message: string,
    data?: unknown,
  ): Promise<void> {
    const error: { code: number; message: string; data?: unknown } = { code, message };
    if (data !== undefined) error.data = data;
    return this.send(conn, { jsonrpc: "2.0", id, error });
  }

  private async onLine(conn: Conn, line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      await this.fail(conn, null, ERR.parse, "parse error");
      if (!conn.client.authed) conn.socket.destroy();
      return;
    }
    if (!isRequest(msg)) {
      if (!conn.client.authed) {
        conn.socket.destroy();
        return;
      }
      const id = msg && typeof msg === "object" && "id" in msg ? (msg as { id: unknown }).id : null;
      await this.fail(conn, id ?? null, ERR.invalidRequest, "invalid request");
      return;
    }
    const { id, method, params } = msg;

    if (!conn.client.authed) {
      if (method !== "hello") {
        conn.socket.destroy();
        return;
      }
      const p = (params ?? {}) as { token?: unknown; client?: unknown };
      if (typeof p.token !== "string" || !tokenMatches(p.token, this.opts.token)) {
        await this.fail(conn, id, ERR.unauthorized, "unauthorized");
        conn.socket.destroy();
        return;
      }
      conn.client.authed = true;
      conn.socket.setTimeout(0);
      conn.client.name = typeof p.client === "string" ? p.client : "";
      try {
        await this.respond(conn, id, this.opts.onHello(params, conn.client));
      } catch (err) {
        await this.failWith(conn, id, err);
      }
      return;
    }

    try {
      const result = await this.opts.handle(method, params, conn.client);
      await this.respond(conn, id, result);
    } catch (err) {
      await this.failWith(conn, id, err);
    }
  }

  private failWith(conn: Conn, id: unknown, err: unknown): Promise<void> {
    if (err instanceof RpcError) return this.fail(conn, id, err.code, err.message, err.data);
    const message = errorMessage(err);
    return this.fail(conn, id, ERR.internal, message);
  }
}

interface Request {
  id: string | number;
  method: string;
  params?: unknown;
}

function isRequest(msg: unknown): msg is Request {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const m = msg as Record<string, unknown>;
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return false;
  return typeof m.id === "string" || typeof m.id === "number";
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
