// The socket to one `herdr-swarm run` bridge (docs/bridge-protocol.md) and
// the transcript model the pane draws from what it says.

import { connect } from "net";
import { Buffer } from "buffer";

// ---- the protocol's shapes (docs/bridge-protocol.md, src/state.ts) ------------
// The ACP ones are the fields the pane reads, after @agentclientprotocol/sdk v1.

/** @typedef {"read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other"} ToolKind */
/** @typedef {"pending" | "in_progress" | "completed" | "failed"} ToolCallStatus */
/** @typedef {"end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error"} StopReason */
/**
 * ACP's `ContentBlock`; an embedded resource's `resource` is its text or blob form.
 * @typedef {{ type: "text", text: string }
 *   | { type: "image", data: string, mimeType: string, uri?: string | null }
 *   | { type: "audio", data: string, mimeType: string }
 *   | { type: "resource_link", uri: string, name: string, title?: string | null, mimeType?: string | null }
 *   | { type: "resource", resource: { uri: string, text?: string, blob?: string, mimeType?: string | null } }} ContentBlock
 */
/** @typedef {{ type: "content", content: ContentBlock }} ContentItem */
/** @typedef {{ type: "diff", path: string, oldText?: string | null, newText: string }} DiffItem */
/** @typedef {{ type: "terminal", terminalId: string }} TerminalItem */
/** ACP's `ToolCallContent`. */
/** @typedef {ContentItem | DiffItem | TerminalItem} ToolCallContent */
/**
 * ACP's `ToolCall` plus `turn` (the bridge's: the turn it was first seen in).
 * `title` is optional here: a call known only from updates has none.
 * @typedef {object} ToolCall
 * @property {string} toolCallId
 * @property {string | null} [title]
 * @property {string | null} [name]
 * @property {ToolKind | null} [kind]
 * @property {ToolCallStatus | null} [status]
 * @property {ToolCallContent[] | null} [content]
 * @property {{ path: string, line?: number | null }[] | null} [locations]
 * @property {unknown} [rawInput]
 * @property {unknown} [rawOutput]
 * @property {number} [turn]
 */
/** ACP's `ToolCallUpdate`: any of the fields, for a call named by its id. */
/** @typedef {Partial<ToolCall> & { toolCallId: string }} ToolCallUpdate */
/** @typedef {{ content: string, priority: "high" | "medium" | "low", status: "pending" | "in_progress" | "completed" }} PlanEntry */
/** ACP's `SessionMode`. */
/** @typedef {{ id: string, name: string, description?: string | null }} Mode */
/** @typedef {{ name: string, description: string, input?: { hint: string } | null }} AvailableCommand */
/** @typedef {{ optionId: string, name: string, kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" }} PermissionOption */
/** One value of a `select` config option; `group` is the name of the group the agent listed it under. */
/** @typedef {{ value: string, name: string, description?: string, group?: string }} ConfigValue */
/**
 * One of the agent's session config options (`State.config`): its model, its
 * effort (category `thought_level`), its mode. The id differs per agent; the
 * category does not. A `boolean` option has no `options`.
 * @typedef {{ id: string, name: string, category: string | null, type: "select" | "boolean", current: string | boolean, options: ConfigValue[] }} ConfigOption
 */
/**
 * ACP's `session/update` params, the variants the pane reads apart; the rest
 * (`usage_update`, ...) fall through `Model.update`, and so does
 * `config_option_update`: the bridge follows it with a `config` notification.
 * @typedef {{ sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk", content: ContentBlock }
 *   | ({ sessionUpdate: "tool_call" } & ToolCall)
 *   | ({ sessionUpdate: "tool_call_update" } & ToolCallUpdate)
 *   | { sessionUpdate: "plan", entries: PlanEntry[] }
 *   | { sessionUpdate: "available_commands_update", availableCommands: AvailableCommand[] }
 *   | { sessionUpdate: "current_mode_update", currentModeId: string }
 *   | { sessionUpdate: "config_option_update" | "session_info_update" | "usage_update" | "notice" | "compaction_update" | "compaction_summary_chunk" }} SessionUpdate
 */

