// Local X11 clipboard reader. No child processes, native addons,
// npm dependencies, polling, or server changes. Import and call only in response
// to an explicit paste. Tests must use an isolated display, never the user :0.
import net from "node:net";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export class ClipboardError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new ClipboardError(code, message); };
const pad = (n) => (n + 3) & ~3;
const u32 = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
  return b;
};
const request = (opcode, detail, body) => {
  const b = Buffer.alloc(4 + pad(body.length));
  b[0] = opcode; b[1] = detail; b.writeUInt16LE(b.length / 4, 2);
  body.copy(b, 4); return b;
};

async function authFor(display, explicit) {
  // "" intentionally disables auth-file lookup (isolated -ac test servers).
  if (explicit === "") return { name: Buffer.alloc(0), data: Buffer.alloc(0) };
  const path = explicit ?? join(homedir(), ".Xauthority");
  let handle;
  let bytes;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > 65536) fail("AUTH_FILE", "Invalid Xauthority file");
    const bounded = Buffer.alloc(info.size + 1);
    let at = 0;
    while (at < bounded.length) {
      const { bytesRead } = await handle.read(bounded, at, bounded.length - at, null);
      if (!bytesRead) break;
      at += bytesRead;
    }
    if (at !== info.size) fail("AUTH_FILE", "Xauthority file changed while reading");
    bytes = bounded.subarray(0, at);
  } catch (e) {
    if (e.code === "ENOENT" && explicit === undefined) {
      return { name: Buffer.alloc(0), data: Buffer.alloc(0) };
    }
    throw new ClipboardError("AUTH_FILE", "Cannot read Xauthority file");
  } finally { await handle?.close(); }
  let at = 0, chosen = null, rank = -1;
  const word = () => {
    if (at + 2 > bytes.length) fail("AUTH_FILE", "Malformed Xauthority file");
    const n = bytes.readUInt16BE(at); at += 2; return n;
  };
  const field = () => {
    const n = word();
    if (at + n > bytes.length) fail("AUTH_FILE", "Malformed Xauthority file");
    const b = bytes.subarray(at, at + n); at += n; return b;
  };
  while (at < bytes.length) {
    const family = word(), address = field().toString(), number = field().toString();
    const name = field(), data = field();
    const priority = family === 256 && address === hostname() ? 2 : family === 65535 ? 1 : -1;
    if (priority >= 0 && priority > rank && number === display && name.toString() === "MIT-MAGIC-COOKIE-1") {
      chosen = { name: Buffer.from(name), data: Buffer.from(data) }; rank = priority;
    }
  }
  bytes.fill(0);
  return chosen ?? { name: Buffer.alloc(0), data: Buffer.alloc(0) };
}

class Bytes {
  chunks = []; length = 0;
  add(b) { if (b.length) { this.chunks.push(b); this.length += b.length; } }
  peek(n) {
    if (this.chunks[0]?.length >= n) return this.chunks[0].subarray(0, n);
    const out = Buffer.allocUnsafe(n); let at = 0;
    for (const b of this.chunks) {
      const len = Math.min(b.length, n - at); b.copy(out, at, 0, len); at += len;
      if (at === n) return out;
    }
    throw new Error("Short wire buffer");
  }
  take(n) {
    const out = this.peek(n); let left = n;
    while (left) {
      const b = this.chunks[0];
      if (b.length <= left) { left -= b.length; this.chunks.shift(); }
      else { this.chunks[0] = b.subarray(left); left = 0; }
    }
    this.length -= n; return out;
  }
}

