// The socket to one `herdr-swarm run` bridge (docs/bridge-protocol.md) and
// the transcript model the pane draws from what it says.

import { connect } from "net";
import { Buffer } from "buffer";

// One TCP connection: newline-delimited JSON-RPC. Requests resolve from the
// read loop (`read()`), so the caller must keep reading while it waits.
export class Connection {
  constructor() {
    this.sock = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rest = new Uint8Array(0);
    this.closed = false;
  }

  async open(port) {
    this.sock = await connect("127.0.0.1", port);
  }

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

  // One read: resolves the responses it holds and returns its notifications
  // as [{ method, params }]. Null once the peer closed the socket.
  async read() {
    const bytes = await this.sock.read(65536);
    if (bytes === null) return null;
    let all = bytes;
    if (this.rest.length) {
      all = new Uint8Array(this.rest.length + bytes.length);
      all.set(this.rest);
      all.set(bytes, this.rest.length);
    }
    const notes = [];
    let start = 0;
    for (let i = 0; i < all.length; i++) {
      if (all[i] !== 0x0a) continue;
      const line = Buffer.from(all.subarray(start, i)).toString("utf8").trim();
      start = i + 1;
      if (!line) continue;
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
    this.rest = start < all.length ? all.slice(start) : new Uint8Array(0);
    return notes;
  }

  close(reason = "connection closed") {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    try {
      this.sock?.close();
    } catch {}
  }
}

export function emptyState() {
  return {
    status: { state: "idle" },
    sessionId: null,
    turn: 0,
    running: false,
    queued: 0,
    transcript: [],
    toolCalls: {},
    plan: null,
    modes: { available: [], current: null },
    commands: [],
    pendingPermissions: [],
    lastStopReason: null,
    error: null,
  };
}

// The text a content block shows as.
export function textOf(c) {
  if (!c) return "";
  if (c.type === "text") return c.text ?? "";
  if (c.type === "image") return "[image]";
  if (c.type === "audio") return "[audio]";
  if (c.type === "resource_link") return `[${c.name ?? c.uri}](${c.uri})`;
  if (c.type === "resource") return c.resource?.text ?? `[${c.resource?.uri ?? "resource"}]`;
  return "";
}

// The transcript is bounded like the bridge's: the oldest turns go past this.
const CAP = 2 * 1024 * 1024;

// The bridge's State plus the order things happened in: turns, each a list
// of items (user, agent and thought text, tool cards) as they arrived.
// A snapshot replays `role: "tool"` entries in place; tool calls it never
// mentions go to their `turn` (else the last turn) after that turn's text.
export class Model {
  constructor() {
    this.reset(emptyState());
  }

  reset(state) {
    this.state = { ...emptyState(), ...state, modes: { available: [], current: null, ...(state?.modes ?? {}) } };
    this.turns = [];
    this.byTurn = new Map();
    this.placed = new Set();
    this.bytes = 0;
    this.ended = false;
    this.exit = null;
    for (const e of this.state.transcript ?? []) {
      if (!e) continue;
      // A bridge that records tool calls in the transcript keeps their place among the text.
      if (e.role === "tool" && e.toolCallId) {
        this.placeTool(e.turn ?? 0, e.toolCallId);
        continue;
      }
      const kind = e.role === "user" || e.role === "thought" ? e.role : "agent";
      this.push(e.turn ?? 0, { kind, text: e.text ?? "", fromStart: kind === "user" });
    }
    const last = this.turns.at(-1)?.turn ?? this.state.turn ?? 0;
    for (const tc of Object.values(this.state.toolCalls ?? {})) if (tc?.toolCallId) this.placeTool(tc.turn ?? last, tc.toolCallId);
  }

  turnOf(n) {
    let t = this.byTurn.get(n);
    if (!t) {
      t = { turn: n, items: [], bytes: 0 };
      this.byTurn.set(n, t);
      this.turns.push(t);
      this.turns.sort((a, b) => a.turn - b.turn);
    }
    return t;
  }

  push(n, item) {
    const t = this.turnOf(n);
    item.key = `acp-${n}-${t.items.length}`;
    t.items.push(item);
    this.count(t, item.text);
    return item;
  }

  count(t, text) {
    if (!text) return;
    const n = Buffer.byteLength(text, "utf8");
    t.bytes += n;
    this.bytes += n;
    // Drop whole turns from the front, never the one being written.
    while (this.bytes > CAP && this.turns.length > 1 && this.turns[0] !== t) {
      const old = this.turns.shift();
      this.byTurn.delete(old.turn);
      this.bytes -= old.bytes;
      for (const i of old.items) {
        if (i.kind !== "tool") continue;
        this.placed.delete(i.id);
        delete this.state.toolCalls[i.id];
      }
    }
  }

