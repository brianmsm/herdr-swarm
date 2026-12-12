// The agent pane: the transcript, tool cards, plan, permission requests and a
// prompt box over one `herdr-swarm run` bridge (docs/bridge-protocol.md).
//
// Props, one of:
//   { terminal: "t9" }                      attach to the bridge in that terminal
//                                           ("lab/t9": on that machine, through a tunnel)
//   { spawn: { agent, task?, permissions?: "bypass" | "parent", cwd?, shepherd?, model?, effort? } }
//                                           start a bridge in this tab, then attach;
//                                           `shepherd: true` starts it with --shepherd,
//                                           `model` and `effort` with --model and --effort
//
// The bridge's terminal is adopted by Herdr (labels herdr.space/herdr.tab) and
// gets its own pane beside this one; its pane closes when the bridge exits.
//
// In a space on another machine the bridge starts there (`hc run --on`). Its
// socket is on that machine's loopback, so the pane starts `herdr-swarm
// tunnel <machine>/tX` in a terminal here and connects through it: the port
// in that terminal's `herdr.swarm.tunnel.port` label, the token in its token
// file. `this.address` stays the bridge's; `this.tunnel` is the tunnel's.
// A machine no tunnel can reach (hc gets there through a command, not ssh) is
// refused before the agent starts. The pane ends only a tunnel it started
// (`tunnelOwn`, kept in its record); one it found is somebody else's.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView, EditorState, Editor, Popover, Scrollbar, ScrollHandle } from "gpui-base";
import { terminals, focused, panes, spaces, theme, props, hc, exec, home, readTextFile, shared, setShared, nextCommand, settings, run } from "herdr";
import { Connection, Model, textOf, diffLines, eventSummary, configOption, hcTrouble, noTunnel } from "./bridge.js";
import { historyWindow, historyStep, historyEdge, nearHistoryEdge, historyReveal, briefTitle, detailPages, detailSlice, LARGE_MESSAGE } from "./history.js";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {import("gpui-kit").AsyncContext} AsyncContext */
/** @typedef {import("gpui-kit").KeyEvent} KeyEvent */
/** @typedef {import("./bridge.js").State} State */
/** @typedef {import("./bridge.js").Bridge} Bridge */
/** @typedef {import("./bridge.js").Hello} Hello */
/** @typedef {import("./bridge.js").Item} Item */
/** @typedef {import("./bridge.js").ToolItem} ToolItem */
/** @typedef {import("./bridge.js").ToolKind} ToolKind */
/** @typedef {import("./bridge.js").ToolCall} ToolCall */
/** @typedef {import("./bridge.js").ToolCallUpdate} ToolCallUpdate */
/** @typedef {import("./bridge.js").ContentItem} ContentItem */
/** @typedef {import("./bridge.js").DiffItem} DiffItem */
/** @typedef {import("./bridge.js").TerminalItem} TerminalItem */
/** @typedef {import("./bridge.js").PlanEntry} PlanEntry */
/** @typedef {import("./bridge.js").AvailableCommand} AvailableCommand */
/** @typedef {import("./bridge.js").PermissionRequest} PermissionRequest */
/** @typedef {import("./bridge.js").ConfigOption} ConfigOption */
/** Theme colours are hex, which the colour setters want; `theme()` only says `string`. */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** A row of `terminals()` (`hc ls --json`'s record, src/hc.ts `HcTerminal`): what the pane reads. */
/** @typedef {{ address: string, state?: string, labels?: Record<string, string> }} Terminal */
/** `props().spawn`: the bridge to start. */
/** @typedef {{ agent: string, task?: string, permissions?: "bypass" | "parent", cwd?: string, shepherd?: boolean, model?: string, effort?: string, resume?: string, additionalDirectories?: string[] }} SpawnSpec */
/** @typedef {{ terminal?: string, spawn?: SpawnSpec }} Props */
/** This copy's record in localStorage (`mine()`). */
/** @typedef {{ space?: string, tab?: string, address?: string | null, closed?: boolean, tunnel?: string | null, tunnelOwn?: boolean }} Mine */
/** @typedef {"starting" | "spawning" | "waiting" | "connecting" | "reconnecting" | "connected" | "ended" | "error"} Phase */
/** A line of the transcript. */
/** @typedef {{ key: string, kind: "item", item: Item } | { key: string, kind: "plan", turn: number } | { key: string, kind: "working" }} Row */
/** What a `catch` holds: an Error, or whatever was thrown. */
/** @typedef {{ message?: string }} Thrown */

// Where bridges write their tokens: ~/.herdr/swarm/<terminal>.token.
/** @param {string} h */
const TOKENS = (h) => `${h}/.herdr/swarm`;
// The mock bridge, for `spawn.agent === "mock"` (development only): in the
// repo, whose path `script/install` records in ~/.herdr/swarm/repo (this
// folder is a copy, so it cannot tell where the repo is).
const MOCK = "tools/mock-bridge.mjs";
/** @param {string} h */
const REPO = (h) => `${TOKENS(h)}/repo`;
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
/** @type {Record<ToolKind, string>} */
const GLYPH = { read: "≡", edit: "✎", delete: "✕", move: "→", search: "⌕", execute: "$", think: "∴", fetch: "⇣", switch_mode: "⇄", other: "•" };
/** @type {Record<PlanEntry["status"], string>} */
const PLAN_MARK = { completed: "✓", in_progress: "◐", pending: "○" };
/** @type {Record<string, string>} */
const WORD = { working: "working", blocked: "needs you", done: "done", idle: "idle", error: "error" };
// An event card opened shows this many lines of the prompt at most.
const EVENT_LINES = 200;
// How long a tunnel just started may be missing from terminals() before it counts as gone.
const TUNNEL_SHOWS_MS = 10000;
// This many tunnels in a row that ended under a live bridge, and the pane stops starting them.
const TUNNEL_TRIES = 3;
// How often the pane looks for a tunnel's port label while the tunnel starts.
const TUNNEL_POLL_MS = 500;
/**
 * "~" and "~/x" as a home folder: this computer's, or the machine's.
 * @param {string | null | undefined} path
 * @param {string} at
 */
const expand = (path, at) => String(path ?? "").replace(/^~(?=\/|$)/, at);
/**
 * The machine of "lab/t9" or "lab/<space id>"; null for an id of this computer.
 * @param {string | null | undefined} id
 * @returns {string | null}
 */
const machineOf = (id) => {
  const text = String(id ?? "");
  const slash = text.indexOf("/");
  return slash > 0 ? text.slice(0, slash) : null;
};
/**
 * A space or tab id as labels on its machine carry it: without the "<machine>/" prefix.
 * @param {string} id
 * @param {string | null} machine
 */
const bare = (id, machine) => (machine && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id);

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

export default class Acp extends View {
  /**
   * @param {import("gpui-shell").Props | undefined} _props
   * @param {AsyncContext} cx
   */
  init(_props, cx) {
    this.model = new Model();
    this.scroll = ScrollHandle.new();
    /** @type {boolean} */
    this.follow = true; // keep the end of the transcript in view; scrolling back stops it
    /** @type {string|null} */
    this.historyAnchor = null; // last row of the reader's frozen window
    /** @type {"start"|"end"|null} */
    this.historyJump = null;
    /** @type {string|null} */
    this.historyReveal = null;
    /** @type {Map<string,number>} */
    this.historyHeights = new Map();
    /** @type {import("gpui-kit").Task|null} */
    this.historyCheck = null;
    /** @type {"earlier"|"later"|null} */
    this.historyDirection = null;
    this.historyRevision = 0;
    this.historySettling = false;
    /** @type {Connection | null} */
    this.conn = null;
    /** @type {Bridge | null} */
    this.bridge = null;
    /** @type {Phase} */
    this.phase = "starting";
    /** @type {string | null} */
    this.error = null; // the pane's own trouble; the bridge's is model.state.error
    /** @type {string | null} */
    this.address = props()?.terminal ?? null;
    /** @type {string | null} */
    this.tunnel = null; // a remote bridge: the terminal here that runs `herdr-swarm tunnel`
    this.tunnelAt = 0; // when this pane started it
    this.tunnelOwn = false; // this pane started it, now or before a reload: Close and Restart end it
    /** @type {Set<string>} */
    this.tunnelDead = new Set(); // terminals that carry a tunnel's labels and no tunnel: never adopted
    this.tunnelFails = 0; // tunnels in a row that ended under a live bridge
    this.tunnelStarting = false;
    /** @type {string | null} */
    this.agent = props()?.spawn?.agent ?? null;
    /** @type {string | null} */
    this.spawnKey = null;
    /** @type {Set<string>} */
    this.open = new Set(); // thought items and event cards shown in full
    /** @type {{key:string, kind:"tool"|"message", id?:string, section:"command"|"output"|"diff"|"message", page:number, text:string, editor:EditorState} | null} */
    this.detail = null; // only the selected detail has a retained editor
    /** @type {string|null} */
    this.detailCopied = null;
    /** @type {boolean} */
    this.modeOpen = false;
    /** @type {"model" | "effort" | null} */
    this.configOpen = null; // the header chip whose list of values is open
    this.pick = 0; // the highlighted slash command
    this.text = "";
    this.typing = false;
    this.closing = false;
    this.spawning = false; // a bridge is being started: a restart is not taken
    this.gen = 0; // bumps on restart and close so an older connect loop stops
    this.size = { width: 0, height: 0 };
    this.handle = cx.focus_handle();
    this.input = TextareaState.new({ placeholder: "Message the agent…  ( / for commands, Shift+Enter for a new line )", rows: 1 });
    this.input.set_auto_grow(1, 10);
    this.input.on("change", (_e, cx) => {
      this.text = this.input.value();
      this.pick = 0;
      cx.notify();
    });
    this.input.on("submit", (e, cx) => {
      if (e.shift) return;
      unbreak(this.input);
      this.submit(cx);
    });
    this.input.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.input.focus();
        else if (c === "cancel") this.send("cancel", {}, cx);
        else if (c === "close") this.closeBridge(cx);
        else if (c === "restart" && props()?.spawn) this.restart(cx);
        cx.notify();
      }
    });
    cx.spawn(async (cx) => this.start(cx));
  }

  async close() {
    this.closing = true;
    this.gen++;
    this.poll?.cancel();
    this.conn?.close("pane closed");
    this.releaseDetail();
    this.cancelHistoryCheck();
    this.scroll.release();
  }

  /** @returns {Terminal | null} */
  term() {
    return this.address ? /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals())).find((k) => k.address === this.address) : null;
  }

  // ---- getting to a bridge --------------------------------------------------

  /** @param {AsyncContext} cx */
  async start(cx) {
    /** @type {Props} */
    const p = props() ?? {};
    try {
      // A restart waits for this: one asked for meanwhile would spawn a second bridge.
      if (!this.address && p.spawn) {
        this.spawning = true;
        this.address = await this.spawn(p.spawn, cx).finally(() => (this.spawning = false));
      }
      if (!this.address) throw new Error("Nothing to show: give props { terminal } or { spawn }.");
      // A pane attached with { terminal } has a record only for its tunnel.
      const mine = this.mine();
      if (!this.tunnel && mine?.tunnel && mine.address === this.address) {
        this.tunnel = mine.tunnel;
        this.tunnelOwn = mine.tunnelOwn === true;
      }
    } catch (e) {
      this.phase = "error";
      this.error = String(/** @type {Thrown} */ (e)?.message ?? e);
      cx.notify();
      return;
    }
    // Closed while the bridge was being started: Close had nothing to end then. It is ended
    // now, and remembered as closed, so the pane does not sit beside a bridge it gave up.
    if (this.closing) {
      const address = this.address;
      const mine = this.mine();
      if (mine?.tab) this.remember({ ...mine, address, closed: true });
      if (address) await hc(["kill", address]);
      await this.endTunnel();
      this.phase = "ended";
      return cx.notify();
    }
    if (this.phase === "ended") return cx.notify();
    this.phase = "waiting";
    cx.notify();
    // A bridge on another machine: its tunnel starts now and waits for the port itself.
    // What goes wrong here is met again, and shown, by the connect loop.
    if (machineOf(this.address) && (this.term()?.state ?? "live") === "live") await this.ensureTunnel().catch(() => {});
    // The port label appears a moment after the terminal starts.
    let ticks = 0;
    // Each start ends its own timer, whatever `this.poll` holds by then.
    const poll = (this.poll = cx.timer.every(500, (cx) => {
      const t = this.term();
      if (!t) {
        if (++ticks < 40) return;
        poll.cancel();
        this.phase = "error";
        this.error = `Terminal ${this.address} is not there.`;
        return cx.notify();
      }
      if (t.state !== "live") {
        poll.cancel();
        this.phase = "ended";
        return cx.notify();
      }
      if (!Number(t.labels?.["herdr.swarm.port"])) return;
      poll.cancel();
      if (this.poll === poll) this.poll = null;
      cx.spawn(async (cx) => this.connectLoop(cx));
    }));
  }

  /**
   * This copy's own tab and bridge, kept in its localStorage so a reload or a
   * restart re-attaches instead of spawning again (shared("acp:<tab>") says
   * the same for other mods).
   * @returns {Mine | null}
   */
  mine() {
    try {
      // JSON.parse: what remember() wrote.
      return JSON.parse(localStorage.getItem("acp") ?? "null");
    } catch {
      return null;
    }
  }

  /** @param {Mine} record */
  remember(record) {
    localStorage.setItem("acp", JSON.stringify(record));
    if (record.tab) setShared(`acp:${record.tab}`, { address: record.address ?? null, closed: Boolean(record.closed) });
  }

  /**
   * A fresh copy shows in its own tab, but right after tab.new focused() can
   * still name the previous tab for a moment: wait for a focused acp pane.
   * @param {AsyncContext} cx
   * @returns {Promise<{ space: string, tab: string }>}
   */
  async ownTab(cx) {
    await cx.sleep(150);
    for (let i = 0; i < 20; i++) {
      const f = focused();
      const pane = panes().find((p) => p.mod === "acp" && p.focused && !shared(`acp:${p.tab}`));
      if (pane && f?.tab === pane.tab) return { space: f.space, tab: pane.tab };
      await cx.sleep(100);
    }
    const f = focused();
    return { space: f?.space ?? "", tab: f?.tab ?? "" };
  }

  /**
   * @param {SpawnSpec} spec
   * @param {AsyncContext} cx
   * @returns {Promise<string | null>} the bridge's terminal
   */
  async spawn(spec, cx) {
    const mine = this.mine();
    if (mine?.tab) this.spawnKey = `acp:${mine.tab}`;
    if (mine?.tunnel) {
      this.tunnel = mine.tunnel;
      this.tunnelOwn = mine.tunnelOwn === true;
    }
    if (mine?.closed) {
      this.address = mine.address ?? null;
      this.phase = "ended";
      return this.address;
    }
    if (mine?.address) {
      const t = /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals())).find((k) => k.address === mine.address);
      if (t?.state === "live") return mine.address;
      // Its bridge is gone: say so; Restart is the only way to spawn again.
      this.address = mine.address;
      this.phase = "ended";
      return this.address;
    }
    const { space, tab } = mine?.tab ? { space: mine.space, tab: mine.tab } : await this.ownTab(cx);
    if (!space || !tab) throw new Error("No focused tab to start the agent in.");
    // The machine the space lives on (null: this computer); the bridge runs there.
    const machine = spaces().find((s) => s.id === space)?.machine ?? machineOf(space);
    // The mock is a file of the repo on this computer; another machine has none to run.
    if (machine && spec.agent === "mock") throw new Error(`The mock runs on this computer only, and this space is on ${machine}: pick an agent, or open the dialog from a space here.`);
    this.spawnKey = `acp:${tab}`;
    this.phase = "spawning";
    cx.notify();
    // The pane could not reach a bridge there, and an agent it cannot show would work unattended.
    if (machine) {
      const no = await this.noTunnelTo(machine);
      if (no) throw new Error(`${no}. The agent was not started: this pane could not reach it.`);
    }
    const on = machine ? { on: machine } : undefined;
    const typed = spec.cwd || panes().find((p) => p.tab === tab && p.cwd)?.cwd;
    // The machine's home is asked for only when the folder needs it.
    const cwd = machine ? (typed && !/^~(?=\/|$)/.test(typed) ? typed : expand(typed || "~", await this.homeOn(machine))) : expand(typed || home(), home());
    // A folder typed into the dialog that is not there yet is made: hc reports
    // a missing folder as `cannot start "herdr-swarm"`, which names the wrong thing.
    if (spec.cwd) {
      const made = await exec("mkdir", ["-p", cwd], on);
      if (made.code !== 0) throw new Error(`Cannot use folder ${cwd}${machine ? ` on ${machine}` : ""}: ${(made.stderr || "mkdir failed").trim()}`);
    }
    const mode = spec.permissions === "parent" ? "parent" : "bypass";
    // `--flag=value`: a task that starts with "-" must not look like a flag.
    const task = typeof spec.task === "string" && spec.task.trim() ? [`--task=${spec.task}`] : [];
    const repo = spec.agent === "mock" ? (await readTextFile(REPO(home())))?.trim() : null;
    if (spec.agent === "mock" && !repo) throw new Error(`The mock needs the herdr-swarm repo, and ${REPO("~")} does not name it: run script/install in the repo.`);
    // The mock takes the flag too, so the event card and the console can be tried without an agent.
    const shepherd = spec.shepherd === true ? ["--shepherd"] : [];
    // Nothing passed: the agent's own default.
    const picked = [...(spec.model ? [`--model=${spec.model}`] : []), ...(spec.effort ? [`--effort=${spec.effort}`] : [])];
    const resume = spec.resume ? [`--resume=${spec.resume}`, ...(spec.additionalDirectories ?? []).map(d => `--additional-directory=${d}`)] : [];
    const cmd =
      spec.agent === "mock"
        ? ["zsh", "-lic", 'exec node "$@"', "zsh", `${repo}/${MOCK}`, `--permissions=${mode}`, ...picked, ...shepherd, ...task]
        : ["herdr-swarm", "run", spec.agent, `--permissions=${mode}`, ...picked, ...shepherd, ...resume, ...task];
    // Labels on a machine carry that machine's own ids; the address comes back as `<machine>/tX`.
    const r = await hc(["run", ...(machine ? ["--on", machine] : []), "--bg", "--json", "--label", `herdr.space=${bare(space, machine)}`, "--label", `herdr.tab=${bare(tab, machine)}`, `--cwd=${cwd}`, "--", ...cmd]);
    if (r.code !== 0) throw new Error(hcTrouble(r.stderr || r.stdout));
    const address = /** @type {{ address?: string }} */ (JSON.parse(r.stdout)).address;
    if (!address) throw new Error(`hc run gave no address: ${r.stdout.trim()}`);
    this.remember({ space, tab, address });
    // A fresh agent: the person came here to type.
    this.input.focus();
    return address;
  }

  /**
   * The home folder on a machine.
   * @param {string} machine
   * @returns {Promise<string>}
   */
  async homeOn(machine) {
    const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine });
    const there = r.code === 0 ? r.stdout.trim() : "";
    if (!there) throw new Error(`Cannot find the home folder on ${machine}: ${(r.stderr || `sh exited ${r.code}`).trim()}`);
    return there;
  }

  // ---- the tunnel to a bridge on another machine ---------------------------

  /**
   * Why no tunnel can reach `machine`, as `herdr-swarm tunnel` would say it; null when one can.
   * @param {string} machine
   * @returns {Promise<string | null>}
   */
  async noTunnelTo(machine) {
    const r = await hc(["machine", "ls", "--json"]);
    if (r.code !== 0) return `hc machine ls failed (${hcTrouble(r.stderr || r.stdout)}): no tunnel to ${machine}`;
    try {
      // JSON.parse: `{ machines: [{ name, target, via }] }`.
      return noTunnel(machine, JSON.parse(r.stdout));
    } catch {
      return `hc machine ls --json printed no JSON: no tunnel to ${machine}`;
    }
  }

  /**
   * The live tunnel terminal to this pane's bridge, or null while one starts
   * (it is started here when there is none). Throws once TUNNEL_TRIES
   * tunnels in a row have ended under a live bridge, with what the last one
   * printed: a machine reached through a command, an ssh that cannot log in.
   * @returns {Promise<Terminal | null>}
   */
  async ensureTunnel() {
    const list = /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals()));
    /** @type {Terminal | null} */
    let t = this.tunnel ? (list.find((k) => k.address === this.tunnel) ?? null) : null;
    // Just started: terminals() has not caught up.
    if (this.tunnel && !t && Date.now() - this.tunnelAt < TUNNEL_SHOWS_MS) return null;
    const gone = t && t.state !== "live" ? t : null;
    if (gone) t = null;
    // A remembered address that now names some other terminal (the core started again),
    // or a terminal whose tunnel ended and left it (a shell: the tunnel took its labels off).
    if (t && !this.tunnelAt && t.labels?.["herdr.swarm.tunnel"] !== this.address) t = null;
    if (t && this.tunnelDead.has(t.address)) t = null;
    // Another pane's tunnel to the same bridge, a person's, or this pane's from before a reload.
    // One with no port label yet is no tunnel yet; one found dead is not taken again.
    if (!t) t = list.find((k) => k.state === "live" && k.labels?.["herdr.swarm.tunnel"] === this.address && Number(k.labels?.["herdr.swarm.tunnel.port"]) > 0 && !this.tunnelDead.has(k.address)) ?? null;
    if (t) {
      // Found, not started: it is not this pane's to end.
      if (this.tunnel !== t.address) this.keepTunnel(t.address, false);
      return t;
    }
    if (this.tunnelStarting) return null;
    if (gone && this.tunnel === gone.address && ++this.tunnelFails >= TUNNEL_TRIES) throw new Error(await this.tunnelTrouble(gone.address));
    this.tunnelStarting = true;
    try {
      const r = await hc(["run", "--bg", "--json", "--", "herdr-swarm", "tunnel", String(this.address)]);
      if (r.code !== 0) throw new Error(`tunnel: ${hcTrouble(r.stderr || r.stdout)}`);
      const address = /** @type {{ address?: string }} */ (JSON.parse(r.stdout)).address;
      if (!address) throw new Error(`hc run gave no address for the tunnel: ${r.stdout.trim()}`);
      this.tunnelAt = Date.now();
      this.keepTunnel(address, true);
    } finally {
      this.tunnelStarting = false;
    }
    return null;
  }

  /**
   * Remember the tunnel with the bridge, and whether this pane started it, so
   * a reload finds it again and still knows whose it is.
   * @param {string} address
   * @param {boolean} own
   */
  keepTunnel(address, own) {
    this.tunnel = address;
    this.tunnelOwn = own;
    const mine = this.mine();
    if (mine?.tab && mine.address === this.address) this.remember({ ...mine, tunnel: address, tunnelOwn: own });
    // A pane attached with { terminal } has no tab to remember: a record for the tunnel alone.
    else if (!mine?.tab && !props()?.spawn) this.remember({ address: this.address, tunnel: address, tunnelOwn: own });
  }

  /**
   * A terminal with a tunnel's labels whose port is closed or whose token is
   * gone: its tunnel was killed where it could not take the labels off. It
   * is passed over from now on, and the pane starts a tunnel of its own.
   * @param {string | null} address
   */
  dropTunnel(address) {
    if (!address) return;
    this.tunnelDead.add(address);
    if (this.tunnel === address) {
      this.tunnel = null;
      this.tunnelOwn = false;
      this.tunnelAt = 0;
    }
  }

  /**
   * Why a tunnel ended: the last line it printed.
   * @param {string} address
   * @returns {Promise<string>}
   */
  async tunnelTrouble(address) {
    const r = await hc(["read", address, "--lines", "20"]).catch(/** @returns {null} */ () => null);
    const last = (r?.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
    return `No tunnel to ${this.address}: ${(last ?? "herdr-swarm tunnel ended").replace(/^error: /, "")}`;
  }

  /**
   * End the tunnel this pane started, if it has one: the bridge it reached is
   * being ended. A tunnel the pane found (another pane's, or one a person
   * started in a shell, where `hc kill` would end the shell) is left alone;
   * it ends with the bridge by itself.
   */
  async endTunnel() {
    const tunnel = this.tunnel;
    const own = this.tunnelOwn;
    // Started before a reload: the address is this pane's only while the terminal still says so.
    const sure = this.tunnelAt > 0 || /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals())).find((k) => k.address === tunnel)?.labels?.["herdr.swarm.tunnel"] === this.address;
    this.tunnel = null;
    this.tunnelOwn = false;
    if (!tunnel || !own || !sure) return;
    await hc(["kill", tunnel]).catch(() => {});
  }

  /** @param {AsyncContext} cx */
  async connectLoop(cx) {
    const gen = this.gen;
    let tries = 0;
    for (;;) {
      if (this.closing || gen !== this.gen) return;
      const t = this.term();
      if (!t || t.state !== "live" || this.model.ended) {
        this.phase = "ended";
        cx.notify();
        return;
      }
      let port = Number(t.labels?.["herdr.swarm.port"]);
      // The token file's name: the bridge's terminal, or the tunnel's for a bridge on a machine.
      let holder = this.address;
      // The bridge has a port and its tunnel has none yet.
      let tunnelling = false;
      if (port && machineOf(this.address)) {
        /** @type {Terminal | null} */
        let tunnel = null;
        try {
          tunnel = await this.ensureTunnel();
        } catch (e) {
          if (gen !== this.gen) return;
          this.phase = "error";
          this.error = String(/** @type {Thrown} */ (e)?.message ?? e);
          cx.notify();
          return;
        }
        if (gen !== this.gen) return;
        port = Number(tunnel?.labels?.["herdr.swarm.tunnel.port"]) || 0;
        holder = tunnel?.address ?? null;
        tunnelling = !port;
      }
      const token = port ? (await readTextFile(`${TOKENS(home())}/${holder}.token`).catch(/** @returns {null} */ () => null))?.trim() : null;
      if (gen !== this.gen) return;
      // A tunnel writes its token before its labels and removes both when it ends.
      // Only a tunnel the pane found can be a dead one: its own ends with its terminal.
      const found = holder !== this.address && !this.tunnelOwn;
      const dropped = Boolean(port && !token && found);
      if (dropped) {
        this.dropTunnel(holder);
        tunnelling = true;
      }
      if (port && token) {
        this.phase = tries ? "reconnecting" : "connecting";
        cx.notify();
        const conn = new Connection();
        try {
          await conn.open(port).catch((e) => {
            // Nothing listens on a live tunnel's port only when the tunnel is gone.
            if (found) this.dropTunnel(holder);
            throw e;
          });
          if (gen !== this.gen) throw new Error("restarted");
          this.conn = conn;
          /** @type {{ notes: import("./bridge.js").Note[] | null }} */
          const early = { notes: [] };
          const hello = /** @type {Promise<Hello>} */ (conn.request("hello", { token, client: "herdr-acp" }));
          const reading = this.pump(conn, cx, gen, early).catch(() => {});
          const r = await within(hello, HELLO_MS, cx, "hello");
          if (gen !== this.gen) throw new Error("restarted");
          this.bridge = r?.bridge ?? null;
          if (this.bridge?.agent) this.agent = this.bridge.agent;
          const prevSession = this.model.state.sessionId;
          this.model.reset(r?.state ?? {});
          const buffered = early.notes ?? [];
          early.notes = null;
          for (const n of buffered) this.model.apply(n.method, n.params);
          this.historyHeights.clear();
          this.cancelHistoryCheck();
          if (prevSession && prevSession !== this.model.state.sessionId) {
            this.open.clear();
            this.releaseDetail();
            this.latestHistory();
          } else if (this.detail?.kind === "message") {
            this.releaseDetail();
          } else {
            this.refreshDetail();
          }
          this.phase = "connected";
          this.error = null;
          tries = 0;
          this.tunnelFails = 0;
          cx.notify();
          // The read ending is the usual way out; a closed or silent connection is the other.
          await Promise.race([reading, conn.done, this.watch(conn, cx, gen)]);
        } catch (e) {
          this.error = `bridge: ${/** @type {Thrown} */ (e)?.message ?? e}`;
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
      } else if (!port || dropped) {
        this.phase = "waiting";
      } else {
        this.error = `No token at ${TOKENS("~")}/${holder}.token yet.`;
        cx.notify();
      }
      // A tunnel that is starting is looked for again soon, not after a reconnect's wait.
      await cx.sleep(tunnelling ? TUNNEL_POLL_MS : BACKOFF[Math.min(tries++, BACKOFF.length - 1)]);
      if (gen !== this.gen) return;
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
        let reloaded = false;
        for (const n of notes) {
          changed = this.model.apply(n.method, n.params) || changed;
          if (n.method === "session.loaded") reloaded = true;
        }
        if (reloaded) {
          this.open.clear();
          this.historyHeights.clear();
          this.releaseDetail();
          this.latestHistory();
        }
        if (changed) {
          this.refreshDetail();
          cx.notify();
        }
      }
    } finally {
      conn.close();
    }
  }

  // ---- talking to it ---------------------------------------------------------

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {Context} cx
   * @param {(result: unknown) => void} [then]
   */
  send(method, params, cx, then) {
    const conn = this.conn;
    if (!conn || this.phase !== "connected") {
      this.error = `Not connected (${this.phase}).`;
      cx.notify();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const r = await conn.request(method, params ?? {});
        then?.(r);
      } catch (e) {
        this.error = `${method}: ${/** @type {Thrown} */ (e)?.message ?? e}`;
      }
      cx.notify();
    });
  }

  /** @param {Context} cx */
  submit(cx) {
    const text = this.input.value().trim();
    if (!text) return;
    const list = this.matches(text);
    if (list.length && !list.some((c) => `/${c.name}` === text.split(/\s+/)[0])) return this.complete(list[this.pick] ?? list[0], cx);
    if (props()?.spawn?.resume && !this.model.state.sessionId) {
      this.error = "Loading session history; keep your draft until it is ready.";
      return cx.notify();
    }
    if (!this.conn || this.phase !== "connected") {
      // Keep the text: there is nothing to send it to yet.
      this.error = `Not connected (${this.phase}).`;
      return cx.notify();
    }
    this.input.set_value("");
    this.text = "";
    this.pick = 0;
    // `queue {queued}` from the bridge keeps the count; nothing to do with the result.
    this.send("prompt", { text }, cx);
    this.latestHistory();
    this.input.focus();
    cx.notify();
  }

  /**
   * @param {string} requestId
   * @param {string} optionId
   * @param {Context} cx
   */
  answer(requestId, optionId, cx) {
    this.model.state.pendingPermissions = this.model.state.pendingPermissions.filter((r) => r.requestId !== requestId);
    this.send("answer_permission", { requestId, optionId }, cx);
    cx.notify();
  }

  /** @param {Context} cx */
  closeBridge(cx) {
    this.closing = true;
    const mine = this.mine();
    if (mine?.tab) this.remember({ ...mine, address: this.address, closed: true });
    // The tunnel carries the `close`, so it is ended after the answer; the bridge's exit ends it too.
    if (this.conn && this.phase === "connected") this.send("close", {}, cx, () => void this.endTunnel());
    else if (this.address)
      cx.spawn(async () => {
        await hc(["kill", this.address]);
        await this.endTunnel();
      });
    this.phase = "ended";
    cx.notify();
  }

  /** @param {Context} cx */
  restart(cx) {
    if (this.spawning) return;
    this.gen++;
    this.poll?.cancel();
    this.poll = null;
    localStorage.removeItem("acp");
    if (this.spawnKey) setShared(this.spawnKey, null);
    this.closing = false;
    this.conn?.close();
    this.conn = null;
    // The old bridge's tunnel, when it is still there; the new bridge gets its own.
    void this.endTunnel();
    this.tunnelFails = 0;
    this.tunnelAt = 0;
    this.model = new Model();
    this.open.clear();
    this.releaseDetail();
    this.latestHistory();
    this.bridge = null;
    this.address = null;
    this.error = null;
    this.phase = "starting";
    cx.spawn(async (cx) => this.start(cx));
    cx.notify();
  }

  /**
   * The shepherd mod for this bridge, as a pane to the right of this one.
   * `pane.split` without a pane splits the focused one, which fails while a
   * layout terminal block has the focus, so this pane is named when it can be
   * told apart: the only acp pane of the tab, else the focused one.
   */
  openConsole() {
    const here = panes().filter((p) => p.mod === "acp" && p.tab === focused()?.tab);
    const pane = (here.length === 1 ? here[0] : here.find((p) => p.focused))?.pane;
    run("pane.split", { direction: "right", ...(pane ? { pane } : {}), mod: "shepherd", props: { terminal: this.address } });
  }

  /**
   * Slash commands matching what is typed so far ("/mo" → /model), up to 8.
   * @param {string} text
   * @returns {AvailableCommand[]}
   */
  matches(text) {
    if (!text.startsWith("/") || /\s/.test(text)) return [];
    const prefix = text.slice(1).toLowerCase();
    return (this.model.state.commands ?? []).filter((c) => c?.name && c.name.toLowerCase().startsWith(prefix)).slice(0, 8);
  }

  /**
   * @param {AvailableCommand} c
   * @param {Context} cx
   */
  complete(c, cx) {
    const v = c.input ? `/${c.name} ` : `/${c.name}`;
    this.input.set_value(v);
    this.text = v;
    this.pick = 0;
    this.input.focus();
    cx.notify();
  }

  /**
   * @param {KeyEvent} e
   * @param {Context} cx
   */
  key(e, cx) {
    const list = this.matches(this.text);
    if (e.key === "escape") {
      if (this.modeOpen) this.modeOpen = false;
      else if (this.configOpen) this.configOpen = null;
      else if (list.length) {
        this.input.set_value("");
        this.text = "";
      } else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (!list.length) return;
    if (e.key === "tab") this.complete(list[this.pick] ?? list[0], cx);
    else if (e.key === "down") this.pick = (this.pick + 1) % list.length;
    else if (e.key === "up") this.pick = (this.pick + list.length - 1) % list.length;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ---- drawing ------------------------------------------------------------------

  /**
   * @param {string} id
   * @param {string} label
   * @param {Theme} t
   * @param {(cx: Context) => void} onClick
   * @param {string} [kind] "primary", "danger" or plain
   */
  button(id, label, t, onClick, kind = "") {
    const primary = kind === "primary";
    const danger = kind === "danger";
    return h_flex()
      .id(id)
      .h(24)
      .px(10)
      .flex_none()
      .items_center()
      .rounded(6)
      .border_1()
      .border_color(primary ? t.solid : danger ? t.ansi1 : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
      .text_size(11.5)
      .cursor_pointer()
      .hover((h) => h.opacity(0.85))
      .on_click((_e, cx) => onClick(cx))
      .child(label);
  }

  /**
   * @param {Theme} t
   * @param {State} s
   * @param {string} st the status word, or "ended"
   * @param {boolean} ended
   */
  header(t, s, st, ended) {
    const name = this.agent ?? this.term()?.labels?.["herdr.swarm.agent"] ?? props()?.spawn?.agent ?? "agent";
    const shepherd = this.bridge?.shepherd === true;
    const color = st === "error" ? t.ansi1 : st === "ended" ? t.dim : (t[st] ?? t.dim);
    const dot = st === "working" ? svg("mods/acp/spinner.svg").size(12).flex_none().text_color(t.working).spin(900) : div().size(8).rounded(4).flex_none().bg(color);
    const word = ended ? "ended" : this.phase === "connected" ? (WORD[st] ?? st) : `${this.phase}…`;
    return h_flex()
      .h(34)
      .flex_none()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(t.border)
      .child(dot)
      .child(div().flex_none().max_w(180).font_semibold().truncate().text_color(t.foreground).child(name))
      .child(div().flex_none().text_size(11.5).text_color(color).child(word))
      .when(s.queued > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`queued: ${s.queued}`)))
      .when(Boolean(this.address), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(this.address)))
      .when(shepherd, (el) => el.child(div().id("acp-shepherd").flex_none().px(5).h(16).rounded(4).bg(`${t.accent}26`).text_size(10).font_semibold().text_color(t.accent).flex().items_center().tooltip("This agent is a shepherd: its members' events wake it.").child("shepherd")))
      .child(div().flex_1())
      .when(shepherd && !ended && Boolean(this.address), (el) => el.child(this.button("acp-console", "Console", t, () => this.openConsole())))
      .when(!ended && this.picks(s, "model"), (el) => el.child(this.configPicker(t, s, "model")))
      .when(!ended && this.picks(s, "effort"), (el) => el.child(this.configPicker(t, s, "effort")))
      .when(!ended && s.modes?.available?.length > 0, (el) => el.child(this.modePicker(t, s)))
      .when(!ended && s.running, (el) => el.child(this.button("acp-cancel", "Cancel", t, (cx) => this.send("cancel", {}, cx))))
      .when(!ended, (el) => el.child(this.button("acp-close", "Close", t, (cx) => this.closeBridge(cx))))
      .when(ended && Boolean(props()?.spawn), (el) => el.child(this.button("acp-restart", "Restart", t, (cx) => this.restart(cx), "primary")));
  }

  /**
   * Whether the agent has a model (or effort) to pick: a chip is shown only then.
   * @param {State} s
   * @param {"model" | "effort"} key
   */
  picks(s, key) {
    const o = configOption(s.config, key);
    return Boolean(o) && o.type === "select" && o.options.length > 0;
  }

  /**
   * A header chip with the agent's current model (or effort); a click opens
   * the values it offers, and choosing one sends `config.set`.
   * @param {Theme} t
   * @param {State} s
   * @param {"model" | "effort"} key
   */
  configPicker(t, s, key) {
    const option = configOption(s.config, key);
    const cur = option.options.find((v) => v.value === option.current);
    const label = cur?.name ?? String(option.current);
    const open = this.configOpen === key;
    const trigger = h_flex()
      .id(`acp-config-${key}`)
      .h(22)
      .px(8)
      .gap(5)
      .flex_none()
      .max_w(150)
      .items_center()
      .rounded(11)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .text_size(11.5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover).text_color(t.foreground))
      .tooltip(`${option.name}: ${label}`)
      .child(div().min_w(0).truncate().child(label))
      .child(div().flex_none().text_size(9).child("▾"));
    /** @type {string | undefined} */
    let group;
    return Popover.new(`acp-config-${key}-pop`)
      .open(open)
      .on_open_change((now, cx) => {
        // Only its own closing: opening the other chip has already taken the slot.
        if (now) this.configOpen = key;
        else if (this.configOpen === key) this.configOpen = null;
        cx.notify();
      })
      .trigger(trigger)
      .content(
        v_flex()
          .id(`acp-config-${key}-list`)
          .w(250)
          .max_h(340)
          .overflow_y_scroll()
          .p(4)
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .rounded(8)
          .shadow_md()
          .text_size(12.5)
          .child(div().px(8).pt(3).pb(4).text_size(10.5).font_semibold().text_color(t.dim).child(option.name.toUpperCase()))
          .children(
            option.options.flatMap((v) => {
              const row = v_flex()
                .id(`acp-config-${key}-${v.value}`)
                .px(8)
                .py(5)
                .rounded(6)
                .cursor_pointer()
                .hover((h) => h.bg(t.hover))
                .on_click((_e, cx) => {
                  this.configOpen = null;
                  // The bridge answers the full list: another option's values can change with this one.
                  this.send("config.set", { id: option.id, value: v.value }, cx, (r) => {
                    const config = /** @type {{ config?: ConfigOption[] }} */ (r)?.config;
                    if (Array.isArray(config)) this.model.state.config = config;
                  });
                  cx.notify();
                })
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(div().w(12).flex_none().text_color(t.accent).child(v.value === option.current ? "✓" : ""))
                    .child(div().min_w(0).truncate().text_color(t.foreground).child(v.name ?? v.value)),
                )
                .when(Boolean(v.description), (el) => el.child(div().pl(18).text_size(11).text_color(t.dim).child(v.description)));
              // The agent's own grouping, as a heading where the group changes.
              if (v.group === group) return [row];
              group = v.group;
              return v.group ? [div().px(8).pt(6).pb(2).text_size(10.5).text_color(t.dim).child(v.group), row] : [row];
            }),
          ),
      );
  }

  /**
   * @param {Theme} t
   * @param {State} s
   */
  modePicker(t, s) {
    const cur = s.modes.available.find((m) => m?.id === s.modes.current);
    const trigger = h_flex()
      .id("acp-mode")
      .h(22)
      .px(8)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(5)
      .border_1()
      .border_color(t.border)
      .text_size(11.5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover).text_color(t.foreground))
      .child(cur?.name ?? s.modes.current ?? "mode")
      .child(div().text_size(9).child("▾"));
    return Popover.new("acp-mode-pop")
      .open(this.modeOpen)
      .on_open_change((open, cx) => {
        this.modeOpen = open;
        cx.notify();
      })
      .trigger(trigger)
      .content(
        v_flex()
          .w(230)
          .p(4)
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .rounded(8)
          .shadow_md()
          .text_size(12.5)
          .children(
            s.modes.available.map((m) =>
              v_flex()
                .id(`acp-mode-${m.id}`)
                .px(8)
                .py(5)
                .rounded(6)
                .cursor_pointer()
                .hover((h) => h.bg(t.hover))
                .on_click((_e, cx) => {
                  this.modeOpen = false;
                  // The chip moves when the bridge agrees: a refused mode leaves it where it was.
                  this.send("set_mode", { modeId: m.id }, cx, () => (s.modes.current = m.id));
                  cx.notify();
                })
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(div().w(12).flex_none().text_color(t.accent).child(m.id === s.modes.current ? "✓" : ""))
                    .child(div().text_color(t.foreground).child(m.name ?? m.id)),
                )
                .when(Boolean(m.description), (el) => el.child(div().pl(18).text_size(11).text_color(t.dim).child(m.description))),
            ),
          ),
      );
  }

  /**
   * @param {Theme} t
   * @param {PlanEntry[]} entries
   * @param {number} turn
   */
  plan(t, entries, turn) {
    return v_flex()
      .id(`acp-plan-${turn}`)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .px(10)
      .py(6)
      .gap(3)
      .child(div().text_size(11).font_medium().text_color(t.dim).child("Plan"))
      .children(
        entries.map((e, i) => {
          const color = e?.status === "completed" ? t.done : e?.status === "in_progress" ? t.working : t.dim;
          return h_flex()
            .id(`acp-plan-${turn}-${i}`)
            .gap(7)
            .items_start()
            .text_size(12)
            .child(div().w(12).flex_none().text_color(color).child(PLAN_MARK[e?.status] ?? "○"))
            .child(div().flex_1().min_w(0).text_color(e?.status === "completed" ? t.muted : t.foreground).child(e?.content ?? ""))
            .when(e?.priority === "high", (el) => el.child(div().flex_none().text_size(10).text_color(t.blocked).child("high")));
        }),
      );
  }

  // Details are opened explicitly, not via a tooltip. The native read-only
  // editor scrolls independently; a bounded page avoids shaping huge strings.
  releaseDetail() {
    this.detail?.editor.release();
    this.detail = null;
    this.detailCopied = null;
  }

  /** @param {ToolCall} tc */
  toolOutput(tc) {
    return (Array.isArray(tc.content) ? tc.content : [])
      .filter(/** @returns {c is ContentItem} */ (c) => c?.type === "content")
      .map(c => textOf(c.content)).filter(Boolean).join("\n");
  }

  /** @param {string} key @param {"tool"|"message"} kind @param {string|undefined} id
   * @param {"command"|"output"|"diff"|"message"} section @param {string} text @param {number} page @param {Context} cx */
  showDetail(key, kind, id, section, text, page, cx) {
    this.releaseDetail();
    const currentPage = Math.min(Math.max(0, page), detailPages(text) - 1);
    const editor = EditorState.new({
      language: section === "diff" ? "diff" : "txt", value: detailSlice(text, currentPage), readonly: true,
      line_numbers: false, folding: false, soft_wrap: true,
      font_size: 11.5, font_family: /** @type {string} */ (settings().font_family),
      ...(section === "diff" ? { syntax: { keyword: theme().ansi5, string: theme().ansi2, comment: theme().dim,
        function: theme().ansi4, type: theme().ansi3, number: theme().ansi1, constant: theme().ansi6 } } : {}),
    });
    this.detail = { key, kind, id, section, page: currentPage, text, editor };
    this.freezeHistory();
    cx.notify();
  }

  /** @param {ToolCall} tc @param {"command"|"output"|"diff"|"message"} section */
  toolDetailText(tc, section) {
    if (section === "output") return this.toolOutput(tc);
    if (section === "diff") {
      const diff = (tc.content ?? []).find(/** @returns {c is DiffItem} */ c => c?.type === "diff");
      return diff ? diffLines(diff.oldText ?? "", diff.newText ?? "") : "";
    }
    return String(tc.title ?? tc.name ?? tc.toolCallId);
  }

  /** @param {ToolCall} tc @param {ToolItem} item @param {Context} cx */
  toggleTool(tc, item, cx) {
    if (this.detail?.key === item.key && this.detail.kind === "tool") {
      this.releaseDetail();
      cx.notify();
      return;
    }
    // Diffs were visible in the original card; open them first for edit tools.
    const section = (tc.content ?? []).some(c => c?.type === "diff") ? "diff" : "command";
    this.showDetail(item.key, "tool", item.id, section, this.toolDetailText(tc,section), 0, cx);
  }

  /** @param {Theme} t @param {NonNullable<Acp["detail"]>} d */
  detailPanel(t, d) {
    const pages = detailPages(d.text);
    const chunk = detailSlice(d.text, d.page);
    const lines = Math.min(16, 1 + chunk.split("\n").length);
    const prev = () => this.detail === d ? d : null;
    return v_flex().flex_none().min_w(0).gap(5).px(10).py(7)
      .child(h_flex().items_center().gap(6)
        .child(div().flex_1().min_w(0).text_size(10.5).text_color(t.dim)
          .child(pages > 1 ? `Page ${d.page+1} / ${pages} · full text available to copy` : "Read-only · full text"))
        .when(d.page > 0, el => el.child(this.button(d.key+"-prev", "Previous", t, cx => {
          if (prev()) this.showDetail(d.key,d.kind,d.id,d.section,d.text,d.page-1,cx);
        })))
        .when(d.page+1 < pages, el => el.child(this.button(d.key+"-next", "Next", t, cx => {
          if (prev()) this.showDetail(d.key,d.kind,d.id,d.section,d.text,d.page+1,cx);
        })))
        .child(this.button(d.key+"-copy-detail", this.detailCopied === d.key+":"+d.section ? "Copied" : "Copy full", t, cx => {
          // Explicit click only; never modify clipboard on hover or render.
          if (!prev()) return;
          cx.write_to_clipboard(d.text);
          this.detailCopied = d.key+":"+d.section;
          cx.notify();
        })))
      .child(div().h(Math.max(96,Math.min(280,lines*18+12))).min_w(0).child(Editor.new(d.editor).size_full()));
  }

  /** Refresh only the currently expanded detail, not every command's text. */
  refreshDetail() {
    const d = this.detail;
    if (!d) return;
    const tc = d.kind === "tool" && d.id ? this.model.state.toolCalls[d.id] : null;
    let item;
    for (const turn of this.model.turns) {
      item = turn.items.find(i=>i.key===d.key);
      if (item) break;
    }
    if (!item || (d.kind === "tool" && (item.kind !== "tool" || item.id !== d.id || !tc)) ||
        (d.kind === "message" && item.kind === "tool")) {
      this.releaseDetail();
      return;
    }
    const text = tc ? this.toolDetailText(tc,d.section) : item.text ?? "";
    if (text === d.text) return;
    const oldPage = detailSlice(d.text,d.page);
    d.text = text;
    d.page = Math.min(d.page,detailPages(text)-1);
    const newPage = detailSlice(text,d.page);
    if (newPage !== oldPage) d.editor.set_value(newPage);
    this.detailCopied = null;
  }

  /**
   * Exceptionally large user/agent messages stay in the model but do not
   * occupy an unbounded text node until the person requests their details.
   * @param {Theme} t @param {import("./bridge.js").TextItem} item
   */
  largeMessage(t, item) {
    const d = this.detail?.key === item.key && this.detail.kind === "message" ? this.detail : null;
    const size = Math.round(item.text.length / 1024);
    return v_flex().id(item.key+"-large").min_w(0).rounded(8).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().id(item.key+"-large-head").h(30).px(10).gap(7).items_center().cursor_pointer()
        .hover(h=>h.bg(t.hover))
        .on_click((_e,cx)=>{
          if(d){this.releaseDetail();cx.notify();}
          else this.showDetail(item.key,"message",undefined,"message",item.text,0,cx);
        })
        .child(div().flex_none().text_color(t.dim).child(d?"▾":"▸"))
        .child(div().flex_none().text_color(t.muted).child(`Large ${item.kind} message · ${size}K chars`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(briefTitle(item.text))))
      .when(Boolean(d), el=>el.child(this.detailPanel(t,d)));
  }

  /**
   * @param {Theme} t
   * @param {ToolCall | undefined} tc
   * @param {ToolItem} item
   */
  toolCard(t, tc, item) {
    if (!tc) return div();
    const title = String(tc.title ?? tc.name ?? tc.toolCallId);
    const multiline = /[\r\n]/.test(title);
    const status = tc.status ?? "pending";
    const color = status === "completed" ? t.done : status === "failed" ? t.ansi1 : status === "in_progress" ? t.working : t.dim;
    const d = this.detail?.key === item.key && this.detail.kind === "tool" ? this.detail : null;
    const content = Array.isArray(tc.content) ? tc.content : [];
    // Only the expanded card gets expensive content/output and native editors.
    const diff = d ? content.find(/** @returns {c is DiffItem} */ (c) => c?.type === "diff") : null;
    const hasOutput = Boolean(d && content.some(c => c?.type === "content" && textOf(c.content)));
    const terminalId = d ? content.find(/** @returns {c is TerminalItem} */ (c) => c?.type === "terminal")?.terminalId : null;
    return v_flex()
      .id(`${item.key}-card`)
      .rounded(8).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
      .child(
        h_flex().id(`${item.key}-card-head`).h(28).px(10).gap(7).items_center()
          .cursor_pointer().hover(h=>h.bg(t.hover))
          .on_click((_e,cx)=>this.toggleTool(tc,item,cx))
          .child(div().w(9).flex_none().text_color(t.dim).child(d?"▾":"▸"))
          .child(div().w(14).flex_none().text_center().text_color(t.muted).child(GLYPH[tc.kind] ?? GLYPH.other))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(briefTitle(title) || tc.toolCallId))
          .when(multiline, el=>el.child(div().flex_none().text_size(10).text_color(t.dim).child("multiline")))
          .child(status === "in_progress" ? svg("mods/acp/spinner.svg").size(11).flex_none().text_color(t.working).spin(900) : div().size(7).rounded(4).flex_none().bg(color))
          .child(div().flex_none().text_size(11).text_color(color).child(status.replace("_", " "))),
      )
      .when(Boolean(d), el=>el.child(v_flex().border_t(1).border_color(t.border)
        .child(h_flex().px(10).py(5).gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(d.section === "diff" ? (diff?.path ?? "Diff") : d.section === "output" ? "Output" : tc.kind === "execute" ? "Command" : "Tool title"))
          .when(hasOutput || Boolean(diff), v=>v.child(this.button(item.key+"-show-command",d.section==="command"?"• Command":"Command",t,cx=>this.showDetail(item.key,"tool",item.id,"command",title,0,cx))))
          .when(hasOutput, v=>v.child(this.button(item.key+"-show-output",d.section==="output"?"• Output":"Output",t,cx=>this.showDetail(item.key,"tool",item.id,"output",this.toolDetailText(tc,"output"),0,cx))))
          .when(Boolean(diff), v=>v.child(this.button(item.key+"-show-diff",d.section==="diff"?"• Diff":"Diff",t,cx=>this.showDetail(item.key,"tool",item.id,"diff",this.toolDetailText(tc,"diff"),0,cx)))))
        .child(this.detailPanel(t,d))
        .when(Boolean(terminalId), v=>v.child(div().px(10).py(5).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).child(`terminal ${terminalId}`)))));
  }

  /**
   * @param {Theme} t
   * @param {PermissionRequest} req
   */
  permission(t, req) {
    const tc = /** @type {Partial<ToolCallUpdate>} */ (req?.toolCall ?? {});
    return v_flex()
      .id(`acp-perm-${req.requestId}`)
      .rounded(8)
      .border_1()
      .border_color(t.blocked)
      .bg(t.surface)
      .px(10)
      .py(8)
      .gap(8)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().size(8).rounded(4).flex_none().bg(t.blocked))
          .child(div().font_semibold().text_color(t.foreground).child("Permission"))
          .child(div().text_size(11).text_color(t.dim).child(tc.kind ? `${GLYPH[tc.kind] ?? ""} ${tc.kind}` : "")),
      )
      .child(div().text_color(t.foreground).child(tc.title ?? "The agent wants to run a tool."))
      .child(
        h_flex()
          .gap(6)
          .flex_wrap()
          .children(
            (req.options ?? []).map((o) =>
              this.button(`acp-perm-${req.requestId}-${o.optionId}`, o.name ?? o.kind ?? o.optionId, t, (cx) => this.answer(req.requestId, o.optionId, cx), String(o.kind ?? "").startsWith("allow") ? "primary" : String(o.kind ?? "").startsWith("reject") ? "danger" : ""),
            ),
          ),
      );
  }

  /**
   * A shepherd's event turn: one line saying how many events and whose, and
   * the prompt as the agent got it when clicked open.
   * @param {Theme} t
   * @param {import("./bridge.js").TextItem} item
   */
  eventCard(t, item) {
    const open = this.open.has(item.key);
    const { count, events } = eventSummary(item.text);
    const lines = open ? item.text.split("\n") : [];
    return v_flex()
      .id(`${item.key}-ev`)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .overflow_hidden()
      .child(
        h_flex()
          .id(`${item.key}-ev-head`)
          .h(26)
          .px(10)
          .gap(7)
          .items_center()
          .text_size(11.5)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((h) => h.text_color(t.foreground))
          .on_click((_e, cx) => {
            open ? this.open.delete(item.key) : this.open.add(item.key);
            cx.notify();
          })
          .child(div().w(10).flex_none().text_color(t.dim).child(open ? "▾" : "▸"))
          .child(div().flex_none().font_medium().child(`${count} swarm event${count === 1 ? "" : "s"}`))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11)
              .text_color(t.dim)
              .child(events.map((e) => `${e.type} ${e.terminal}`).join(" · ")),
          ),
      )
      .when(open, (el) =>
        el.child(
          v_flex()
            .border_t(1)
            .border_color(t.border)
            .px(10)
            .py(6)
            .font_family(/** @type {string} */ (settings().font_family) ?? "JetBrains Mono")
            .text_size(11.5)
            .text_color(t.muted)
            .children(lines.slice(0, EVENT_LINES).map((l) => div().child(l || " ")))
            .when(lines.length > EVENT_LINES, (el) => el.child(div().text_color(t.dim).child(`… ${lines.length - EVENT_LINES} more lines`))),
        ),
      );
  }

  /**
   * @param {Theme} t
   * @param {Item} item
   * @param {State} s
   */
  item(t, item, s) {
    if (item.kind === "user" && item.source === "event") return this.eventCard(t, item);
    // No prompt: the agent went on by itself, as Claude Code does when a background task ends.
    if (item.kind === "user" && item.source === "agent") return div().text_size(11.5).text_color(t.dim).child("Continues on its own");
    if (item.kind !== "tool" && item.text.length > LARGE_MESSAGE) return this.largeMessage(t,item);
    if (item.kind === "user") {
      return h_flex()
        .justify_end()
        .child(div().max_w("85%").px(10).py(6).rounded(8).bg(t.raised).text_color(t.foreground).child(item.text));
    }
    if (item.kind === "thought") {
      const open = this.open.has(item.key);
      return v_flex()
        .id(`${item.key}-t`)
        .gap(4)
        .cursor_pointer()
        .on_click((_e, cx) => {
          open ? this.open.delete(item.key) : this.open.add(item.key);
          cx.notify();
        })
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .text_size(11.5)
            .text_color(t.dim)
            .hover((h) => h.text_color(t.muted))
            .child(div().w(10).flex_none().child(open ? "▾" : "▸"))
            .child(div().italic().child("thinking…")),
        )
        .when(open, (el) => el.child(div().pl(16).text_size(12).text_color(t.muted).italic().child(item.text)));
    }
    if (item.kind === "tool") return this.toolCard(t, s.toolCalls[item.id], item);
    return div().text_color(t.foreground).child(TextView.markdown(item.key, item.text).selectable(true));
  }

  /**
   * The rows to draw, oldest turn first.
   * @param {State} s
   * @returns {Row[]}
   */
  rows(s) {
    /** @type {Row[]} */
    const rows = [];
    const turns = this.model.turns;
    const newest = turns.at(-1);
    for (const turn of turns) {
      const running = s.running && turn.turn === s.turn;
      const planHere = s.plan?.length && (s.running ? running : turn === newest);
      let planned = !planHere;
      for (const item of turn.items) {
        rows.push({ key: item.key, kind: "item", item });
        if (!planned && item.kind === "user") {
          rows.push({ key: `acp-plan-${turn.turn}`, kind: "plan", turn: turn.turn });
          planned = true;
        }
      }
      if (!planned) rows.push({ key: `acp-plan-${turn.turn}`, kind: "plan", turn: turn.turn });
      if (running && !s.pendingPermissions?.length) rows.push({ key: "acp-working", kind: "working" });
    }
    return rows;
  }

  /**
   * @param {Theme} t
   * @param {Row} r
   * @param {State} s
   */
  row(t, r, s) {
    const body =
      r.kind === "item"
        ? this.item(t, r.item, s)
        : r.kind === "plan"
          ? this.plan(t, s.plan ?? [], r.turn)
          : div().text_size(11.5).text_color(t.dim).frames(["working", "working.", "working..", "working..."], 400).child("working");
    return div().id(r.key).px(12).pb(10).child(body);
  }

  // Freeze by domain key, not by an index that would slide as new turns arrive.
  freezeHistory() {
    if (this.follow || !this.historyAnchor) {
      this.historyAnchor = historyWindow(this.rows(this.model.state), this.historyAnchor).endKey;
    }
    this.follow = false;
  }

  latestHistory() {
    this.follow = true;
    this.historyAnchor = null;
    this.historyJump = "end";
    this.historyReveal = null;
    this.cancelHistoryCheck();
    if (this.detail && !historyWindow(this.rows(this.model.state)).rows.some(r => r.key === this.detail?.key)) this.releaseDetail();
  }

  /** Cancel any deferred gesture check when the pane is reset or closed. */
  cancelHistoryCheck() {
    this.historyRevision++;
    this.historyCheck?.cancel();
    this.historyCheck = null;
    this.historyDirection = null;
    this.historySettling = false;
  }

  /** Read the last completed native layout, not a guessed scroll position. */
  historyGeometry() {
    const s = /** @type {ScrollHandle & { offset?: () => { y: number }, viewport_size?: () => { height: number }, content_size?: () => { height: number } }} */ (this.scroll);
    if (typeof s.offset !== "function" || typeof s.viewport_size !== "function" || typeof s.content_size !== "function") {
      return { y: NaN, viewport: 0, content: 0 };
    }
    return { y: s.offset().y, viewport: s.viewport_size().height, content: s.content_size().height };
  }

  /** @param {"earlier"|"later"} direction @param {Context} cx */
  stepHistory(direction, cx) {
    const rows = this.rows(this.model.state);
    const current = historyWindow(rows, this.follow ? null : this.historyAnchor);
    const next = historyStep(rows, current.endKey, direction);
    if (current.start === next.start && current.end === next.end) return;
    this.historyReveal = historyReveal(current, next, this.historyHeights, this.historyGeometry(), direction);
    this.follow = false;
    this.historyAnchor = next.endKey;
    // If no overlap row can be revealed, land at the adjacent page edge.
    this.historyJump = direction === "earlier" ? "end" : "start";
    this.historyRevision++;
    this.historySettling = true;
    if (this.detail && !next.rows.some(r => r.key === this.detail?.key)) this.releaseDetail();
    cx.notify();
    // A one-shot settle guard prevents a queued wheel event from paging on
    // geometry belonging to the previous native layout.
    const revision = this.historyRevision;
    cx.timer.after(70, () => {
      if (this.historyRevision === revision) this.historySettling = false;
    });
  }

  /** @param {import("gpui-kit").ScrollWheelEvent} event @param {Context} cx */
  scrollHistory(event, cx) {
    if (!event.delta.y || this.historySettling || this.closing) return;
    const direction = event.delta.y > 0 ? "earlier" : "later";
    if (this.follow && direction === "earlier") {
      this.freezeHistory();
      cx.notify();
    }
    if (this.follow) return;
    this.historyDirection = direction;
    if (this.historyCheck) return;
    const revision = this.historyRevision;
    // The row receives the wheel before the native scroller. Read again
    // after layout, so the gesture that reaches the edge can load history.
    this.historyCheck = cx.timer.after(24, (cx) => {
      this.historyCheck = null;
      const direction = this.historyDirection;
      this.historyDirection = null;
      if (!direction || this.historyRevision !== revision || this.historySettling || this.follow || this.closing) return;
      this.checkHistoryEdge(direction,cx);
    });
  }

  /** @param {"earlier"|"later"} direction @param {Context} cx */
  checkHistoryEdge(direction,cx) {
    const g = this.historyGeometry();
    if (!nearHistoryEdge(g.y,g.viewport,g.content,direction)) return;
    const page = historyWindow(this.rows(this.model.state), this.follow ? null : this.historyAnchor);
    if (historyEdge(page,g.y,g.viewport,g.content,direction)) this.stepHistory(direction,cx);
  }

  /**
   * Only a bounded window is described to GPUI. Reaching either edge with
   * the wheel/trackpad reveals more history automatically; the full model
   * remains retained. There is no periodic redraw or growing DOM.
   * @param {Theme} t
   * @param {State} s
   */
  transcript(t, s) {
    const rows = this.rows(s);
    if (!rows.length) {
      const hint = this.phase === "connected" ? "Say something below." : this.phase === "error" ? (this.error ?? "error") : this.phase === "ended" ? "This agent has ended." : `${this.phase}…`;
      return div().flex_1().min_h(0).p(18).text_color(t.dim).child(hint);
    }
    const page = historyWindow(rows, this.follow ? null : this.historyAnchor);
    if (
      !this.follow &&
      this.historyAnchor &&
      page.endKey !== this.historyAnchor &&
      !rows.some(r => r.key === this.historyAnchor)
    ) {
      this.historyAnchor = page.endKey;
    }
    const reveal = this.historyReveal ? page.rows.findIndex(r=>r.key===this.historyReveal) : -1;
    // Direct children: start pad, each mixed-height row, end marker.
    // The native handle can reveal a child but cannot set a pixel offset.
    if (this.follow) this.scroll.scroll_to_item(page.rows.length+1);
    else if (reveal>=0) this.scroll.scroll_to_item(reveal+1);
    else if (this.historyJump === "end") this.scroll.scroll_to_item(page.rows.length+1);
    else if (this.historyJump === "start") this.scroll.scroll_to_item(0);
    this.historyJump = null;
    this.historyReveal = null;
    // Keep measurements only for rows in the current bounded window.
    const keys = new Set(page.rows.map(r=>r.key));
    for (const key of this.historyHeights.keys()) if (!keys.has(key)) this.historyHeights.delete(key);
    return div().id("acp-scroll").relative().flex_1().min_h(0)
      .child(v_flex().id("acp-transcript").size_full().overflow_y_scroll().track_scroll(this.scroll)
        .child(div().id("acp-start").flex_none().h(11).on_scroll_wheel((e,cx)=>this.scrollHistory(e,cx)))
        .children(page.rows.map(r=>this.row(t,r,s).flex_none()
          .on_size_change((size)=>{
            const zoom = Number(settings().zoom) || 1;
            this.historyHeights.set(r.key,size.height/zoom);
          })
          .on_scroll_wheel((e,cx)=>this.scrollHistory(e,cx))))
        .child(div().id("acp-end").flex_none().h(1).on_scroll_wheel((e,cx)=>this.scrollHistory(e,cx))))
      .child(Scrollbar.vertical("acp-transcript").absolute().inset_0())
      .when(!this.follow, el => el.child(
        div().id("acp-latest").absolute().bottom(8).right(18).px(9).py(3).rounded(10)
          .border(1).border_color(t.border).bg(t.background).text_size(11.5).text_color(t.dim)
          .cursor_pointer().hover(st=>st.text_color(t.foreground))
          .on_click((_e,cx)=>{this.latestHistory();cx.notify();})
          .tooltip(`Showing ${page.start+1}–${page.end} of ${page.total} retained items`)
          .child("Latest ↓")));
  }

  /**
   * Pending permission requests sit under the transcript, where their buttons can live.
   * @param {Theme} t
   * @param {State} s
   */
  permissions(t, s) {
    const reqs = s.pendingPermissions ?? [];
    if (!reqs.length) return div();
    return v_flex().flex_none().px(12).pb(8).gap(8).children(reqs.map((req) => this.permission(t, req)));
  }

  /**
   * @param {Theme} t
   * @param {State} s
   * @param {boolean} ended
   */
  composer(t, s, ended) {
    const list = this.matches(this.text);
    return v_flex()
      .id("acp-composer")
      .flex_none()
      .border_t(1)
      .border_color(t.border)
      .bg(t.surface)
      .on_key_down((e, cx) => this.key(e, cx))
      .when(list.length > 0, (el) =>
        el.child(
          v_flex()
            .px(8)
            .pt(6)
            .gap(1)
            .children(
              list.map((c, i) =>
                h_flex()
                  .id(`acp-cmd-${c.name}`)
                  .h(24)
                  .px(8)
                  .gap(8)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .when(i === this.pick, (h) => h.bg(t.selected))
                  .hover((h) => h.bg(t.hover))
                  .on_click((_e, cx) => this.complete(c, cx))
                  .child(div().flex_none().text_color(t.foreground).child(`/${c.name}`))
                  .when(Boolean(c.input?.hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`<${c.input.hint}>`)))
                  .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(c.description ?? "")),
              ),
            ),
        ),
      )
      .child(
        h_flex()
          .p(8)
          .gap(8)
          .items_end()
          .child(
            div()
              .id("acp-input")
              .flex_1()
              .min_w(0)
              .min_h(30)
              .px(10)
              .py(4)
              .flex()
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(this.typing ? t.accent : t.input)
              .bg(t.background)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Textarea.new(this.input).w_full().text_size(12.5).text_color(t.foreground)),
          )
          .child(this.button("acp-send", ended ? "Ended" : "Send", t, (cx) => this.submit(cx), ended ? "" : "primary")),
      );
  }

  render() {
    const t = /** @type {Theme} */ (theme());
    const s = this.model.state;
    const term = this.term();
    const ended = this.phase === "ended" || this.model.ended || (Boolean(term) && term.state !== "live");
    const st = ended ? "ended" : this.phase === "connected" ? (s.status?.state ?? "idle") : "idle";
    const trouble = this.error || s.error || (this.model.exit ? `bridge exited: ${this.model.exit.reason ?? this.model.exit.code}` : null);
    return v_flex()
      .id("root")
      .on_size_change((size, cx) => {
        if (this.size.width === size.width && this.size.height === size.height) return;
        this.size = size;
        cx.notify();
      })
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .child(this.header(t, s, st, ended))
      .when(Boolean(trouble), (el) => el.child(div().flex_none().px(10).py(4).text_size(11.5).bg(`${t.ansi1}22`).text_color(t.ansi1).truncate().child(trouble)))
      .child(this.transcript(t, s))
      .child(this.permissions(t, s))
      .child(this.composer(t, s, ended));
  }
}