class Wire {
  socket; queue = new Bytes(); sequence = 0; pending = new Map(); events = [];
  eventWait = null; setupWait = null; failed = null; ready = false;
  constructor(socket, maxBytes) {
    this.socket = socket; this.maxPacket = Math.max(maxBytes + 65536, 1048576);
    socket.on("data", (chunk) => {
      try { this.queue.add(chunk); this.parse(); }
      catch (e) { this.reject(e); }
    });
    socket.on("error", () => this.reject(new ClipboardError("CONNECTION", "Cannot connect to the local X display")));
    socket.on("close", () => this.reject(new ClipboardError("CONNECTION", "X display connection closed")));
  }
  reject(error) {
    if (this.failed) return;
    this.failed = error;
    this.setupWait?.reject(error); this.setupWait = null;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.eventWait?.reject(error); this.eventWait = null;
    this.socket.destroy();
  }
  parse() {
    for (;;) {
      if (!this.ready) {
        if (this.queue.length < 8) return;
        const h = this.queue.peek(8), length = 8 + h.readUInt16LE(6) * 4;
        if (length > 1048576) fail("PROTOCOL", "Oversized X11 setup reply");
        if (this.queue.length < length) return;
        const b = this.queue.take(length);
        if (b[0] !== 1) fail("AUTH", "X display refused the connection");
        this.ready = true; this.setupWait?.resolve(b); this.setupWait = null;
        continue;
      }
      if (this.queue.length < 32) return;
      const h = this.queue.peek(32), type = h[0] & 127;
      const length = type === 1 || type === 35 ? 32 + h.readUInt32LE(4) * 4 : 32;
      if (length > this.maxPacket) fail("TOO_LARGE", "Clipboard reply exceeds the size limit");
      if (this.queue.length < length) return;
      const b = this.queue.take(length), seq = b.readUInt16LE(2);
      if (type === 0) fail("PROTOCOL", "X11 rejected a clipboard request (code " + b[1] + ", opcode " + b[10] + ")");
      if (type === 1) {
        const p = this.pending.get(seq);
        if (!p) fail("PROTOCOL", "Unexpected X11 reply");
        this.pending.delete(seq); p.resolve(b);
      } else if (type === 31 || (type === 28 && b[16] === 0)) {
        if (this.eventWait?.test(b)) {
          const waiter = this.eventWait; this.eventWait = null; waiter.resolve(b);
        } else {
          if (this.events.length >= 128) fail("PROTOCOL", "Too many pending clipboard events");
          this.events.push(b);
        }
      }
    }
  }
  setup(bytes) {
    return new Promise((resolve, reject) => {
      if (this.failed) return reject(this.failed);
      this.setupWait = { resolve, reject }; this.socket.write(bytes);
    });
  }
  send(bytes, reply = false) {
    if (this.failed) return Promise.reject(this.failed);
    const seq = (++this.sequence) & 65535;
    if (!reply) { this.socket.write(bytes); return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      if (this.pending.has(seq)) return reject(new Error("Sequence wrap"));
      this.pending.set(seq, { resolve, reject }); this.socket.write(bytes);
    });
  }
  event(test) {
    if (this.failed) return Promise.reject(this.failed);
    const i = this.events.findIndex(test);
    if (i !== -1) return Promise.resolve(this.events.splice(i, 1)[0]);
    if (this.eventWait) throw new Error("Concurrent event wait");
    return new Promise((resolve, reject) => { this.eventWait = { test, resolve, reject }; });
  }
  forget(test) { this.events = this.events.filter((b) => !test(b)); }
}

function screenRoot(setup, screen) {
  if (setup.length < 40 || screen >= setup[28]) fail("PROTOCOL", "Requested X screen is unavailable");
  let at = 40 + pad(setup.readUInt16LE(24)) + setup[29] * 8;
  for (let i = 0; i <= screen; i++) {
    if (at + 40 > setup.length) fail("PROTOCOL", "Invalid X screen setup");
    const root = setup.readUInt32LE(at), depths = setup[at + 39];
    if (i === screen) return root;
    at += 40;
    for (let d = 0; d < depths; d++) {
      if (at + 8 > setup.length) fail("PROTOCOL", "Invalid X screen depth");
      at += 8 + setup.readUInt16LE(at + 2) * 24;
    }
  }
}

