// The socket to one `herdr-swarm run` bridge (docs/bridge-protocol.md): the
// Connection from mods/acp/bridge.js, a one-shot `call` as in
// mods/swarm/bridge.js, and the model the console draws from what a
// shepherd's bridge says.

import { connect } from "net";
import { Buffer } from "buffer";

// ---- the protocol's shapes (docs/bridge-protocol.md, src/state.ts) ------------

/** The OSC 7501 report the bridge mirrors (`status` notifications, `State.status`). */
/** @typedef {{ state: "idle" | "working" | "blocked" | "done" | "error", kind?: string, msg?: string }} Status */
/** Where a turn's prompt came from; `event` is a shepherd's batch of events. */
/** @typedef {"stdin" | "socket" | "task" | "event"} TurnSource */
/** A transcript entry, as far as the console reads it. */
/** @typedef {{ turn: number, role: string, text: string, source?: TurnSource }} Entry */
/** A permission option: ACP's, or the summary a `blocked` event carries. */
/** @typedef {{ optionId: string, name: string, kind: string }} PermissionOption */
/** A `permission.request` notification, kept in `State.pendingPermissions` until answered. */
/** @typedef {{ requestId: string, toolCall?: { title?: string | null, kind?: string | null }, options: PermissionOption[] }} PermissionRequest */
/** A pending request as a `blocked` event lists it. */
/** @typedef {{ requestId: string, title: string, options: PermissionOption[] }} EventPermission */
/**
 * A member of the shepherd: a direct child or an adopted terminal.
 * @typedef {object} Member
 * @property {string} terminal address: "t7" or "machine/t7"
 * @property {string | null} name hc's name
 * @property {string} agent
 * @property {"bridge" | "tui"} kind
 * @property {"child" | "adopted"} via
 * @property {"idle" | "working" | "blocked" | "done" | "error" | null} status
 * @property {string | null} msg
 * @property {number} turn
 * @property {"not sent"} [task] hc could not send its first message and it has not been ready since
 * @property {{ rule: string, reason: string }} [held] `--gsd`: a cap (stall, rate-repo, rate-global) holds it until the person acts
 */
/**
 * The GSD rules' suggestion on a `done` event of a `--gsd` shepherd (with `--golden`, on a `blocked` too).
 * @typedef {object} GsdNext
 * @property {"path" | "core"} workflow
 * @property {string} root the project root
 * @property {string | null} phase
 * @property {string} situation
 * @property {"advance" | "hold" | "inbox" | "triage" | "answer" | "reply"} action answer, reply: `--golden` only
 * @property {string} rule
 * @property {string} reason
 * @property {string} [command] what to send
 * @property {string} [clear] advance: send this first, a fresh session
 * @property {string} [input] advance: the input box's text, a suggested prompt or a draft
 * @property {string} [fingerprint]
 * @property {string} [reply] reply: the text to send
 * @property {string} [handled] `--golden`: what the bridge did about it
 * @property {string} [goldenError] `--golden`: it tried and failed
 */
/**
 * What happened to a member.
 * @typedef {object} ShepherdEvent
 * @property {number} id
 * @property {number} at ms since the epoch
 * @property {"joined" | "left" | "ready" | "done" | "blocked" | "error" | "exit" | "note"} type note: `--golden` said something on its own (a re-check)
 * @property {string} terminal
 * @property {string | null} name
 * @property {string} agent
 * @property {"bridge" | "tui"} kind
 * @property {"child" | "adopted"} via
 * @property {number | null} batch the shepherd turn that delivered it; null while buffered
 * @property {true} [dropped] cleared by shepherd.stop, never delivered
 * @property {string} [msg]
 * @property {number} [turn]
 * @property {string} [reply]
 * @property {true} [truncated]
 * @property {string} [blocked] the OSC 7501 kind
 * @property {EventPermission[]} [permissions]
 * @property {"not sent"} [task] joined, ready: hc could not send the member its first message
 * @property {string} [reason] exit: hc's reason; joined with `task`: why hc did not send
 * @property {number | null} [exitCode]
 * @property {string} [enrichError]
 * @property {GsdNext} [next] done, `--gsd`, a TUI member in a GSD project: what the GSD rules would do next
 * @property {string} [nextError] done, `--gsd`: working out `next` failed
 * @property {string} [handled] `--golden`: what the bridge did without its agent; a note that starts no turn
 */
/** One value of a `select` config option; `group` is the name of the group the agent listed it under. */
/** @typedef {{ value: string, name: string, description?: string, group?: string }} ConfigValue */
/**
 * One of the agent's session config options (`State.config`): its model, its
 * effort (category `thought_level`), its mode. The id differs per agent; the
 * category does not. A `boolean` option has no `options`.
 * @typedef {{ id: string, name: string, category: string | null, type: "select" | "boolean", current: string | boolean, options: ConfigValue[] }} ConfigOption
 */
/** `State.shepherd`. */
/** @typedef {{ paused: boolean, members: Member[], pending: number, events: ShepherdEvent[] }} Shepherd */
/**
 * The bridge's snapshot, as far as the console reads it.
 * @typedef {object} State
 * @property {{ image: boolean, maxFiles: number, maxImageBytes: number, maxTotalImageBytes: number }} [fileAttachments]
 * @property {Status} status
 * @property {number} turn the last turn number started
 * @property {boolean} running a turn is in progress
 * @property {number} queued turns waiting
 * @property {Entry[]} transcript
 * @property {PermissionRequest[]} pendingPermissions
 * @property {string | null} error
 * @property {ConfigOption[]} config the agent's config options; empty when it offers none
 * @property {Shepherd | null} [shepherd] null or missing when the bridge is not a shepherd
 */