  append(n, kind, text) {
    const t = this.turnOf(n);
    // The bridge already gave the user's text with turn.start; an agent echoing it is skipped.
    if (kind === "user" && t.items.some((i) => i.kind === "user" && i.fromStart)) return;
    const last = t.items.at(-1);
    if (last && last.kind === kind) {
      last.text += text;
      this.count(t, text);
    } else this.push(n, { kind, text });
  }

  placeTool(n, id) {
    if (this.placed.has(id)) return;
    this.placed.add(id);
    this.push(n, { kind: "tool", id });
  }

  // A notification from the bridge. True when something shown may have changed.
  apply(method, p = {}) {
    const s = this.state;
    switch (method) {
      case "turn.start": {
        s.turn = p.turn ?? s.turn + 1;
        s.running = true;
        s.lastStopReason = null;
        const t = this.turnOf(s.turn);
        if (!t.items.some((i) => i.kind === "user")) this.push(s.turn, { kind: "user", text: p.text ?? "", fromStart: true });
        return true;
      }
      case "turn.end":
        s.running = false;
        s.lastStopReason = p.stopReason ?? null;
        return true;
      case "status":
        s.status = { state: p.state ?? "idle", kind: p.kind, msg: p.msg };
        return true;
      case "queue":
        if (typeof p.queued === "number") s.queued = p.queued;
        return true;
      case "update":
        return this.update(p.update ?? p);
      case "permission.request":
        s.pendingPermissions = [...s.pendingPermissions.filter((r) => r.requestId !== p.requestId), p];
        return true;
      case "permission.answered":
        s.pendingPermissions = s.pendingPermissions.filter((r) => r.requestId !== p.requestId);
        return true;
      case "exit":
        this.ended = true;
        this.exit = p;
        s.running = false;
        s.pendingPermissions = [];
        return true;
      default:
        return false;
    }
  }

  // An ACP session/update.
  update(u) {
    const s = this.state;
    const n = s.turn || 0;
    switch (u?.sessionUpdate) {
      case "user_message_chunk":
        this.append(n, "user", textOf(u.content));
        return true;
      case "agent_message_chunk":
        this.append(n, "agent", textOf(u.content));
        return true;
      case "agent_thought_chunk":
        this.append(n, "thought", textOf(u.content));
        return true;
      case "tool_call": {
        const { sessionUpdate, ...tc } = u;
        if (!tc.toolCallId) return false;
        s.toolCalls[tc.toolCallId] = { ...(s.toolCalls[tc.toolCallId] ?? {}), ...tc };
        this.placeTool(tc.turn ?? n, tc.toolCallId);
        return true;
      }
      case "tool_call_update": {
        const { sessionUpdate, toolCallId, ...rest } = u;
        if (!toolCallId) return false;
        const cur = s.toolCalls[toolCallId] ?? { toolCallId };
        for (const [k, v] of Object.entries(rest)) if (v !== null && v !== undefined) cur[k] = v;
        s.toolCalls[toolCallId] = cur;
        this.placeTool(cur.turn ?? n, toolCallId);
        return true;
      }
      case "plan":
        s.plan = Array.isArray(u.entries) ? u.entries : null;
        return true;
      case "available_commands_update":
        s.commands = Array.isArray(u.availableCommands) ? u.availableCommands : [];
        return true;
      case "current_mode_update":
        if (u.currentModeId) s.modes.current = u.currentModeId;
        return true;
      default:
        return false;
    }
  }
}

// A line diff in unified style (" ", "-", "+" prefixes), for a read-only
// editor. Falls back to all-removed-then-all-added on big inputs.
export function diffLines(oldText, newText) {
  const a = String(oldText ?? "").split("\n");
  const b = String(newText ?? "").split("\n");
  if (a.at(-1) === "") a.pop();
  if (b.at(-1) === "") b.pop();
  const n = a.length;
  const m = b.length;
  if (n * m > 250000) return [...a.map((l) => "-" + l), ...b.map((l) => "+" + l)].join("\n");
  const dp = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(" " + a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push("-" + a[i++]);
    else out.push("+" + b[j++]);
  }
  while (i < n) out.push("-" + a[i++]);
  while (j < m) out.push("+" + b[j++]);
  return out.join("\n");
}