async function property(wire, window, atom, budget) {
  // delete=true acknowledges each INCR chunk, but only after complete retrieval.
  const reply = await wire.send(request(20, 1, u32(window, atom, 0, 0, Math.ceil(budget / 4))), true);
  const format = reply[1], type = reply.readUInt32LE(8), remaining = reply.readUInt32LE(12);
  const count = reply.readUInt32LE(16);
  if (![0, 8, 16, 32].includes(format)) fail("PROTOCOL", "Invalid clipboard property format");
  const size = count * (format / 8);
  if (remaining || size > budget) fail("TOO_LARGE", "Clipboard data exceeds the size limit");
  if (size > reply.length - 32) fail("PROTOCOL", "Truncated clipboard property");
  return { type, format, bytes: Buffer.from(reply.subarray(32, 32 + size)) };
}

/**
 * Read one current CLIPBOARD conversion from a local X server.
 * No monitor is installed and the clipboard is never changed.
 * preferredTypes may include text/uri-list or UTF8_STRING for lab comparisons;
 * production callers should retain the image-only default.
 * Returns {mimeType, bytes, transfer}; throws ClipboardError with a stable code.
 */
export async function readClipboard({
  display = process.env.DISPLAY, xauthority = process.env.XAUTHORITY,
  timeoutMs = 1800, maxBytes = 4 * 1024 * 1024, preferredTypes = IMAGE_TYPES,
} = {}) {
  const match = /^(?:unix)?:([0-9]+)(?:\.([0-9]+))?$/.exec(display ?? "");
  if (!match) fail("DISPLAY", "A local X11/XWayland display is required");
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) fail("OPTIONS", "Invalid clipboard byte limit");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) fail("OPTIONS", "Invalid clipboard timeout");
  if (!Array.isArray(preferredTypes) || !preferredTypes.length || preferredTypes.length > 16 ||
      !preferredTypes.every((x) => typeof x === "string" && x.length > 0 && x.length <= 255 && !/[\x00-\x1f\x7f]/.test(x))) {
    fail("OPTIONS", "Invalid requested clipboard formats");
  }
  const number = String(Number(match[1])), screen = Number(match[2] ?? 0);
  if (Number(number) > 65535 || screen > 255) fail("DISPLAY", "Unsupported local display number");
  const auth = await authFor(number, xauthority);
  const socket = net.createConnection({ path: "/tmp/.X11-unix/X" + number });
  const wire = new Wire(socket, maxBytes);
  const timer = setTimeout(() => wire.reject(new ClipboardError("TIMEOUT", "Clipboard owner did not respond in time")), timeoutMs);
  try {
    const setup = Buffer.alloc(12 + pad(auth.name.length) + pad(auth.data.length));
    setup[0] = 108; setup.writeUInt16LE(11, 2);
    setup.writeUInt16LE(auth.name.length, 6); setup.writeUInt16LE(auth.data.length, 8);
    auth.name.copy(setup, 12); auth.data.copy(setup, 12 + pad(auth.name.length));
    const reply = await wire.setup(setup);
    setup.fill(0); auth.data.fill(0);
    const base = reply.readUInt32LE(12), mask = reply.readUInt32LE(16);
    const window = (base | (mask & -mask)) >>> 0;
    const root = screenRoot(reply, screen);
    const create = Buffer.alloc(32);
    create.writeUInt32LE(window, 0); create.writeUInt32LE(root, 4);
    create.writeInt16LE(-1, 8); create.writeInt16LE(-1, 10);
    create.writeUInt16LE(1, 12); create.writeUInt16LE(1, 14);
    create.writeUInt16LE(2, 18); // InputOnly, CopyFromParent depth and visual.
    create.writeUInt32LE(1 << 11, 24); // CWEventMask
    create.writeUInt32LE(1 << 22, 28); // PropertyChange
    await wire.send(request(1, 0, create));
    const atoms = new Map();
    for (const name of ["CLIPBOARD", "TARGETS", "INCR", "_HERDR_SWARM_CLIPBOARD", ...preferredTypes]) {
      if (atoms.has(name)) continue;
      const bytes = Buffer.from(name), body = Buffer.alloc(4 + pad(bytes.length));
      body.writeUInt16LE(bytes.length, 0); bytes.copy(body, 4);
      const atom = await wire.send(request(16, 0, body), true);
      atoms.set(name, atom.readUInt32LE(8));
    }
    const selection = atoms.get("CLIPBOARD"), prop = atoms.get("_HERDR_SWARM_CLIPBOARD");
    const owner = async () => (await wire.send(request(23, 0, u32(selection)), true)).readUInt32LE(8);
    const initialOwner = await owner();
    if (!initialOwner) fail("EMPTY", "The clipboard is empty");
    const isNewValue = (e) => (e[0] & 127) === 28 && e.readUInt32LE(4) === window && e.readUInt32LE(8) === prop;
    async function convert(target, budget) {
      wire.forget(isNewValue);
      await wire.send(request(24, 0, u32(window, selection, target, prop, 0)));
      const note = await wire.event((e) => (e[0] & 127) === 31 && e.readUInt32LE(8) === window &&
        e.readUInt32LE(12) === selection && e.readUInt32LE(16) === target);
      if (note.readUInt32LE(20) === 0) fail("FORMAT", "Clipboard owner refused the requested format");
      if (note.readUInt32LE(20) !== prop) fail("PROTOCOL", "Unexpected clipboard property");
      wire.forget(isNewValue); // discard header notification before INCR ack
      const first = await property(wire, window, prop, budget);
      if (first.type !== atoms.get("INCR")) return { ...first, transfer: "direct" };
      if (first.format !== 32 || first.bytes.length !== 4) fail("PROTOCOL", "Invalid INCR announcement");
      // ICCCM calls this a lower bound. Never allocate from the advertised size.
      if (first.bytes.readUInt32LE(0) > budget) fail("TOO_LARGE", "Clipboard data exceeds the size limit");
      const chunks = []; let size = 0, chunkType = null, chunkFormat = null;
      for (;;) {
        await wire.event(isNewValue);
        const part = await property(wire, window, prop, budget - size);
        if (part.type === 0) fail("PROTOCOL", "Clipboard INCR property disappeared");
        if (chunkType === null) { chunkType = part.type; chunkFormat = part.format; }
        if (part.type !== chunkType || part.format !== chunkFormat) fail("PROTOCOL", "Clipboard format changed during transfer");
        if (!part.bytes.length) return { type: chunkType, format: chunkFormat, bytes: Buffer.concat(chunks, size), transfer: "incr" };
        size += part.bytes.length; chunks.push(part.bytes);
      }
    }
    const offered = await convert(atoms.get("TARGETS"), 16384);
    if (offered.type !== 4 || offered.format !== 32) fail("PROTOCOL", "Invalid clipboard TARGETS");
    const ids = new Set();
    for (let i = 0; i < offered.bytes.length; i += 4) ids.add(offered.bytes.readUInt32LE(i));
    const mimeType = preferredTypes.find((name) => ids.has(atoms.get(name)));
    if (!mimeType) fail("FORMAT", "The clipboard does not offer a supported image format");
    if (await owner() !== initialOwner) fail("CHANGED", "Clipboard changed; paste again");
    const data = await convert(atoms.get(mimeType), maxBytes);
    if (data.type !== atoms.get(mimeType) || data.format !== 8) fail("PROTOCOL", "Unexpected clipboard image format");
    if (!data.bytes.length) fail("EMPTY", "The clipboard image is empty");
    if (await owner() !== initialOwner) fail("CHANGED", "Clipboard changed; paste again");
    return { mimeType, bytes: data.bytes, transfer: data.transfer };
  } finally {
    clearTimeout(timer);
    auth.data.fill(0);
    // Disconnect destroys our un-mapped requestor window and its properties.
    socket.destroy();
  }
}