/** What `hello` says about the bridge. */
/** @typedef {{ version: string, protocol: "1", terminal: string | null, agent: string, cwd: string, permissions: "bypass" | "parent", pid: number, port: number, shepherd?: boolean, gsd?: boolean, golden?: boolean, triage?: string | null }} Bridge */
/** The result of `hello`. */
/** @typedef {{ bridge: Bridge, state: State }} Hello */
/** Completed history replay replaces the snapshot, not a live turn. */
/** @typedef {{ state: State }} SessionLoaded */
/** The result of `shepherd.stop`. */
/** @typedef {{ interrupted: string[], failed: { terminal: string, error: string }[] }} Stopped */
/** `exit`'s params. */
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
    await conn.request("hello", { token, client: "herdr-shepherd" });
    return await conn.request(method, params);
  } finally {
    conn.close();
  }
}

// `Shepherd.events` holds the last 200; the feed keeps as many.
const EVENTS_MAX = 200;

/** @returns {State} */
export function emptyState() {
  return { status: { state: "idle" }, turn: 0, running: false, queued: 0, transcript: [], pendingPermissions: [], error: null, config: [], shepherd: null };
}

/** The config categories the console names by a word of its own. */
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
 * A shepherd bridge's State, folded from `hello` and the notifications, plus
 * what the console keeps of the transcript: the goal (the first prompt that
 * was not a batch of events) and the latest such prompt after it.
 */
export class Model {
  constructor() {
    this.reset(emptyState());
  }

  /** @param {Partial<State>} [state] the snapshot `hello` or `state` gave */
  reset(state) {
    /** @type {State} */
    // An older bridge has no `config`.
    this.state = { ...emptyState(), ...state, config: Array.isArray(state?.config) ? state.config : [] };
    /** @type {Shepherd} */
    this.shepherd = { paused: false, pending: 0, ...(this.state.shepherd ?? {}), members: [...(this.state.shepherd?.members ?? [])], events: [...(this.state.shepherd?.events ?? [])] };
    /** @type {string | null} */
    this.goal = null;
    /** @type {string | null} */
    this.latest = null;
    this.ended = false;
    /** @type {Exit | null} */
    this.exit = null;
    for (const e of this.state.transcript ?? []) if (e?.role === "user") this.human(e.text, e.source);
    // The console never draws the transcript: let a long one go.
    this.state.transcript = [];
  }

  /**
   * A later `state` reply: everything but the goal, which the first snapshot
   * gave. `shepherd.stop` needs it, since nothing announces the events it dropped.
   * @param {Partial<State>} [state]
   */
  refresh(state) {
    const { goal, latest } = this;
    this.reset(state);
    if (goal !== null && this.goal !== goal) {
      this.latest = this.latest ?? this.goal ?? latest;
      this.goal = goal;
    } else this.latest = this.latest ?? latest;
  }

  /**
   * A prompt: the goal when it is the first from a person, else their latest word.
   * @param {string} text
   * @param {TurnSource | undefined} source missing on an old bridge: a person's
   */
  human(text, source) {
    if (source === "event" || !text) return;
    if (this.goal === null) this.goal = text;
    else this.latest = text;
  }

  /**
   * A notification from the bridge. True when something shown may have changed.
   * @param {string} method
   * @param {Record<string, any>} [p] its params, by `method`
   * @returns {boolean}
   */
  apply(method, p = {}) {
    const s = this.state;
    const sh = this.shepherd;
    switch (method) {
      case "session.loaded":
        this.reset(/** @type {SessionLoaded["state"]} */ (p.state ?? {}));
        return true;
      case "turn.start":
        s.turn = p.turn ?? s.turn + 1;
        s.running = true;
        this.human(p.text ?? "", p.source);
        // An event turn takes the whole buffer with it.
        if (p.source === "event") {
          for (const e of sh.events) if (e.batch === null && !e.dropped) e.batch = s.turn;
          sh.pending = 0;
        }
        return true;
      case "turn.end":
        // A cancel ends the queued turns first: the running one is still running.
        if (p.turn != null && p.turn !== s.turn) return false;
        s.running = false;
        return true;
      case "file_attachments":
        s.fileAttachments = /** @type {NonNullable<State["fileAttachments"]>} */ (/** @type {unknown} */ (p));
        return true;
      case "status":
        s.status = { state: p.state ?? "idle", kind: p.kind, msg: p.msg };
        return true;
      case "queue":
        if (typeof p.queued === "number") s.queued = p.queued;
        return true;
      case "permission.request":
        s.pendingPermissions = [...s.pendingPermissions.filter((r) => r.requestId !== p.requestId), /** @type {PermissionRequest} */ (p)];
        return true;
      case "permission.answered":
        s.pendingPermissions = s.pendingPermissions.filter((r) => r.requestId !== p.requestId);
        return true;
      case "config":
        // The full list, sent whenever an option or its values changed.
        s.config = Array.isArray(p.config) ? p.config : [];
        return true;
      case "shepherd.event": {
        /** @type {ShepherdEvent | undefined} */
        const e = p.event;
        if (!e || sh.events.some((k) => k.id === e.id)) return false;
        sh.events.push(e);
        if (sh.events.length > EVENTS_MAX) sh.events.splice(0, sh.events.length - EVENTS_MAX);
        if (e.batch === null && !e.dropped) sh.pending++;
        return true;
      }
      case "shepherd.members":
        sh.members = Array.isArray(p.members) ? p.members : [];
        return true;
      case "shepherd.paused":
        sh.paused = Boolean(p.paused);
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
}
