import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// Herdr provides an asynchronous net module, not Node's net.Socket API.
// Exercise the actual copied Connection class with that small interface.
type Note = { method: string; params: Record<string, unknown> };
type Socket = {
  read(size: number): Promise<Uint8Array | null>;
  write(data: string): Promise<void>;
  close(): void;
};
type Connection = {
  open(port: number): Promise<void>;
  read(): Promise<Note[] | null>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(reason?: string): void;
  done: Promise<void>;
  heard: number;
  closed: boolean;
  parts: Uint8Array[];
  partBytes: number;
};
const modFile = (mod: string, file: string) =>
  readFileSync(path.resolve(import.meta.dirname, "../mods", mod, file), "utf8");

function load(connect: () => Promise<Socket>): Connection {
  const source = modFile("acp", "bridge.js");
  const start = source.indexOf("\nexport class Connection");
  const end = source.indexOf("\n}\n", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const Class = new Function(
    "connect",
    "Buffer",
    source.slice(start + 8, end + 2) + "\nreturn Connection;",
  )(connect, Buffer) as new () => Connection;
  return new Class();
}
function fixture(chunks: (Uint8Array | null)[]) {
  const socket = {
    read: vi.fn(async (_size: number) => chunks.shift() ?? null),
    write: vi.fn(async (_data: string) => {}),
    close: vi.fn(),
  };
  return { connection: load(async () => socket), socket };
}
function rpc(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value) + "\n");
}

