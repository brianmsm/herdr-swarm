// The socket to one `herdr-swarm run` bridge (docs/bridge-protocol.md): the
// Connection from mods/acp/bridge.js and a one-shot `call` for the board,
// which only ever sends one request and reads its answer. It deliberately
// ignores streaming notifications, including session.loaded: the one-shot
// board reads the current state from the request result, not a replay.

import { connect } from "net";
import { Buffer } from "buffer";

/** A notification as `Connection.read` hands it on; `method` says which shape `params` has. */
/** @typedef {{ method: string, params: Record<string, unknown> }} Note */
/** A request waiting for its response. */
/** @typedef {{ resolve: (result: unknown) => void, reject: (error: Error) => void }} Pending */

// One TCP connection: newline-delimited JSON-RPC. Requests resolve from the
// read loop (`read()`), so the caller must keep reading while it waits.
export class Connection {
  constructor() {
    /** @type {import("net").Socket | null} */
    this.sock = null;
    this.nextId = 1;
    /** @type {Map<number, Pending>} */
    this.pending = new Map();
    /** @type {Uint8Array[]} */
    this.parts = []; // the unfinished line, retained as chunks until its newline
    this.partBytes = 0;
    this.closed = false;
    // Reads that brought bytes: a count that stands still says nothing is arriving.
    this.heard = 0;
    /** @type {() => void} */
    this.finish = () => {};
    /** Settles when the connection is closed, whichever side did it. */
    this.done = /** @type {Promise<void>} */ (new Promise((resolve) => (this.finish = resolve)));
  }

  /** @param {number} port */
  async open(port) {
    const sock = await connect("127.0.0.1", port);
    if (this.closed) {
      try {
        sock.close();
      } catch {}
      throw new Error("connection closed");
    }
    this.sock = sock;
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<unknown>} the result; a JSON-RPC error rejects with its message
   */
  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.closed || !this.sock) return reject(new Error("not connected"));
      this.pending.set(id, { resolve, reject });
      this.sock.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n").catch((e) => {
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  /**
   * One read: resolves the responses it holds and returns its notifications.
   * @returns {Promise<Note[] | null>} null once the peer closed the socket
   */
  async read() {
    if (this.closed || !this.sock) return null;
    const bytes = await this.sock.read(65536);
    if (this.closed || bytes === null) return null;
    this.heard++;
    /** @type {Note[]} */
    const notes = [];
    let start = 0;
    // Scan only this read's bytes. Assemble a fragmented line just once,
    // when its terminating newline arrives; decode after assembly so a
    // multibyte UTF-8 character may safely straddle socket reads.
    for (;;) {
      const end = bytes.indexOf(0x0a, start);
      if (end < 0) break;
      const segment = bytes.subarray(start, end);
      let lineBytes = segment;
      if (this.partBytes) {
        lineBytes = new Uint8Array(this.partBytes + segment.length);
        let at = 0;
        for (const part of this.parts) {
          lineBytes.set(part, at);
          at += part.length;
        }
        lineBytes.set(segment, at);
      }
      this.parts = [];
      this.partBytes = 0;
      start = end + 1;
      const line = Buffer.from(lineBytes).toString("utf8").trim();
      if (!line) continue;
      /** @type {any} */ // JSON.parse: the line's shape is checked field by field below.
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? `error ${msg.error.code}`));
        else p.resolve(msg.result);
      } else if (msg && typeof msg.method === "string") {
        notes.push({ method: msg.method, params: msg.params ?? {} });
      }
    }
    if (start < bytes.length) {
      const segment = bytes.subarray(start);
      this.parts.push(segment);
      this.partBytes += segment.length;
    }
    return notes;
  }

  close(reason = "connection closed") {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    this.parts = [];
    this.partBytes = 0;
    try {
      this.sock?.close();
    } catch {}
    this.sock = null;
    this.finish();
  }
}

/**
 * Connects, says hello with the token, sends one request and hangs up.
 * @param {number} port
 * @param {string} token
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @returns {Promise<unknown>} the request's result; a JSON-RPC error rejects with its message
 */
export async function call(port, token, method, params = {}) {
  const conn = new Connection();
  await conn.open(port);
  // Answers come through the read loop; it ends when either side hangs up.
  void (async () => {
    try {
      while ((await conn.read()) !== null) {}
    } catch {}
    conn.close("the bridge closed the connection");
  })();
  try {
    await conn.request("hello", { token, client: "herdr-swarm-board" });
    return await conn.request(method, params);
  } finally {
    conn.close();
  }
}
