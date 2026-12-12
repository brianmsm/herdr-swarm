// The shepherd console: one person's view of one shepherd (a
// `herdr-swarm run --shepherd` bridge) over one connection to its socket
// (docs/bridge-protocol.md). Top to bottom: status with Adopt, Pause or
// Resume, Stop and Kill; the goal and the person's latest message; who needs
// the person; the members; the event feed; a prompt box.
//
// Props:
//   { terminal: "t9" }   attach to the shepherd in that terminal
//   none                 the only live shepherd, else a picker, else a way to start one
//   { adopt: "t9" }      the Adopt popup for that shepherd (the console opens it itself)

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { terminals, focused, theme, props, run, hc, home, readTextFile, notify, nextCommand, openOverlay, closeOverlay, settings } from "herdr";
import { Connection, Model, call, configOption } from "./bridge.js";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {import("gpui-kit").AsyncContext} AsyncContext */
/** @typedef {import("gpui-kit").ClickEvent} ClickEvent */
/** @typedef {import("gpui-kit").KeyEvent} KeyEvent */
/** @typedef {import("./bridge.js").State} State */
/** @typedef {import("./bridge.js").Bridge} Bridge */
/** @typedef {import("./bridge.js").Hello} Hello */
/** @typedef {import("./bridge.js").Member} Member */
/** @typedef {import("./bridge.js").ShepherdEvent} ShepherdEvent */
/** @typedef {import("./bridge.js").EventPermission} EventPermission */
/** @typedef {import("./bridge.js").PermissionOption} PermissionOption */
/** @typedef {import("./bridge.js").Stopped} Stopped */
/** @typedef {import("./bridge.js").ConfigOption} ConfigOption */
/** Theme colours are hex, which the colour setters want; `theme()` only says `string`. */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** An agent's OSC 7501 report, as hc keeps it. */
/** @typedef {{ state?: string, app?: string, kind?: string, msg?: string }} Report */
/**
 * A row of `terminals()` (`hc ls --json`'s record with `status` a plain word,
 * the report in `report` and `program` from programs.json): what the console reads.
 * @typedef {object} Terminal
 * @property {string} address
 * @property {Record<string, string>} [labels]
 * @property {string | null} [status]
 * @property {string} [state] `live`, else how it ended
 * @property {string | null} [parent]
 * @property {string | null} [name]
 * @property {string | null} [template]
 * @property {number} [turn]
 * @property {Report | null} [report]
 * @property {import("herdr").Program | null} [program]
 */
/** @typedef {{ terminal?: string, adopt?: string, overlay?: string }} Props */
/** @typedef {"idle" | "waiting" | "connecting" | "reconnecting" | "connected" | "ended" | "error"} Phase */
/**
 * A line of the members tree: a member, or a terminal started under one
 * (`via` null: the shepherd does not watch it).
 * @typedef {object} Row
 * @property {string} terminal
 * @property {string} name
 * @property {string} agent
 * @property {boolean} bridge
 * @property {"child" | "adopted" | null} via
 * @property {string | null} status
 * @property {string | null} msg
 * @property {number} turn
 * @property {number} depth
 */
/** What a `catch` holds: an Error, or whatever was thrown. */
/** @typedef {{ message?: string }} Thrown */

// Where bridges write their tokens: ~/.herdr/swarm/<terminal>.token.
/** @param {string} h */
const TOKENS = (h) => `${h}/.herdr/swarm`;
const BACKOFF = [1000, 2000, 5000, 10000];
// `hello` gets this long to answer; then the attempt is given up and made again.
const HELLO_MS = 15000;
// The complete ping cycle includes its response window. Stay safely below
// Herdr's 30-second per-read timeout, even when the bridge is idle.
const PING_MS = 20000;
const PING_WAIT_MS = 10000;

/**
 * `p`, or a rejection once `ms` have passed without it.
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {AsyncContext} cx
 * @param {string} what
 * @returns {Promise<T>}
 */
const within = (p, ms, cx, what) =>
  Promise.race([
    p,
    cx.sleep(ms).then(() => {
      throw new Error(`${what} was not answered in ${ms / 1000}s`);
    }),
  ]);
// A second click on Kill within this long does it.
const ARM_MS = 3000;
const INDENT = 14;
// Lines of a reply an open event shows.
const REPLY_LINES = 60;
// The goal and the latest message are cut to this many characters.
const GOAL_CHARS = 320;
const LATEST_CHARS = 160;
/** @type {Record<string, string>} */
const WORD = { working: "working", blocked: "needs you", done: "done", idle: "idle", error: "error" };