/** The OSC 7501 report the bridge mirrors (`status` notifications, `State.status`). */
/** @typedef {{ state: "idle" | "working" | "blocked" | "done" | "error", kind?: string, msg?: string }} Status */
/** @typedef {"user" | "agent" | "thought" | "tool"} Role */
/** One transcript entry; a `tool` one (text = title) marks where a tool call first appeared. */
/** Where a turn's prompt came from; `event` is a shepherd's batch of events. */
/** @typedef {"stdin" | "socket" | "task" | "event"} TurnSource */
/** `source`: on the user entry the bridge wrote for a prompt. */
/** @typedef {{ turn: number, role: Role, text: string, toolCallId?: string, source?: TurnSource }} Entry */
/** A `permission.request` notification, kept in `State.pendingPermissions` until answered. */
/** @typedef {{ requestId: string, toolCall: ToolCallUpdate, options: PermissionOption[] }} PermissionRequest */
/**
 * The bridge's merged snapshot, so a late client sees everything.
 * @typedef {object} State
 * @property {{ image: boolean, maxFiles: number, maxImageBytes: number, maxTotalImageBytes: number }} [fileAttachments]
 * @property {Record<string,import("./attachments.js").Attachment[]>} [replayAttachments]
 * @property {string} [replayPreviewHome]
 * @property {Status} status
 * @property {string | null} sessionId
 * @property {number} turn the last turn number started
 * @property {boolean} running a turn is in progress
 * @property {number} queued turns waiting
 * @property {Entry[]} transcript
 * @property {Record<string, ToolCall>} toolCalls the latest merged fields per call
 * @property {PlanEntry[] | null} plan
 * @property {{ available: Mode[], current: string | null }} modes
 * @property {ConfigOption[]} config the agent's config options; empty when it offers none
 * @property {AvailableCommand[]} commands
 * @property {PermissionRequest[]} pendingPermissions
 * @property {string | null} lastStopReason
 * @property {string | null} error
 * @property {object | null} [shepherd] null or missing when the bridge is not a shepherd
 */
/** What `hello` says about the bridge. */
/** @typedef {{ version: string, protocol: "1", terminal: string | null, agent: string, cwd: string, permissions: "bypass" | "parent", pid: number, port: number, shepherd?: boolean, gsd?: boolean, golden?: boolean, triage?: string | null }} Bridge */
/** The result of `hello`. */
/** @typedef {{ bridge: Bridge, state: State }} Hello */
/** Completed history replay replaces the snapshot, not a live turn. */
/** @typedef {{ state: State }} SessionLoaded */

// Notification params, by method (`status` carries a `Status`).
/** @typedef {{ turn: number, text: string, source?: TurnSource }} TurnStart */
/** @typedef {{ turn: number, stopReason: StopReason }} TurnEnd */
/** @typedef {{ queued: number }} Queue */
/** @typedef {{ sessionId?: string, update: SessionUpdate }} Update */
/** @typedef {{ requestId: string, optionId?: string, cancelled?: boolean }} PermissionAnswered */
/** @typedef {{ code: number, reason: string }} Exit */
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
      sock.close();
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

/** @returns {State} */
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
    config: [],
    commands: [],
    pendingPermissions: [],
    lastStopReason: null,
    error: null,
  };
}

/** The config categories the pane names by a word of its own. */
/** @type {Record<string, string>} */
const CONFIG_ALIASES = { model: "model", effort: "thought_level" };

/**
 * The option `key` names: `model` and `effort` by category (the option id
 * differs per agent), else by id.
 * @param {ConfigOption[] | null | undefined} config
 * @param {string} key
 * @returns {ConfigOption | undefined}
 */
export function configOption(config, key) {
  const list = Array.isArray(config) ? config : [];
  const category = CONFIG_ALIASES[key];
  return (category ? list.find((o) => o?.category === category) : undefined) ?? list.find((o) => o?.id === key);
}

/**
 * The text a content block shows as.
 * @param {ContentBlock | null | undefined} c
 * @returns {string}
 */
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

/**
 * A run of text in a turn; `fromStart` when `turn.start` gave it (the prompt).
 * `source`: on a user item, where the prompt came from; `event` is a shepherd's
 * batch of events, which the pane draws as a card, not as something the person said.
 */
/** @typedef {{ kind: "user" | "agent" | "thought", text: string, fromStart?: boolean, source?: TurnSource, key?: string }} TextItem */
/** A tool card in its place among the text; the call itself is `State.toolCalls[id]`. */
/** @typedef {{ kind: "tool", id: string, key?: string, text?: undefined }} ToolItem */
/** @typedef {TextItem | ToolItem} Item */
/** @typedef {{ turn: number, items: Item[], bytes: number }} Turn */

/**
 * The bridge's State plus the order things happened in: turns, each a list
 * of items (user, agent and thought text, tool cards) as they arrived.
 * A snapshot replays `role: "tool"` entries in place; tool calls it never
 * mentions go to their `turn` (else the last turn) after that turn's text.
 */