describe("mod bridge transport", () => {
  it("assembles a 4 MB JSON response once, keeping the original fragment buffers", async () => {
    const payload = "x".repeat(4_000_000);
    const line = rpc({ jsonrpc: "2.0", id: 1, result: { payload } });
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < line.length; i += 65536) {
      // Distinct buffers simulate native reads.
      chunks.push(Uint8Array.from(line.subarray(i, i + 65536)));
    }
    const original = [...chunks];
    const { connection: c, socket } = fixture(chunks);
    await c.open(1234);
    const result = c.request("hello", { token: "test-token" });
    for (let i = 0; i < original.length - 1; i++) {
      expect(await c.read()).toEqual([]);
      expect(c.parts.length).toBe(i + 1);
      expect(c.parts[i]?.buffer).toBe(original[i]?.buffer);
    }
    expect(await c.read()).toEqual([]);
    expect(await result).toEqual({ payload });
    expect(c.partBytes).toBe(0);
    expect(c.parts).toEqual([]);
    expect(c.heard).toBe(original.length);
    expect(socket.read).toHaveBeenCalledTimes(original.length);
    c.close();
  });

  it("preserves UTF-8 across every possible single-byte boundary and emits notes in order", async () => {
    const result = "é漢😀";
    const line = Buffer.concat([
      rpc({ jsonrpc: "2.0", id: 1, result }),
      Buffer.from(" \r\nnot-json\n"),
      rpc({ jsonrpc: "2.0", method: "update", params: { text: result } }),
      rpc({ jsonrpc: "2.0", method: "next" }),
    ]);
    const { connection: c } = fixture(Array.from(line, (byte) => Uint8Array.of(byte)));
    await c.open(1234);
    const reply = c.request("hello");
    const notes: Note[] = [];
    for (let i = 0; i < line.length; i++) notes.push(...((await c.read()) ?? []));
    expect(await reply).toBe(result);
    expect(notes).toEqual([
      { method: "update", params: { text: result } },
      { method: "next", params: {} },
    ]);
    expect(await c.read()).toBeNull();
    c.close();
  });

  it("handles several lines and a trailing fragment in one read", async () => {
    const note = rpc({ method: "tail", params: { n: 1 } });
    const chunks = [
      Buffer.concat([
        rpc({ id: 1, result: "ok" }),
        rpc({ id: 2, error: { code: -1, message: "no" } }),
        note.subarray(0, 7),
      ]),
      note.subarray(7),
    ];
    const { connection: c } = fixture(chunks);
    await c.open(1234);
    const reply = c.request("hello");
    const bad = expect(c.request("bad")).rejects.toThrow("no");
    expect(await c.read()).toEqual([]);
    expect(await reply).toBe("ok");
    await bad;
    expect(c.partBytes).toBe(7);
    expect(await c.read()).toEqual([{ method: "tail", params: { n: 1 } }]);
    expect(c.partBytes).toBe(0);
    c.close();
  });

  it("drops partial data and rejects pending requests on close", async () => {
    const { connection: c, socket } = fixture([Buffer.from('{"id":1')]);
    await c.open(1234);
    const rejection = expect(c.request("hello")).rejects.toThrow("connection closed");
    await c.read();
    expect(c.partBytes).toBeGreaterThan(0);
    c.close();
    c.close();
    await rejection;
    await c.done;
    expect(c.parts).toEqual([]);
    expect(c.partBytes).toBe(0);
    expect(await c.read()).toBeNull();
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it("does not process a read that completes after close", async () => {
    let finish!: (value: Uint8Array) => void;
    const c = load(async () => ({
      read: () => new Promise<Uint8Array>((resolve) => (finish = resolve)),
      write: async () => {},
      close: () => {},
    }));
    await c.open(1234);
    const read = c.read();
    c.close();
    finish(rpc({ method: "unexpected" }));
    expect(await read).toBeNull();
    expect(c.heard).toBe(0);
  });

  it("closes a socket if connect completes after the connection was closed", async () => {
    let finish!: (socket: Socket) => void;
    const close = vi.fn(() => {
      throw new Error("socket already closed");
    });
    const c = load(() => new Promise<Socket>((resolve) => (finish = resolve)));
    const opening = expect(c.open(1234)).rejects.toThrow("connection closed");
    c.close();
    finish({ read: async () => null, write: async () => {}, close });
    await opening;
    expect(close).toHaveBeenCalledOnce();
  });

  it("delivers notifications coalesced into the same read as the hello reply", async () => {
    const chunk = Buffer.concat([
      rpc({ jsonrpc: "2.0", id: 1, result: { state: { turn: 0 } } }),
      rpc({ jsonrpc: "2.0", method: "status", params: { state: "working" } }),
    ]);
    const { connection: c } = fixture([chunk]);
    await c.open(1234);
    const early: { notes: Note[] | null } = { notes: [] };
    const events: string[] = [];
    const hello = c.request("hello", { token: "t" });
    const pump = (async () => {
      for (;;) {
        const notes = await c.read();
        if (notes === null) return;
        if (early.notes) {
          early.notes.push(...notes);
          continue;
        }
        for (const n of notes) events.push(`live:${n.method}`);
      }
    })();
    // Promise.race (within) resolves one microtask after c.read() returns to pump.
    await Promise.race([hello, new Promise(() => {})]);
    events.push("reset");
    const buffered = early.notes ?? [];
    early.notes = null;
    for (const n of buffered) events.push(`buffered:${n.method}`);
    await pump;
    expect(events).toEqual(["reset", "buffered:status"]);
    c.close();
  });
});

type WatchConn = {
  heard: number;
  closed: boolean;
  request(method: string): Promise<unknown>;
};
type WatchContext = { sleep(ms: number): Promise<void> };
type Watch = {
  gen: number;
  error?: string;
  watch(conn: WatchConn, cx: WatchContext, gen: number): Promise<void>;
};

function watcher(mod: string): Watch {
  const source = modFile(mod, "main.js");
  const constants = source.match(/^const PING_(?:WAIT_)?MS = \d+;$/gm);
  expect(constants?.length).toBe(2);
  const i = source.indexOf("  async watch(conn, cx, gen) {");
  const end = source.indexOf("\n  }", i);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(i);
  const C = new Function(
    constants!.join("\n") + "\nreturn class { gen=0;\n" + source.slice(i, end + 4) + "\n};",
  )() as new () => Watch;
  return new C();
}

describe.each(["acp", "shepherd"])("%s watchdog", (mod) => {
  it("pings idle healthy bridges every 20 seconds, below the native 30-second read timeout", async () => {
    const pane = watcher(mod);
    let elapsed = 0;
    const pings: number[] = [];
    const c: WatchConn = {
      heard: 0,
      closed: false,
      async request(method) {
        expect(method).toBe("ping");
        pings.push(elapsed);
        c.heard++;
      },
    };
    await pane.watch(
      c,
      {
        async sleep(ms) {
          elapsed += ms;
          if (pings.length >= 3) c.closed = true;
        },
      },
      pane.gen,
    );
    expect(pings).toEqual([10000, 30000, 50000]);
    expect(pane.error).toBeUndefined();
  });

  it("ends a silent connection after one response window", async () => {
    const pane = watcher(mod);
    let elapsed = 0;
    const c: WatchConn = { heard: 0, closed: false, request: async () => {} };
    await pane.watch(
      c,
      {
        async sleep(ms) {
          elapsed += ms;
        },
      },
      pane.gen,
    );
    expect(elapsed).toBe(20000);
    expect(pane.error).toContain("no answer");
  });

  it("does not ping after the view switches generation", async () => {
    const pane = watcher(mod);
    const c: WatchConn = { heard: 0, closed: false, request: vi.fn(async () => {}) };
    await pane.watch(
      c,
      {
        async sleep() {
          pane.gen++;
        },
      },
      pane.gen,
    );
    expect(c.request).not.toHaveBeenCalled();
  });
});