/** @param {Terminal | null | undefined} t */
const isBridge = (t) => t?.labels?.["herdr.swarm"] === "acp";
/** @param {Terminal | null | undefined} t */
const isShepherd = (t) => t?.state === "live" && t.labels?.["herdr.swarm.role"] === "shepherd";
/** @param {Terminal} t */
const agentOf = (t) => t.labels?.["herdr.swarm.agent"] || t.template || t.report?.app || t.program?.name || "";
/** @param {Terminal} t */
const nameOf = (t) => t.name || t.labels?.where || t.address;
/** @returns {Terminal[]} */
const all = () => /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals()));
/** @param {number} n */
const two = (n) => String(n).padStart(2, "0");
/** @param {number} at ms since the epoch */
const clock = (at) => {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
/** @param {string | null | undefined} text */
const firstLine = (text) =>
  String(text ?? "")
    .split("\n")
    .find((l) => l.trim())
    ?.trim() ?? "";

/**
 * Text on one run of lines, cut to `max` characters.
 * @param {string} text
 * @param {number} max
 */
const cut = (text, max) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/**
 * An event in one line.
 * @param {ShepherdEvent} e
 */
function summary(e) {
  if (e.type === "joined") {
    const how = e.via === "adopted" ? "adopted" : "started";
    return e.task ? `${how}, task ${e.task}${e.reason ? `: ${e.reason}` : ""}` : how;
  }
  if (e.type === "ready") return e.task ? `at its prompt, task ${e.task}` : "at its prompt";
  if (e.type === "left") return "released";
  if (e.type === "done") return firstLine(e.reply) || e.msg || e.enrichError || "";
  if (e.type === "blocked") return [e.blocked, e.msg].filter(Boolean).join(": ");
  if (e.type === "error") return e.msg ?? "";
  if (e.type === "note") return e.handled ?? e.next?.reason ?? e.nextError ?? e.reason ?? "";
  return `${e.reason ?? "ended"}${e.exitCode != null ? ` (${e.exitCode})` : ""}`;
}

/**
 * The shepherd a `herdr.swarm.shepherd` label names, as this machine
 * addresses it. On another machine's terminal a shepherd of this machine
 * writes `t5@<origin>`; a bare address there is a terminal of that machine.
 * @param {string | undefined} label
 * @param {string} address the labelled terminal
 * @param {(address: string) => string | undefined} originOf a local terminal's `herdr.swarm.origin`
 * @returns {string | null}
 */
function labelShepherd(label, address, originOf) {
  if (!label) return null;
  const at = label.lastIndexOf("@");
  if (at > 0) {
    // Another machine's `t5@theirs` is not this machine's t5. A shepherd started before it
    // wrote its origin has none to compare: taken as this machine's, as before.
    const local = label.slice(0, at);
    const origin = originOf(local);
    return origin === undefined || origin === label.slice(at + 1) ? local : null;
  }
  const slash = address.indexOf("/");
  return slash < 0 ? label : `${address.slice(0, slash)}/${label}`;
}

/**
 * A text area's Enter writes a line break at the cursor before it says "submit":
 * take that one back, so Enter sends and only Shift+Enter breaks the line.
 * @param {import("gpui-base").TextareaState} state
 */
function unbreak(state) {
  const v = state.value();
  const at = state.selected_range().start;
  if (v[at - 1] === "\n") state.set_value(v.slice(0, at - 1) + v.slice(at));
}

export default class Shepherd extends View {
  /**
   * @param {import("gpui-shell").Props | undefined} _props
   * @param {AsyncContext} cx
   */
  init(_props, cx) {
    /** @type {Props} */
    const p = props() ?? {};
    /** @type {string | null} */
    this.adopting = typeof p.adopt === "string" && p.adopt ? p.adopt : null; // the popup: whose
    this.model = new Model();
    /** @type {Connection | null} */
    this.conn = null;
    /** @type {Bridge | null} */
    this.bridge = null;
    /** @type {Phase} */
    this.phase = "idle";
    /** @type {string | null} */
    this.error = null; // the console's own trouble; the bridge's is model.state.error
    /** @type {string | null} */
    this.address = null; // the shepherd attached to
    /** @type {string | null} */
    this.picked = null; // the picker's choice, while it is a live shepherd
    this.gen = 0; // bumps on every attach and on close so an older connect loop stops
    this.closing = false;
    this.arm = 0; // not 0: Kill was clicked once; the number tells the timers apart
    this.arms = 0;
    /** @type {"model" | "effort" | null} */
    this.configOpen = null; // the header chip whose list of values is open
    /** @type {Set<number>} */
    this.open = new Set(); // events shown in full
    /** @type {Map<string, EventPermission[]>} */
    this.perms = new Map(); // member -> its bridge's pending permissions, as last fetched
    /** @type {Map<string, string>} */
    this.permsFor = new Map(); // member -> the blocked report they were fetched for
    /** @type {Set<string>} */
    this.answered = new Set(); // "<member> <requestId>" the person answered here
    this.typing = false;
    this.filter = "";
    this.handle = cx.focus_handle();
    // The Adopt popup filters on one line; the console's message wraps and grows.
    this.input = this.adopting ? InputState.new({ placeholder: "Filter agents…" }) : TextareaState.new({ placeholder: "Message the shepherd…  ( Shift+Enter for a new line )", rows: 1 });
    if (!this.adopting) /** @type {import("gpui-base").TextareaState} */ (this.input).set_auto_grow(1, 10);
    this.input.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });
    if (this.adopting) {
      this.input.on("change", (_e, cx) => {
        this.filter = this.input.value().trim().toLowerCase();
        cx.notify();
      });
      // Enter takes the only one that can be taken, or the first match of what was
      // typed: never whichever agent happens to be listed first.
      this.input.on("submit", (_e, cx) => {
        const free = this.candidates().filter((c) => !c.with);
        if (free.length === 1 || (this.filter && free.length)) this.adopt(free[0].t, cx);
      });
      this.input.focus();
      return;
    }
    this.input.on("submit", (e, cx) => {
      if (e.shift) return;
      unbreak(/** @type {import("gpui-base").TextareaState} */ (this.input));
      this.submit(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.input.focus();
        else if (c === "stop") this.stop(cx);
        else if (c === "kill") this.kill(cx);
        else if (c === "pause") this.pause(cx);
        cx.notify();
      }
    });
  }

  async close() {
    this.closing = true;
    this.gen++;
    this.conn?.close("console closed");
  }

  /** @returns {Terminal | null} */
  term() {
    return this.address ? (all().find((k) => k.address === this.address) ?? null) : null;
  }

  // ---- getting to a shepherd ------------------------------------------------

  /**
   * Which shepherd to show: the one in the props, else the one attached to,
   * else the picker's choice, else the only one there is. The one attached
   * to stays, ended or not, until the person switches: what is typed, armed
   * or clicked must never land on another shepherd because one came or went.
   * @param {Terminal[]} shepherds the live ones
   * @returns {string | null}
   */
  target(shepherds) {
    /** @type {Props} */
    const p = props() ?? {};
    if (p.terminal) return p.terminal;
    if (this.address) return this.address;
    if (this.picked && !shepherds.some((k) => k.address === this.picked)) this.picked = null;
    return this.picked ?? (shepherds.length === 1 ? shepherds[0].address : null);
  }

  /**
   * Drops the connection there is and starts one to `address` (null: none).
   * Called from `render`, so it must not notify.
   * @param {string | null} address
   * @param {Context} cx
   */
  attach(address, cx) {
    this.gen++;
    this.conn?.close("switched");
    this.conn = null;
    this.bridge = null;
    this.model = new Model();
    this.error = null;
    this.arm = 0;
    this.configOpen = null;
    this.open.clear();
    this.perms.clear();
    this.permsFor.clear();
    this.answered.clear();
    this.address = address;
    this.phase = address ? "waiting" : "idle";
    if (address) cx.spawn(async (cx) => this.connectLoop(cx));
  }

  /** @param {AsyncContext} cx */
  async connectLoop(cx) {
    const gen = this.gen;
    let tries = 0;
    let missing = 0;
    let seen = false;
    for (;;) {
      if (this.closing || gen !== this.gen) return;
      const t = this.term();
      // A terminal named in the props may not be listed yet; one that was and is gone has ended.
      if (!t && !seen && ++missing <= 20) {
        await cx.sleep(500);
        continue;
      }
      if (!t || t.state !== "live" || this.model.ended) {
        this.phase = t || seen ? "ended" : "error";
        if (this.phase === "error") this.error = `Terminal ${this.address} is not there.`;
        cx.notify();
        return;
      }
      seen = true;
      // The port label appears a moment after the terminal starts.
      const port = Number(t.labels?.["herdr.swarm.port"]);
      const token = port ? (await readTextFile(`${TOKENS(home())}/${this.address}.token`).catch(/** @returns {null} */ () => null))?.trim() : null;
      if (gen !== this.gen) return;
      if (port && token) {
        this.phase = tries ? "reconnecting" : "connecting";
        cx.notify();
        const conn = new Connection();
        try {
          await conn.open(port);
          if (gen !== this.gen) throw new Error("switched");
          this.conn = conn;
          /** @type {{ notes: import("./bridge.js").Note[] | null }} */
          const early = { notes: [] };
          const hello = /** @type {Promise<Hello>} */ (conn.request("hello", { token, client: "herdr-shepherd" }));
          const reading = this.pump(conn, cx, gen, early).catch(() => {});
          const r = await within(hello, HELLO_MS, cx, "hello");
          if (gen !== this.gen) throw new Error("switched");
          this.bridge = r?.bridge ?? null;
          if (!this.bridge?.shepherd) {
            conn.close();
            this.conn = null;
            this.phase = "error";
            this.error = `${this.address} is not a shepherd: start one with \`herdr-swarm spawn <agent> --shepherd\`.`;
            cx.notify();
            return;
          }
          this.model.reset(r?.state ?? {});
          const buffered = early.notes ?? [];
          early.notes = null;
          let stopped = false;
          for (const n of buffered) {
            this.model.apply(n.method, n.params);
            if (n.method === "shepherd.paused" && /** @type {{ paused?: boolean }} */ (n.params)?.paused) stopped = true;
          }
          if (stopped) this.reread(conn, cx, gen);
          this.syncPerms(cx);
          this.phase = "connected";
          this.error = null;
          tries = 0;
          cx.notify();
          // The read ending is the usual way out; a closed or silent connection is the other.
          await Promise.race([reading, conn.done, this.watch(conn, cx, gen)]);
        } catch (e) {
          // An attempt that was switched away from says nothing about the new one.
          if (gen === this.gen) this.error = `bridge: ${/** @type {Thrown} */ (e)?.message ?? e}`;
        }
        conn.close();
        if (this.conn === conn) this.conn = null;
        if (gen !== this.gen) return;
        if (this.closing || this.model.ended) {
          this.phase = "ended";
          cx.notify();
          return;
        }
        this.phase = "reconnecting";
        cx.notify();
      } else if (!port) {
        this.phase = "waiting";
      } else {
        this.error = `No token at ${TOKENS("~")}/${this.address}.token yet.`;
        cx.notify();
      }
      await cx.sleep(BACKOFF[Math.min(tries++, BACKOFF.length - 1)]);
    }
  }

  /**
   * Returns when the bridge has gone quiet: a `ping` every PING_MS, and
   * nothing read (its answer or anything else) PING_WAIT_MS later. A read
   * that never comes back does not end `pump`, so this is what ends a dead
   * connection.
   * @param {Connection} conn
   * @param {AsyncContext} cx
   * @param {number} gen
   */
  async watch(conn, cx, gen) {
    for (;;) {
      await cx.sleep(PING_MS - PING_WAIT_MS);
      if (conn.closed || gen !== this.gen) return;
      const before = conn.heard;
      // Any answer counts, an older bridge's "method not found" too.
      conn.request("ping").catch(() => {});
      await cx.sleep(PING_WAIT_MS);
      if (conn.closed || gen !== this.gen) return;
      if (conn.heard === before) {
        this.error = "bridge: no answer, connecting again";
        return;
      }
    }
  }

  /**
   * Reads until the socket closes; one notify per read, however many lines it held.
   * @param {Connection} conn
   * @param {AsyncContext} cx
   * @param {number} gen
   * @param {{ notes: import("./bridge.js").Note[] | null }} [early]
   */
  async pump(conn, cx, gen, early) {
    try {
      for (;;) {
        const notes = await conn.read();
        if (notes === null || gen !== this.gen) return;
        if (early?.notes) {
          early.notes.push(...notes);
          continue;
        }
        let changed = false;
        let stopped = false;
        for (const n of notes) {
          changed = this.model.apply(n.method, n.params) || changed;
          // Per list, not per read: a member blocked, answered and blocked again is two reports.
          if (n.method === "shepherd.members") this.syncPerms(cx);
          if (n.method === "shepherd.paused" && /** @type {{ paused?: boolean }} */ (n.params)?.paused) stopped = true;
        }
        // A stop pauses, whoever sent it, and nothing announces the events it dropped.
        if (stopped) this.reread(conn, cx, gen);
        if (changed) {
          this.syncPerms(cx);
          cx.notify();
        }
      }
    } finally {
      conn.close();
    }
  }

  /**
   * Reads the state again and folds it in. Its own task: the answer arrives
   * through `pump`'s read.
   * @param {Connection} conn
   * @param {AsyncContext} cx
   * @param {number} gen
   */
  reread(conn, cx, gen) {
    cx.spawn(async (cx) => {
      try {
        const state = /** @type {State} */ (await conn.request("state"));
        if (gen !== this.gen) return;
        this.model.refresh(state);
        this.syncPerms(cx);
        cx.notify();
      } catch {
        // The socket went: the next hello brings the state.
      }
    });
  }

  // ---- talking to it ---------------------------------------------------------

  /**
   * One request to the shepherd's bridge, over the console's connection.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<unknown>}
   */
  request(method, params = {}) {
    const conn = this.conn;
    if (!conn || this.phase !== "connected") return Promise.reject(new Error(`Not connected (${this.phase}).`));
    return conn.request(method, params);
  }

  /**
   * Runs an action; what it throws becomes a toast.
   * @param {Context} cx
   * @param {string} title
   * @param {(cx: AsyncContext) => Promise<unknown>} work
   */
  act(cx, title, work) {
    cx.spawn(async (cx) => {
      try {
        await work(cx);
      } catch (e) {
        notify({ title, body: String(/** @type {Thrown} */ (e)?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  /**
   * One request to another bridge's socket: a member's, or from the popup the shepherd's.
   * @param {string} address
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<unknown>}
   */
  async bridgeCall(address, method, params = {}) {
    const t = all().find((k) => k.address === address);
    const port = Number(t?.labels?.["herdr.swarm.port"]);
    if (!port) throw new Error(`${address} has no bridge port here.`);
    const token = (await readTextFile(`${TOKENS(home())}/${address}.token`))?.trim();
    if (!token) throw new Error(`No token at ${TOKENS("~")}/${address}.token.`);
    return call(port, token, method, params);
  }

  /** @param {Context} cx */
  submit(cx) {
    const text = this.input.value().trim();
    if (!text) return;
    this.act(cx, "Prompt", async () => {
      await this.request("prompt", { text });
      // Kept until it was taken: there may have been nothing to send it to.
      if (this.input.value().trim() === text) this.input.set_value("");
    });
  }

  /**
   * Pause, or Resume when it is paused.
   * @param {Context} cx
   */
  pause(cx) {
    const paused = this.model.shepherd.paused;
    this.act(cx, paused ? "Resume" : "Pause", () => this.request(paused ? "shepherd.resume" : "shepherd.pause"));
  }

  /**
   * The soft killswitch. Nothing announces the events it dropped, so the
   * state is read again.
   * @param {Context} cx
   */
  stop(cx) {
    this.act(cx, "Stop", async (cx) => {
      const conn = this.conn;
      const r = /** @type {Stopped} */ (await this.request("shepherd.stop"));
      // The socket that was stopped, whatever the console shows by now.
      if (conn && conn === this.conn) {
        this.model.refresh(/** @type {State} */ (await conn.request("state")));
        this.syncPerms(cx);
      }
      if (r?.failed?.length) notify({ title: "Stop", body: r.failed.map((f) => `${f.terminal}: ${f.error}`).join("\n"), level: "warning" });
    });
  }

  /**
   * The hard killswitch. The first click (or key) arms it for ARM_MS; the second one kills.
   * @param {Context} cx
   */
  kill(cx) {
    const address = this.address;
    if (!address || this.phase === "ended" || !this.killable()) return;
    if (!this.arm) {
      const arm = (this.arm = ++this.arms);
      cx.timer.after(ARM_MS, (cx) => {
        if (this.arm !== arm) return;
        this.arm = 0;
        cx.notify();
      });
      return cx.notify();
    }
    this.arm = 0;
    const conn = this.phase === "connected" ? this.conn : null;
    this.act(cx, `Kill ${address}`, async () => {
      if (conn) return conn.request("kill");
      // Without its socket: only what hc itself calls a live shepherd.
      if (!isShepherd(all().find((k) => k.address === address))) throw new Error(`${address} is not a live shepherd.`);
      const r = await hc(["kill", address]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc kill exited ${r.code}`);
    });
  }

  /**
   * Whether Kill has something it may end: the shepherd on the console's
   * connection, or without one a terminal that is labelled a live shepherd.
   * A terminal named in the props that is anything else is never killed.
   */
  killable() {
    return (this.phase === "connected" && Boolean(this.conn)) || isShepherd(this.term());
  }

  /**
   * @param {string} terminal
   * @param {Context} cx
   */
  release(terminal, cx) {
    this.act(cx, `Release ${terminal}`, () => this.request("shepherd.release", { terminal }));
  }

  /**
   * A member's pane: an acp tab for a bridge here, else a peek at the terminal.
   * @param {Row} r
   */
  openMember(r) {
    const t = all().find((k) => k.address === r.terminal);
    if (!t || !isBridge(t)) return run("terminal.peek", { terminal: r.terminal });
    const space = t.labels?.["herdr.space"] || focused()?.space;
    run("tab.new", { name: `${r.agent} ${r.name}`.trim().slice(0, 40), space, mod: "acp", props: { terminal: r.terminal } });
  }

  // ---- permissions of members -------------------------------------------------

  /**
   * A blocked bridge member holds its requests on its own bridge: fetch them
   * once per blocked report, and forget them when it is no longer blocked.
   * @param {Context} cx
   */
  syncPerms(cx) {
    const blocked = new Map(this.model.shepherd.members.filter((m) => m.kind === "bridge" && m.status === "blocked").map((m) => [m.terminal, `${m.turn} ${m.msg ?? ""}`]));
    for (const terminal of [...this.permsFor.keys()]) {
      if (blocked.has(terminal)) continue;
      this.permsFor.delete(terminal);
      this.perms.delete(terminal);
    }
    for (const [terminal, report] of blocked) {
      if (this.permsFor.get(terminal) === report) continue;
      this.permsFor.set(terminal, report);
      this.fetchPerms(terminal, cx);
    }
  }

  /**
   * @param {string} terminal
   * @param {Context} cx
   */
  fetchPerms(terminal, cx) {
    const gen = this.gen;
    const report = this.permsFor.get(terminal);
    cx.spawn(async (cx) => {
      /** @type {EventPermission[] | null} */
      let list = null;
      try {
        const s = /** @type {State} */ (await this.bridgeCall(terminal, "state"));
        list = (s?.pendingPermissions ?? []).map((r) => ({ requestId: r.requestId, title: r.toolCall?.title ?? "permission", options: r.options ?? [] }));
      } catch {
        // Not reachable from here (another machine, no port yet): the event's list stands.
      }
      // A list fetched for an older report must not replace a newer one's.
      if (gen !== this.gen || this.permsFor.get(terminal) !== report) return;
      if (list) this.perms.set(terminal, list);
      else this.perms.delete(terminal);
      cx.notify();
    });
  }

  /**
   * A member's latest `blocked` event.
   * @param {string} terminal
   * @returns {ShepherdEvent | undefined}
   */
  lastBlocked(terminal) {
    return [...this.model.shepherd.events].reverse().find((e) => e.terminal === terminal && e.type === "blocked");
  }

  /**
   * What a member is waiting on: its bridge's list, else what its last
   * `blocked` event said, less what was answered here.
   * @param {Member} m
   * @returns {EventPermission[]}
   */
  permsOf(m) {
    if (m.kind !== "bridge" || m.status !== "blocked") return [];
    const list = this.perms.get(m.terminal) ?? this.lastBlocked(m.terminal)?.permissions ?? [];
    return list.filter((r) => !this.answered.has(`${m.terminal} ${r.requestId}`));
  }

  /**
   * Answers on the member's own bridge, which is where the request is held.
   * @param {Member} m
   * @param {string} requestId
   * @param {string} optionId
   * @param {Context} cx
   */
  answerMember(m, requestId, optionId, cx) {
    // The member list is the shepherd's word only while the console hears it.
    if (this.phase !== "connected" || !this.model.shepherd.members.some((k) => k.terminal === m.terminal)) return;
    const key = `${m.terminal} ${requestId}`;
    this.answered.add(key);
    cx.spawn(async (cx) => {
      try {
        await this.bridgeCall(m.terminal, "answer_permission", { requestId, optionId });
      } catch (e) {
        this.answered.delete(key);
        notify({ title: `Answer ${m.terminal}`, body: String(/** @type {Thrown} */ (e)?.message ?? e), level: "error" });
      }
      // What it holds now: the next request may have the same title, which no new report tells apart.
      if (this.permsFor.has(m.terminal)) this.fetchPerms(m.terminal, cx);
      cx.notify();
    });
    cx.notify();
  }

  /**
   * Answers a request of the shepherd's own agent.
   * @param {string} requestId
   * @param {string} optionId
   * @param {Context} cx
   */
  answerOwn(requestId, optionId, cx) {
    this.act(cx, "Answer", async () => {
      await this.request("answer_permission", { requestId, optionId });
      this.model.apply("permission.answered", { requestId });
    });
  }

  /**
   * @param {KeyEvent} e
   * @param {Context} cx
   */
  key(e, cx) {
    if (e.key !== "escape") return;
    if (this.adopting) closeOverlay(props()?.overlay);
    else if (this.configOpen) this.configOpen = null;
    else if (this.arm) this.arm = 0;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ---- drawing ------------------------------------------------------------------

  /**
   * @param {string} id
   * @param {string} label
   * @param {Theme} t
   * @param {(e: ClickEvent, cx: Context) => void} onClick
   * @param {string} [kind] "primary", "danger" or plain
   */
  button(id, label, t, onClick, kind = "") {
    const primary = kind === "primary";
    const danger = kind === "danger";
    return h_flex()
      .id(id)
      .h(20)
      .px(7)
      .flex_none()
      .items_center()
      .rounded(5)
      .border_1()
      .border_color(primary ? t.solid : danger ? t.ansi1 : t.input)
      .bg(primary ? t.solid : danger ? `${t.ansi1}22` : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
      .text_size(10.5)
      .cursor_pointer()
      .hover((h) => h.opacity(0.85))
      .on_click((e, cx) => {
        cx.stop_propagation();
        onClick(e, cx);
      })
      .child(label);
  }

  /**
   * @param {Theme} t
   * @param {string | null} status
   * @param {boolean} [live]
   */
  dot(t, status, live = true) {
    if (live && status === "working") return svg("mods/shepherd/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
    const color = !live ? t.dim : status === "error" ? t.ansi1 : (t[status] ?? t.unknown ?? t.dim);
    return div().size(8).rounded(4).flex_none().bg(color);
  }

  /**
   * @param {Theme} t
   * @param {string} text
   * @param {string} [note]
   */
  title(t, text, note = "") {
    return h_flex()
      .flex_none()
      .px(10)
      .pt(8)
      .pb(3)
      .gap(6)
      .items_center()
      .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(text.toUpperCase()))
      .when(Boolean(note), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(note)));
  }

  /**
   * @param {Theme} t
   * @param {string} st the status word, or "ended"
   * @param {boolean} ended
   * @param {boolean} several there is somewhere to switch to: another shepherd, or away from one that ended
   */
  header(t, st, ended, several) {
    const s = this.model.state;
    const sh = this.model.shepherd;
    const term = this.term();
    const connected = this.phase === "connected" && !ended;
    const name = [this.bridge?.agent ?? (term ? agentOf(term) : ""), term ? nameOf(term) : this.address].filter(Boolean).join(" ");
    const color = st === "error" ? t.ansi1 : st === "ended" ? t.dim : (t[st] ?? t.dim);
    const word = ended ? "ended" : this.phase === "connected" ? (WORD[st] ?? st) : `${this.phase}…`;
    return h_flex()
      .h(36)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(this.dot(t, st, !ended))
      .child(div().flex_none().max_w(200).font_semibold().truncate().text_color(t.foreground).child(name || "Shepherd"))
      .child(div().flex_none().text_size(11.5).text_color(color).child(word))
      .when(connected && Boolean(this.picks("model")), (el) => el.child(this.chip(t, "model")))
      .when(connected && Boolean(this.picks("effort")), (el) => el.child(this.chip(t, "effort")))
      .when(connected && Boolean(s.status?.msg), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(s.status.msg)))
      .when(connected && Boolean(this.bridge?.gsd), (el) =>
        el.child(div().flex_none().px(5).h(16).rounded(4).bg(`${t.done}26`).text_size(10).font_semibold().text_color(t.done).flex().items_center().child(this.bridge?.golden ? (this.bridge.triage ? "golden · triage" : "golden") : "gsd")),
      )
      .when(connected && sh.paused, (el) => el.child(div().flex_none().px(5).h(16).rounded(4).bg(`${t.blocked}26`).text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child("paused")))
      .when(connected && sh.pending > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`${sh.pending} held`)))
      .when(connected && s.queued > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`queued: ${s.queued}`)))
      .child(div().flex_1())
      .when(several, (el) =>
        el.child(
          this.button("shepherd-switch", "Switch", t, (_e, cx) => {
            this.picked = null;
            this.attach(null, cx);
            cx.notify();
          }),
        ),
      )
      .when(connected, (el) =>
        el
          .child(this.button("shepherd-adopt", "Adopt", t, () => openOverlay({ mod: "shepherd", kind: "popup", width: 380, height: 360, props: { adopt: this.address } })))
          .child(this.button("shepherd-pause", sh.paused ? "Resume" : "Pause", t, (_e, cx) => this.pause(cx), sh.paused ? "primary" : ""))
          .child(this.button("shepherd-stop", "Stop", t, (_e, cx) => this.stop(cx))),
      )
      .when(!ended && Boolean(this.address) && this.killable(), (el) => el.child(this.button("shepherd-kill", this.arm ? "Sure?" : "Kill", t, (_e, cx) => this.kill(cx), "danger")));
  }

  /**
   * The shepherd's own model (or effort) option, when its agent has one to pick.
   * @param {"model" | "effort"} key
   * @returns {ConfigOption | null}
   */
  picks(key) {
    const o = configOption(this.model.state.config, key);
    return o && o.type === "select" && o.options.length > 0 ? o : null;
  }

  /**
   * A header chip with the shepherd's current model (or effort); a click
   * opens the list of its values under the header.
   * @param {Theme} t
   * @param {"model" | "effort"} key
   */
  chip(t, key) {
    const option = this.picks(key);
    const label = option.options.find((v) => v.value === option.current)?.name ?? String(option.current);
    const open = this.configOpen === key;
    return h_flex()
      .id(`shepherd-config-${key}`)
      .h(18)
      .px(7)
      .gap(4)
      .flex_none()
      .max_w(140)
      .items_center()
      .rounded(9)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .text_size(10.5)
      .text_color(open ? t.foreground : t.muted)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover).text_color(t.foreground))
      .tooltip(`${option.name}: ${label}`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.configOpen = open ? null : key;
        cx.notify();
      })
      .child(div().min_w(0).truncate().child(label))
      .child(div().flex_none().text_size(8).child(open ? "▴" : "▾"));
  }

  /**
   * The values of the open chip's option, under the header; choosing one
   * sends `config.set` and closes the list, and so does Esc.
   * @param {Theme} t
   * @param {"model" | "effort"} key
   */
  configList(t, key) {
    const option = this.picks(key);
    /** @type {string | undefined} */
    let group;
    return v_flex()
      .id("shepherd-config-list")
      .flex_none()
      .max_h(230)
      .overflow_y_scrollbar()
      .px(6)
      .py(4)
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .px(6)
          .pb(2)
          .gap(6)
          .items_center()
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(option.name.toUpperCase()))
          .child(div().flex_1())
          .child(div().text_size(10.5).text_color(t.dim).child("esc")),
      )
      .children(
        option.options.flatMap((v) => {
          const row = h_flex()
            .id(`shepherd-config-${key}-${v.value}`)
            .h(22)
            .flex_none()
            .px(6)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .hover((h) => h.bg(t.hover))
            .on_click((_e, cx) => {
              this.configOpen = null;
              this.act(cx, option.name, async () => {
                // The bridge answers the full list: another option's values can change with this one.
                const r = /** @type {{ config?: ConfigOption[] }} */ (await this.request("config.set", { id: option.id, value: v.value }));
                if (Array.isArray(r?.config)) this.model.state.config = r.config;
              });
              cx.notify();
            })
            .child(div().w(12).flex_none().text_color(t.accent).child(v.value === option.current ? "✓" : ""))
            .child(div().flex_none().text_size(12).text_color(t.foreground).child(v.name ?? v.value))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(v.description ?? ""));
          // The agent's own grouping, as a heading where the group changes.
          if (v.group === group) return [row];
          group = v.group;
          return v.group ? [div().px(6).pt(4).pb(1).text_size(10.5).text_color(t.dim).child(v.group), row] : [row];
        }),
      );
  }

  /** @param {Theme} t */
  goal(t) {
    const { goal, latest } = this.model;
    return v_flex()
      .flex_none()
      .child(this.title(t, "Goal"))
      .child(
        div()
          .px(10)
          .text_color(goal ? t.foreground : t.dim)
          .child(goal ? cut(goal, GOAL_CHARS) : "No goal yet: say what to do below."),
      )
      .when(Boolean(latest), (el) =>
        el.child(
          h_flex()
            .px(10)
            .pt(3)
            .gap(6)
            .items_start()
            .text_size(11.5)
            .child(div().flex_none().text_color(t.dim).child("latest"))
            .child(div().flex_1().min_w(0).text_color(t.muted).child(cut(latest ?? "", LATEST_CHARS))),
        ),
      );
  }

  /**
   * One permission request with its option buttons.
   * @param {Theme} t
   * @param {string} id
   * @param {string} text
   * @param {PermissionOption[]} options
   * @param {(optionId: string, cx: Context) => void} answer
   */
  permission(t, id, text, options, answer) {
    return v_flex()
      .id(id)
      .gap(4)
      .child(div().text_size(11.5).text_color(t.foreground).child(text))
      .child(
        h_flex()
          .gap(4)
          .flex_wrap()
          .children(
            (options ?? []).map((o) =>
              this.button(`${id}-${o.optionId}`, o.name ?? o.kind ?? o.optionId, t, (_e, cx) => answer(o.optionId, cx), String(o.kind ?? "").startsWith("allow") ? "primary" : String(o.kind ?? "").startsWith("reject") ? "danger" : ""),
            ),
          ),
      );
  }

  /**
   * Who is waiting for the person: the shepherd's own requests, then every
   * blocked or failed member, every member a GSD cap holds and every member
   * whose task hc could not send.
   * @param {Theme} t
   * @param {Member[]} waiting
   */
  needs(t, waiting) {
    const own = this.model.state.pendingPermissions ?? [];
    /** @param {string} id */
    const card = (id) => v_flex().id(id).flex_none().mx(8).mb(4).px(8).py(6).gap(6).rounded(6).border_1().border_color(t.blocked).bg(t.surface);
    return v_flex()
      .flex_none()
      .child(this.title(t, "Needs you", String(own.length + waiting.length)))
      .children(own.map((r) => card(`shepherd-own-${r.requestId}`).child(this.permission(t, `shepherd-own-${r.requestId}-p`, r.toolCall?.title ?? "The shepherd wants to run a tool.", r.options, (optionId, cx) => this.answerOwn(r.requestId, optionId, cx)))))
      .children(
        waiting.map((m) => {
          const kind = all().find((k) => k.address === m.terminal)?.report?.kind ?? this.lastBlocked(m.terminal)?.blocked;
          const perms = this.permsOf(m);
          return card(`shepherd-need-${m.terminal}`)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(this.dot(t, m.status))
                .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(t.muted).child(m.agent))
                .child(div().flex_none().max_w(140).truncate().text_color(t.foreground).child(m.name ?? m.terminal))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .text_color(m.status === "error" ? t.ansi1 : t.blocked)
                    .child(
                      m.status === "error"
                        ? `error${m.msg ? `: ${m.msg}` : ""}`
                        : m.status === "blocked"
                          ? [`blocked${kind ? `: ${kind}` : ""}`, perms.length ? "" : m.msg].filter(Boolean).join(" · ")
                          : m.held
                            ? `held: ${m.held.rule} · ${m.held.reason}`
                            : "task not sent: it may be showing a dialog",
                    ),
                )
                .child(this.button(`shepherd-need-open-${m.terminal}`, "Open", t, () => run("terminal.peek", { terminal: m.terminal }))),
            )
            .children((this.phase === "connected" ? perms : []).map((r) => this.permission(t, `shepherd-need-${m.terminal}-${r.requestId}`, r.title, r.options, (optionId, cx) => this.answerMember(m, r.requestId, optionId, cx))));
        }),
      );
  }

  /**
   * The members, each followed by the terminals started under it: those are
   * not the shepherd's to watch, but they are part of what it set going.
   * @returns {Row[]}
   */
  rows() {
    const live = all().filter((k) => k.state === "live");
    const members = this.model.shepherd.members;
    const taken = new Set([this.address, ...members.map((m) => m.terminal)]);
    /** @type {Row[]} */
    const rows = [];
    /**
     * @param {string} parent
     * @param {number} depth
     */
    const under = (parent, depth) => {
      for (const k of live) {
        if (k.parent !== parent || taken.has(k.address)) continue;
        taken.add(k.address);
        rows.push({ terminal: k.address, name: nameOf(k), agent: agentOf(k), bridge: isBridge(k), via: null, status: k.status ?? null, msg: k.report?.msg ?? null, turn: Number(k.turn) || 0, depth });
        under(k.address, depth + 1);
      }
    };
    for (const m of members) {
      rows.push({ terminal: m.terminal, name: m.name ?? m.terminal, agent: m.agent, bridge: m.kind === "bridge", via: m.via, status: m.status, msg: m.msg, turn: m.turn, depth: 0 });
      under(m.terminal, 1);
    }
    return rows;
  }

  /**
   * @param {Theme} t
   * @param {Row} r
   */
  member(t, r) {
    const own = r.via !== null;
    return h_flex()
      .id(`shepherd-member-${r.terminal}`)
      .h(24)
      .flex_none()
      .mx(4)
      .px(6)
      .pl(6 + r.depth * INDENT)
      .gap(6)
      .items_center()
      .rounded(6)
      .hover((h) => h.bg(t.hover))
      .child(this.dot(t, r.status))
      .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(own ? t.muted : t.dim).child(r.agent))
      .child(div().flex_none().max_w(160).truncate().text_color(own ? t.foreground : t.muted).child(r.name))
      .when(r.via === "adopted", (el) => el.child(div().flex_none().px(5).h(16).rounded(4).bg(`${t.accent}26`).text_size(10).text_color(t.accent).flex().items_center().child("adopted")))
      .when(r.via === "child", (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child("child")))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(r.msg ?? ""))
      .when(r.turn > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${r.turn}`)))
      .child(this.button(`shepherd-open-${r.terminal}`, "Open", t, () => this.openMember(r)))
      .when(r.via === "adopted", (el) => el.child(this.button(`shepherd-release-${r.terminal}`, "Release", t, (_e, cx) => this.release(r.terminal, cx))));
  }

  /**
   * @param {Theme} t
   * @param {ShepherdEvent} e
   */
  event(t, e) {
    const open = this.open.has(e.id);
    const color = e.type === "done" ? t.done : e.type === "blocked" || e.task ? t.blocked : e.type === "error" ? t.ansi1 : t.muted;
    const where = e.dropped ? "dropped" : e.batch === null ? (e.handled ? "note" : "held") : `#${e.batch}`;
    const lines = String(e.reply ?? "")
      .replace(/\n+$/, "")
      .split("\n");
    const hasReply = lines.length > 0 && lines[0] !== "";
    return v_flex()
      .id(`shepherd-event-${e.id}`)
      .flex_none()
      .mx(4)
      .px(6)
      .rounded(6)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover))
      .on_click((_e, cx) => {
        open ? this.open.delete(e.id) : this.open.add(e.id);
        cx.notify();
      })
      .child(
        h_flex()
          .h(22)
          .gap(6)
          .items_center()
          .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(clock(e.at)))
          .child(div().w(46).flex_none().text_size(11).font_semibold().text_color(color).child(e.type))
          .child(div().flex_none().max_w(130).truncate().text_color(t.foreground).child(e.name ?? e.terminal))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(summary(e)))
          .child(div().flex_none().text_size(10.5).text_color(e.dropped ? t.blocked : t.dim).child(where)),
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .pl(16)
            .pb(6)
            .gap(3)
            .text_size(11.5)
            .child(div().text_color(t.dim).child([e.terminal, e.agent, e.kind, e.via, e.turn ? `turn ${e.turn}` : "", e.truncated ? "reply cut to its last 4000 characters" : ""].filter(Boolean).join(" · ")))
            .when(Boolean(e.msg), (el) => el.child(div().text_color(t.muted).child(e.msg)))
            .when(Boolean(e.handled), (el) => el.child(div().text_color(t.done).child(`golden: ${e.handled}`)))
            .when(Boolean(e.enrichError), (el) => el.child(div().text_color(t.ansi1).child(`details failed: ${e.enrichError}`)))
            .children((e.permissions ?? []).map((r) => div().text_color(t.blocked).child(`${r.title} (${(r.options ?? []).map((o) => o.name).join(", ")})`)))
            .when(hasReply, (el) =>
              el.child(
                v_flex()
                  .px(8)
                  .py(5)
                  .rounded(6)
                  .bg(t.surface)
                  .font_family(/** @type {string} */ (settings().font_family) ?? "JetBrains Mono")
                  .text_size(11)
                  .text_color(t.muted)
                  // The end of a reply says the most: a TUI member's is the tail of its screen.
                  .when(lines.length > REPLY_LINES, (el) => el.child(div().text_color(t.dim).child(`… ${lines.length - REPLY_LINES} earlier lines`)))
                  .children(lines.slice(-REPLY_LINES).map((l) => div().truncate().child(l || " "))),
              ),
            ),
        ),
      );
  }

  /** @param {Theme} t */
  composer(t) {
    return h_flex()
      .flex_none()
      .p(8)
      .gap(8)
      .items_end()
      .border_t(1)
      .border_color(t.border)
      .child(
        div()
          .id("shepherd-input")
          .flex_1()
          .min_w(0)
          .min_h(28)
          .px(10)
          .py(3)
          .flex()
          .items_center()
          .rounded(7)
          .border_1()
          .border_color(this.typing ? t.accent : t.input)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Textarea.new(/** @type {import("gpui-base").TextareaState} */ (this.input)).w_full().text_size(12.5).text_color(t.foreground)),
      )
      .child(this.button("shepherd-send", "Send", t, (_e, cx) => this.submit(cx), "primary"));
  }

  /**
   * Nothing attached: the picker when there are several shepherds, else how to start one.
   * @param {Theme} t
   * @param {Terminal[]} shepherds
   */
  picker(t, shepherds) {
    if (!shepherds.length) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .p(14)
        .gap(10)
        .items_start()
        .child(div().text_color(t.foreground).child("No shepherd is running."))
        .child(div().text_size(11.5).text_color(t.dim).child("A shepherd is an agent that runs other agents toward a goal. Start one from the spawn dialog, or run `herdr-swarm spawn <agent> --shepherd --task \"<goal>\"` in a terminal."))
        .child(this.button("shepherd-start", "Start shepherd", t, () => openOverlay({ mod: "acp-new", kind: "dialog", width: 520, height: 560, props: { shepherd: true } }), "primary"));
    }
    return v_flex()
      .id("shepherd-picker")
      .flex_1()
      .min_h(0)
      .py(4)
      .overflow_y_scrollbar()
      .child(this.title(t, "Shepherds", String(shepherds.length)))
      .children(
        shepherds.map((k) =>
          h_flex()
            .id(`shepherd-pick-${k.address}`)
            .h(26)
            .flex_none()
            .mx(4)
            .px(6)
            .gap(6)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .hover((h) => h.bg(t.hover))
            .on_click((_e, cx) => {
              this.picked = k.address;
              cx.notify();
            })
            .child(this.dot(t, k.status ?? null))
            .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(t.muted).child(agentOf(k)))
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(nameOf(k)))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(k.address)),
        ),
      );
  }

  // ---- the Adopt popup ----------------------------------------------------------

  /**
   * Live agents of this machine the shepherd could take: not itself, not a
   * shepherd, not already its member. One that belongs to another live
   * shepherd, by its label or as its child, is listed but cannot be taken; a
   * label naming a shepherd that is gone counts for nothing.
   * @returns {{ t: Terminal, with: string | null }[]}
   */
  candidates() {
    const live = all().filter((k) => k.state === "live");
    const shepherds = new Set(live.filter(isShepherd).map((k) => k.address));
    const q = this.filter;
    /** @param {string} a */
    const originOf = (a) => live.find((k) => k.address === a)?.labels?.["herdr.swarm.origin"];
    return live
      .filter((k) => k.address !== this.adopting && !shepherds.has(k.address) && (isBridge(k) || Boolean(k.status)))
      .map((k) => ({ t: k, label: labelShepherd(k.labels?.["herdr.swarm.shepherd"], k.address, originOf) }))
      .map(({ t, label }) => ({ t, with: label && shepherds.has(label) ? label : t.parent && shepherds.has(t.parent) ? t.parent : null }))
      .filter(({ t, with: owner }) => t.parent !== this.adopting && owner !== this.adopting)
      .filter(({ t }) => !q || `${agentOf(t)} ${nameOf(t)} ${t.address}`.toLowerCase().includes(q));
  }

  /**
   * @param {Terminal} k
   * @param {Context} cx
   */
  adopt(k, cx) {
    const shepherd = this.adopting;
    cx.spawn(async (cx) => {
      try {
        await this.bridgeCall(shepherd, "shepherd.adopt", { terminal: k.address });
        closeOverlay(props()?.overlay);
      } catch (e) {
        this.error = String(/** @type {Thrown} */ (e)?.message ?? e);
      }
      cx.notify();
    });
  }

  /** @param {Theme} t */
  adoptView(t) {
    const list = this.candidates();
    return v_flex()
      .id("root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .min_h(0)
      .p(10)
      .gap(8)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(12.5)
      .child(h_flex().items_center().child(div().flex_1().font_semibold().child(`Adopt into ${this.adopting}`)).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(
        div()
          .id("shepherd-filter")
          .h(26)
          .flex_none()
          .px(8)
          .flex()
          .items_center()
          .rounded(6)
          .border_1()
          .border_color(this.typing ? t.accent : t.input)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(/** @type {import("gpui-base").InputState} */ (this.input)).h_full().w_full().text_size(12).text_color(t.foreground)),
      )
      .when(Boolean(this.error), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.ansi1).child(this.error)))
      .when(!list.length, (el) => el.child(div().px(4).text_size(11.5).text_color(t.dim).child(this.filter ? "No agent matches." : "No other agent is running.")))
      .child(
        v_flex()
          .id("shepherd-candidates")
          .flex_1()
          .min_h(0)
          .gap(1)
          .overflow_y_scrollbar()
          .children(
            list.map(({ t: k, with: owner }) =>
              h_flex()
                .id(`shepherd-candidate-${k.address}`)
                .h(26)
                .flex_none()
                .px(6)
                .gap(6)
                .items_center()
                .rounded(6)
                .when(!owner, (el) => el.cursor_pointer().hover((h) => h.bg(t.hover)).on_click((_e, cx) => this.adopt(k, cx)))
                .child(this.dot(t, k.status ?? null))
                .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(t.muted).child(agentOf(k)))
                .child(div().flex_1().min_w(0).truncate().text_color(owner ? t.dim : t.foreground).child(nameOf(k)))
                .child(div().flex_none().text_size(11).text_color(t.dim).child(owner ? `with ${owner}` : k.address)),
            ),
          ),
      );
  }

  /** @param {Context} cx */
  render(cx) {
    const t = /** @type {Theme} */ (theme());
    if (this.adopting) return this.adoptView(t);
    const shepherds = all().filter(isShepherd);
    const target = this.target(shepherds);
    if (target !== this.address) this.attach(target, cx);
    const s = this.model.state;
    const sh = this.model.shepherd;
    const term = this.term();
    const ended = this.phase === "ended" || this.model.ended || (Boolean(term) && term.state !== "live");
    const st = ended ? "ended" : this.phase === "connected" ? (s.status?.state ?? "idle") : "idle";
    const trouble = this.error || s.error || (this.model.exit ? `bridge exited: ${this.model.exit.reason ?? this.model.exit.code}` : null);
    const waiting = ended ? [] : sh.members.filter((m) => m.status === "blocked" || m.status === "error" || Boolean(m.held) || m.task === "not sent");
    const needs = !ended && (waiting.length > 0 || s.pendingPermissions?.length > 0);
    const rows = ended ? [] : this.rows();
    const events = [...sh.events].reverse();
    const root = v_flex()
      .id("root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_color(t.foreground)
      .text_size(12.5);
    if (!this.address) {
      return root.child(h_flex().h(36).flex_none().px(10).items_center().border_b(1).border_color(t.border).child(div().font_semibold().child("Shepherd"))).child(this.picker(t, shepherds));
    }
    return root
      .child(this.header(t, st, ended, !props()?.terminal && (ended || shepherds.some((k) => k.address !== this.address))))
      .when(!ended && this.phase === "connected" && Boolean(this.configOpen) && Boolean(this.picks(this.configOpen)), (el) => el.child(this.configList(t, this.configOpen)))
      .when(Boolean(trouble), (el) => el.child(div().flex_none().px(10).py(4).text_size(11.5).bg(`${t.ansi1}22`).text_color(t.ansi1).truncate().child(trouble)))
      .child(
        v_flex()
          .id("shepherd-body")
          .flex_1()
          .min_h(0)
          .pb(6)
          .overflow_y_scrollbar()
          .child(this.goal(t))
          .when(needs, (el) => el.child(this.needs(t, waiting)))
          .child(this.title(t, "Members", String(sh.members.length)))
          .when(!rows.length, (el) => el.child(div().px(10).text_size(11.5).text_color(t.dim).child(ended ? "This shepherd has ended." : "None yet. The shepherd starts its own; Adopt hands it one that is already running.")))
          .children(rows.map((r) => this.member(t, r)))
          .child(this.title(t, "Events", events.length ? String(events.length) : ""))
          .when(!events.length, (el) => el.child(div().px(10).text_size(11.5).text_color(t.dim).child("Nothing has happened yet.")))
          .children(events.map((e) => this.event(t, e))),
      )
      .when(!ended, (el) => el.child(this.composer(t)));
  }
}