export class Model {
  constructor() {
    this.reset(emptyState());
  }

  /** @param {Partial<State>} [state] the snapshot `hello` or `state` gave */
  reset(state) {
    /** @type {State} */
    // An older bridge has no `config`.
    this.state = { ...emptyState(), ...state, modes: { available: [], current: null, ...(state?.modes ?? {}) }, config: Array.isArray(state?.config) ? state.config : [] };
    /** @type {Turn[]} */
    this.turns = [];
    /** @type {Map<number, Turn>} */
    this.byTurn = new Map();
    /** @type {Set<string>} */
    this.placed = new Set();
    this.bytes = 0;
    this.ended = false;
    /** @type {Exit | null} */
    this.exit = null;
    for (const e of this.state.transcript ?? []) {
      if (!e) continue;
      // A bridge that records tool calls in the transcript keeps their place among the text.
      if (e.role === "tool" && e.toolCallId) {
        this.placeTool(e.turn ?? 0, e.toolCallId);
        continue;
      }
      const kind = e.role === "user" || e.role === "thought" ? e.role : "agent";
      this.push(e.turn ?? 0, kind === "user" ? { kind, text: e.text ?? "", fromStart: true, source: e.source } : { kind, text: e.text ?? "" });
    }
    const last = this.turns.at(-1)?.turn ?? this.state.turn ?? 0;
    for (const tc of Object.values(this.state.toolCalls ?? {})) if (tc?.toolCallId) this.placeTool(tc.turn ?? last, tc.toolCallId);
  }

  /**
   * @param {number} n
   * @returns {Turn}
   */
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

  /**
   * @param {number} n
   * @param {Item} item
   * @returns {Item}
   */
  push(n, item) {
    const t = this.turnOf(n);
    item.key = `acp-${n}-${t.items.length}`;
    t.items.push(item);
    this.count(t, item.text);
    return item;
  }

  /**
   * @param {Turn} t
   * @param {string | undefined} text
   */
  count(t, text) {
    if (!text) return;
    const n = Buffer.from(text, "utf8").length;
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

  /**
   * @param {number} n
   * @param {TextItem["kind"]} kind
   * @param {string} text
   */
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

  /**
   * @param {number} n
   * @param {string} id
   */
  placeTool(n, id) {
    if (this.placed.has(id)) return;
    this.placed.add(id);
    this.push(n, { kind: "tool", id });
  }

  /**
   * A notification from the bridge. True when something shown may have changed.
   * @param {string} method
   * @param {Record<string, unknown>} [p] its params: `TurnStart`, `TurnEnd`, `Status`, `Queue`,
   *   `Update`, `PermissionRequest`, `PermissionAnswered`, `{ config }` or `Exit`, by `method`
   * @returns {boolean}
   */
  apply(method, p = {}) {
    const s = this.state;
    switch (method) {
      case "session.loaded":
        this.reset(/** @type {SessionLoaded["state"]} */ (p.state ?? {}));
        return true;
      case "turn.start": {
        const n = /** @type {TurnStart} */ (p);
        s.turn = n.turn ?? s.turn + 1;
        s.running = true;
        s.lastStopReason = null;
        const t = this.turnOf(s.turn);
        if (!t.items.some((i) => i.kind === "user")) this.push(s.turn, { kind: "user", text: n.text ?? "", fromStart: true, source: n.source });
        return true;
      }
      case "turn.end": {
        const n = /** @type {TurnEnd} */ (p);
        // A cancel ends the queued turns first: the running one is still running.
        if (n.turn != null && n.turn !== s.turn) return false;
        s.running = false;
        s.lastStopReason = n.stopReason ?? null;
        return true;
      }
      case "replay.attachments":
        if(typeof p.turn!=="number" || !Array.isArray(p.files))return false;
        (s.replayAttachments??={})[p.turn]=/** @type {import("./attachments.js").Attachment[]} */(p.files);
        return true;
      case "file_attachments":
        s.fileAttachments = /** @type {NonNullable<State["fileAttachments"]>} */ (/** @type {unknown} */ (p));
        return true;
      case "status": {
        const n = /** @type {Status} */ (p);
        s.status = { state: n.state ?? "idle", kind: n.kind, msg: n.msg };
        return true;
      }
      case "queue":
        if (typeof p.queued === "number") s.queued = p.queued;
        return true;
      case "update": {
        const n = /** @type {Update} */ (p);
        return this.update(n.update ?? /** @type {SessionUpdate} */ (p));
      }
      case "permission.request": {
        const n = /** @type {PermissionRequest} */ (p);
        s.pendingPermissions = [...s.pendingPermissions.filter((r) => r.requestId !== n.requestId), n];
        return true;
      }
      case "permission.answered":
        s.pendingPermissions = s.pendingPermissions.filter((r) => r.requestId !== p.requestId);
        return true;
      case "config":
        // The full list, sent whenever an option or its values changed.
        s.config = Array.isArray(p.config) ? /** @type {ConfigOption[]} */ (p.config) : [];
        // As the bridge's own state does: a `mode` option that names a mode moves the mode.
        for (const o of s.config) {
          if (o.category === "mode" && s.modes.available.some((m) => m.id === o.current)) s.modes.current = /** @type {string} */ (o.current);
        }
        return true;
      case "exit":
        this.ended = true;
        this.exit = /** @type {Exit} */ (p);
        s.running = false;
        s.pendingPermissions = [];
        return true;
      default:
        return false;
    }
  }

  /**
   * An ACP session/update.
   * @param {SessionUpdate | undefined} u
   * @returns {boolean}
   */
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
        /** @type {ToolCall} */
        const cur = s.toolCalls[toolCallId] ?? { toolCallId };
        // Field by field, as the bridge merges (src/state.ts).
        for (const [k, v] of Object.entries(rest)) if (v !== null && v !== undefined) /** @type {Record<string, unknown>} */ (cur)[k] = v;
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

/**
 * What a shepherd's event prompt (docs/bridge-protocol.md, "Event prompt")
 * holds, for the one-line card: the count its `<swarm-events count="N">` line
 * gives and each event's type and terminal. Only lines that open an `<event>`
 * are read, and none inside an event's body (up to its `</event>` line, which
 * a reply cannot hold), so a reply quoting an event adds nothing.
 * @param {string | null | undefined} text
 * @returns {{ count: number, events: { type: string, terminal: string }[] }}
 */
export function eventSummary(text) {
  const raw = String(text ?? "");
  /** @type {{ type: string, terminal: string }[]} */
  const events = [];
  let inside = false;
  for (const line of raw.split("\n")) {
    if (inside) {
      if (line === "</event>") inside = false;
      continue;
    }
    const m = /^<event type="([^"]*)" terminal="([^"]*)"/.exec(line);
    if (!m) continue;
    events.push({ type: m[1], terminal: m[2] });
    inside = !line.endsWith("/>");
  }
  const n = Number(/^<swarm-events count="(\d+)">/.exec(raw)?.[1]);
  return { count: Number.isFinite(n) ? n : events.length, events };
}

/**
 * A line diff in unified style (" ", "-", "+" prefixes), for a read-only
 * editor. Falls back to all-removed-then-all-added on big inputs.
 * @param {string | null | undefined} oldText
 * @param {string | null | undefined} newText
 * @returns {string}
 */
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

/**
 * hc's `{"error":{"message","hint"}}` as a sentence; other text as it is.
 * @param {string} text
 */
export const hcTrouble = (text) => {
  const raw = String(text ?? "").trim();
  try {
    const e = /** @type {{ error?: { message?: unknown, hint?: unknown } }} */ (JSON.parse(raw)).error;
    if (e && typeof e.message === "string") return typeof e.hint === "string" && e.hint ? `${e.message} (${e.hint})` : e.message;
  } catch {
    /* plain text */
  }
  return raw || "hc run failed";
};

/**
 * Why `herdr-swarm tunnel` refuses `machine`, in its words (src/tunnel.ts
 * `sshTarget`), or null when it would start: the pane reaches a bridge on
 * another machine through ssh only.
 * @param {string} machine
 * @param {unknown} listing `hc machine ls --json`, parsed
 * @returns {string | null}
 */
export function noTunnel(machine, listing) {
  const all = /** @type {{ machines?: unknown } | null} */ (listing)?.machines;
  /** @type {{ name?: unknown, target?: unknown, via?: unknown }[]} */
  const machines = Array.isArray(all) ? all.filter(Boolean) : [];
  const found = machines.find((m) => m.name === machine);
  if (!found) return `unknown machine ${machine} (hc machine ls: ${machines.map((m) => m.name).join(", ") || "none"}): no tunnel`;
  if (found.via !== undefined && found.via !== null && found.via !== false) return `machine ${machine} is reached through a command, not ssh: no tunnel`;
  if (typeof found.target !== "string" || !found.target) return `hc machine ls names no ssh target for ${machine}: no tunnel`;
  return null;
}
