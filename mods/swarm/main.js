// The swarm board: every agent of the swarm as a tree (bridges, their
// sub-agents and templated terminals) with counts by status, and per row the
// actions a bridge takes over its socket (docs/bridge-protocol.md) or, for
// anything else, through hc. A shepherd's row is marked and opens its
// console; the terminals it adopted sit under it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { terminals, panes, focused, theme, run, hc, home, readTextFile, notify, nextCommand } from "herdr";
import { call } from "./bridge.js";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {import("gpui-kit").AsyncContext} AsyncContext */
/** @typedef {import("gpui-kit").ClickEvent} ClickEvent */
/** @typedef {import("gpui-kit").KeyEvent} KeyEvent */
/** Theme colours are hex, which the colour setters want; `theme()` only says `string`. */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** An agent's OSC 7501 report, as hc keeps it. */
/** @typedef {{ state?: string, app?: string, kind?: string, msg?: string }} Report */
/**
 * A terminal: a row of `terminals()` (Herdr's: `status` a plain word, the report
 * in `report`, `program` from programs.json) or of `hc ls/get --json` (src/hc.ts
 * `HcTerminal`: `status` is the report itself). Finished ones only come from hc.
 * @typedef {object} Terminal
 * @property {string} address
 * @property {string[]} [argv]
 * @property {string} [cwd]
 * @property {Record<string, string>} [labels]
 * @property {string | Report | null} [status]
 * @property {string} [state] `live`, else how it ended
 * @property {string | null} [parent]
 * @property {string | null} [name]
 * @property {string | null} [template]
 * @property {number | null} [exit_code]
 * @property {string | null} [reason]
 * @property {number} [turn]
 * @property {string} [agent] hc's guess at the program, for a finished one
 * @property {Report | null} [report]
 * @property {import("herdr").Program | null} [program]
 */
/** `hc ls --json`. */
/** @typedef {{ terminals?: Terminal[], hidden_finished?: number }} HcLs */
/** `hc interrupt --json`. */
/** @typedef {{ outcome?: string, key?: string }} HcInterrupt */
/** A line of the tree: the terminal, its depth, how many rows it has under it, and whether its shepherd adopted it. */
/** @typedef {{ t: Terminal, depth: number, kids: number, adopted: boolean }} Row */
/** Where each terminal sits in the tree: the address above it (null: none), and the adopted ones. */
/** @typedef {{ parent: Map<string, string | null>, adopted: Set<string> }} Tree */
/** What a `catch` holds: an Error, or whatever was thrown. */
/** @typedef {{ message?: string }} Thrown */

// Where bridges write their tokens: ~/.herdr/swarm/<terminal>.token.
/** @param {string} h */
const TOKENS = (h) => `${h}/.herdr/swarm`;
const COUNTED = ["working", "blocked", "done", "idle"];
/** @type {Record<string, string>} */
const WORD = { working: "working", blocked: "needs you", done: "done", idle: "idle" };
// A second click on Kill within this long does it.
const ARM_MS = 3000;
const INDENT = 12;
// Finished terminals shown at most, newest first.
const FINISHED_MAX = 40;
// After a failed fetch of the finished terminals, wait this long before trying again.
const RETRY_MS = 5000;

/** @param {Terminal | null | undefined} t */
const isBridge = (t) => t?.labels?.["herdr.swarm"] === "acp";
// A shepherd bridge labels its own terminal; one that has ended is no shepherd.
/** @param {Terminal | null | undefined} t */
const isShepherd = (t) => t?.state === "live" && t.labels?.["herdr.swarm.role"] === "shepherd";
// `program` is Herdr's word for a live terminal, `agent` hc's guess for a finished one.
/** @param {Terminal} t */
const agentOf = (t) => t.labels?.["herdr.swarm.agent"] || t.template || t.report?.app || t.program?.name || t.agent || "";
/** @param {Terminal} t */
const nameOf = (t) => t.name || t.labels?.where || t.address;
// error needs someone too, so it counts and colours as blocked. (hc's object
// `status` only comes with finished rows, which are neither.)
/**
 * @param {Terminal} t
 * @returns {string | null}
 */
const statusOf = (t) => (t.status === "error" ? "blocked" : /** @type {string | null} */ (t.status || null));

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
 * The tree: a terminal sits under its hc parent, except one a shepherd
 * adopted, which sits under that shepherd. Adoption is the label
 * `herdr.swarm.shepherd` (see `labelShepherd`); it counts only while it names a live
 * shepherd (a stale label is no shepherd). A shepherd's own child is not
 * adopted, and a label that would put a terminal under its own descendant is
 * left out, so the tree stays a tree.
 * @param {Terminal[]} all
 * @returns {Tree}
 */
function treeOf(all) {
  const byAddress = new Map(all.map((t) => [t.address, t]));
  /** @type {Map<string, string | null>} */
  const parent = new Map(all.map((t) => [t.address, t.parent ?? null]));
  /** @type {Set<string>} */
  const adopted = new Set();
  for (const t of all) {
    const shepherd = labelShepherd(t.labels?.["herdr.swarm.shepherd"], t.address, (a) => byAddress.get(a)?.labels?.["herdr.swarm.origin"]);
    // A finished terminal keeps its labels; its shepherd dropped it when it ended.
    if (!shepherd || t.state !== "live" || shepherd === t.address || shepherd === t.parent || !isShepherd(byAddress.get(shepherd))) continue;
    const trail = new Set();
    let up = /** @type {string | null} */ (shepherd);
    while (up && up !== t.address && !trail.has(up)) {
      trail.add(up);
      up = parent.get(up) ?? null;
    }
    if (up === t.address) continue;
    parent.set(t.address, shepherd);
    adopted.add(t.address);
  }
  return { parent, adopted };
}

/**
 * The swarm: bridges, templated terminals and every terminal whose chain of
 * parents in the tree (so an adopted one's shepherd) reaches one of those.
 * @param {Terminal[]} all
 * @param {Tree} tree
 * @returns {Terminal[]}
 */
function members(all, tree) {
  const byAddress = new Map(all.map((t) => [t.address, t]));
  /** @type {Map<string, boolean>} */
  const memo = new Map();
  /**
   * @param {Terminal} t
   * @param {Set<string>} trail
   * @returns {boolean}
   */
  const member = (t, trail) => {
    if (memo.has(t.address)) return memo.get(t.address);
    trail.add(t.address);
    const above = tree.parent.get(t.address);
    const parent = above && !trail.has(above) ? byAddress.get(above) : null;
    const yes = isBridge(t) || Boolean(t.template) || (parent ? member(parent, trail) : false);
    memo.set(t.address, yes);
    return yes;
  };
  return all.filter((t) => member(t, new Set()));
}

export default class Swarm extends View {
  /**
   * @param {import("gpui-shell").Props | undefined} _props
   * @param {AsyncContext} cx
   */
  init(_props, cx) {
    /** @type {boolean} */
    this.showFinished = false;
    /** @type {Map<string, Terminal>} */
    this.finished = new Map(); // address -> hc record of a finished terminal
    /** @type {string | null} */
    this.fetched = null; // the live set the finished ones were fetched for
    this.fetching = false; // a fetch is in flight: a render must not start another
    this.failedAt = 0; // when the last fetch failed; retried after RETRY_MS
    /** @type {Set<string>} */
    this.folded = new Set(); // addresses whose children are hidden
    /** @type {string | null} */
    this.hovered = null; // the row under the pointer
    /** @type {string | null} */
    this.prompting = null; // the row whose prompt box is open
    /** @type {string | null} */
    this.armed = null; // the row whose Kill was clicked once
    this.arms = 0; // armings so far: each one's timer ends only itself
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Prompt… Enter sends, Esc closes" });
    this.input.on("submit", (_e, cx) => this.submitPrompt(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c === "new") run("mod.open", { name: "acp-new" });
        cx.notify();
      }
    });
  }

  // ---- talking to members ---------------------------------------------------------

  /**
   * Runs an action; what it throws becomes a toast.
   * @param {Context} cx
   * @param {string} title
   * @param {() => Promise<unknown>} work
   */
  act(cx, title, work) {
    cx.spawn(async (cx) => {
      try {
        await work();
      } catch (e) {
        notify({ title, body: String(/** @type {Thrown} */ (e)?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  /**
   * One request to a bridge's socket.
   * @param {Terminal} t
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<unknown>}
   */
  async bridgeCall(t, method, params) {
    const port = Number(t.labels?.["herdr.swarm.port"]);
    if (!port) throw new Error(`${t.address} has no bridge port yet.`);
    const token = (await readTextFile(`${TOKENS(home())}/${t.address}.token`))?.trim();
    if (!token) throw new Error(`No token at ${TOKENS("~")}/${t.address}.token.`);
    return call(port, token, method, params);
  }

  /**
   * `hc` with --json: its parsed output, or the error it printed (`{error: {message, hint?}}`).
   * Flags go before `--`: hc rejects flags after it and text that starts with "-" before it.
   * @param {string[]} args
   * @returns {Promise<unknown>} the parsed output; the caller knows its command's shape
   */
  async hcCall(args) {
    const dd = args.indexOf("--");
    const r = await hc(dd < 0 ? [...args, "--json"] : [...args.slice(0, dd), "--json", ...args.slice(dd)]);
    /** @type {{ error?: { message?: string, hint?: string } } | null} */
    let out = null;
    for (const text of [r.stdout, r.stderr]) {
      try {
        out ??= JSON.parse(text);
      } catch {}
    }
    if (r.code === 0) return out;
    const e = out?.error;
    throw new Error(e?.message ? [e.message, e.hint].filter(Boolean).join(": ") : (r.stderr || r.stdout).trim() || `hc ${args[0]} exited ${r.code}`);
  }

  /**
   * terminals() lists live terminals only. Finished ones come from hc when the
   * toggle is on: the list (a summary), then one `hc get` (the full record:
   * labels, parent, template) per address not seen before. `fetched` records
   * the live set only once that succeeded, so a failure is tried again (after
   * RETRY_MS, not on every render) even if the live set never changes.
   * @param {Context} cx
   * @param {string} live the live addresses, as `render` keys them
   */
  refreshFinished(cx, live) {
    if (this.fetching) return;
    this.fetching = true;
    cx.spawn(async (cx) => {
      try {
        const ended = (/** @type {HcLs} */ (await this.hcCall(["ls", "--all"]))?.terminals ?? []).filter((t) => t.state !== "live").slice(-FINISHED_MAX);
        const records = await Promise.all(ended.map(async (t) => this.finished.get(t.address) ?? { ...t, .../** @type {Terminal} */ (await this.hcCall(["get", t.address])) }));
        this.finished = new Map(records.map((t) => [t.address, t]));
        this.fetched = live;
        this.failedAt = 0;
      } catch (e) {
        this.fetched = null;
        this.failedAt = Date.now();
        notify({ title: "Finished agents", body: String(/** @type {Thrown} */ (e)?.message ?? e), level: "error" });
      } finally {
        this.fetching = false;
      }
      cx.notify();
    });
  }

  /**
   * Click: the pane showing it, else a peek.
   * @param {Terminal} t
   */
  go(t) {
    const shown = panes().some((p) => p.terminal === t.address);
    run(shown ? "pane.focus" : "terminal.peek", { terminal: t.address });
  }

  /**
   * An acp tab attached to the bridge, in its own space when it has one.
   * @param {Terminal} t
   */
  open(t) {
    const space = t.labels?.["herdr.space"] || focused()?.space;
    run("tab.new", { name: `${agentOf(t)} ${nameOf(t)}`.trim().slice(0, 40), space, mod: "acp", props: { terminal: t.address } });
  }

  /**
   * The shepherd mod attached to this shepherd, as a tab in its space. A tab,
   * not a split: the board is often a docked block, where there is no
   * focused pane to split.
   * @param {Terminal} t
   */
  openShepherd(t) {
    const space = t.labels?.["herdr.space"] || focused()?.space;
    run("tab.new", { name: `shepherd ${nameOf(t)}`.slice(0, 40), space, mod: "shepherd", props: { terminal: t.address } });
  }

  /**
   * @param {Terminal} t
   * @param {Context} cx
   */
  togglePrompt(t, cx) {
    this.prompting = this.prompting === t.address ? null : t.address;
    if (this.prompting) this.input.focus();
    cx.notify();
  }

  /** @param {Context} cx */
  submitPrompt(cx) {
    const text = this.input.value().trim();
    const t = /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals())).find((k) => k.address === this.prompting);
    if (!text || !t) return;
    this.act(cx, `Prompt ${t.address}`, async () => {
      if (isBridge(t)) await this.bridgeCall(t, "prompt", { text });
      else await this.hcCall(["send", t.address, "--", text]);
      this.input.set_value("");
      this.prompting = null;
    });
  }

  /**
   * hc presses the program's stop key and watches; "still_working" is worth a word.
   * @param {Terminal} t
   * @param {Context} cx
   */
  cancel(t, cx) {
    this.act(cx, `Cancel ${t.address}`, async () => {
      if (isBridge(t)) return this.bridgeCall(t, "cancel", {});
      const r = /** @type {HcInterrupt} */ (await this.hcCall(["interrupt", t.address]));
      if (r?.outcome === "still_working") notify({ title: `Cancel ${t.address}`, body: `Still working after ${r.key ?? "the stop key"}.`, level: "warning" });
    });
  }

  /**
   * The first click arms the button for ARM_MS; the second one kills.
   * @param {Terminal} t
   * @param {Context} cx
   */
  kill(t, cx) {
    if (this.armed !== t.address) {
      this.armed = t.address;
      // Its own count: a timer from an earlier arming of this row does not end a later one.
      const arm = ++this.arms;
      cx.timer.after(ARM_MS, (cx) => {
        if (this.armed !== t.address || this.arms !== arm) return;
        this.armed = null;
        cx.notify();
      });
      return cx.notify();
    }
    this.armed = null;
    this.act(cx, `Kill ${t.address}`, () =>
      // A bridge closes itself; one that does not answer (gone, its terminal left behind) is killed by hc.
      isBridge(t) ? this.bridgeCall(t, "close", {}).catch(() => this.hcCall(["kill", t.address])) : this.hcCall(["kill", t.address]),
    );
  }

  /**
   * @param {KeyEvent} e
   * @param {Context} cx
   */
  key(e, cx) {
    if (e.key !== "escape" || (!this.prompting && !this.armed)) return;
    this.prompting = null;
    this.armed = null;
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
   * @param {Record<string, number>} counts live members by status
   */
  header(t, counts) {
    return h_flex()
      .h(36)
      .flex_none()
      .px(10)
      .gap(10)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      // A docked layout block has no title bar, so the board names itself.
      .child(div().flex_none().font_semibold().text_size(12.5).text_color(t.foreground).child("Swarm"))
      .children(
        COUNTED.map((st) =>
          h_flex()
            .id(`swarm-count-${st}`)
            .gap(4)
            .items_center()
            .tooltip(`${counts[st]} ${WORD[st]}`)
            .child(div().size(7).rounded(4).flex_none().bg(counts[st] ? t[st] : `${t.dim}55`))
            .child(div().text_size(11.5).text_color(counts[st] ? t.foreground : t.dim).child(String(counts[st]))),
        ),
      )
      .child(div().flex_1())
      .child(this.button("swarm-new", "New agent", t, () => run("mod.open", { name: "acp-new" }), "primary"));
  }

  /**
   * @param {Theme} t
   * @param {number} finished
   */
  footer(t, finished) {
    const on = this.showFinished;
    return h_flex()
      .h(26)
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .text_size(11)
      .text_color(t.dim)
      .child(
        h_flex()
          .id("swarm-finished")
          .gap(5)
          .items_center()
          .cursor_pointer()
          .hover((h) => h.text_color(t.foreground))
          .on_click((_e, cx) => {
            this.showFinished = !on;
            cx.notify();
          })
          .child(div().size(10).rounded(3).flex_none().border(1.5).border_color(on ? t.accent : t.dim).when(on, (el) => el.bg(t.accent)))
          .child("show finished"),
      )
      .child(div().flex_1())
      .when(on, (el) => el.child(`${finished} finished`));
  }

  /**
   * @param {Theme} t
   * @param {Terminal} k
   */
  actions(t, k) {
    const armed = this.armed === k.address;
    return h_flex()
      .gap(4)
      .items_center()
      .flex_wrap()
      .when(isBridge(k), (el) => el.child(this.button(`swarm-open-${k.address}`, "Open", t, () => this.open(k))))
      .when(isShepherd(k), (el) => el.child(this.button(`swarm-shepherd-${k.address}`, "Open shepherd", t, () => this.openShepherd(k))))
      .child(this.button(`swarm-prompt-${k.address}`, "Prompt", t, (_e, cx) => this.togglePrompt(k, cx)))
      .child(this.button(`swarm-cancel-${k.address}`, "Cancel", t, (_e, cx) => this.cancel(k, cx)))
      .child(this.button(`swarm-kill-${k.address}`, armed ? "Sure?" : "Kill", t, (_e, cx) => this.kill(k, cx), "danger"));
  }

  /** @param {Theme} t */
  promptBox(t) {
    return div()
      .id("swarm-prompt-box")
      .h(26)
      .px(8)
      .flex()
      .items_center()
      .rounded(6)
      .border_1()
      .border_color(t.accent)
      .bg(t.background)
      .cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(this.input).h_full().w_full().text_size(12).text_color(t.foreground));
  }

  /**
   * @param {Theme} t
   * @param {Row} r
   * @param {boolean} current it is the focused terminal
   */
  row(t, r, current) {
    const k = r.t;
    const live = k.state === "live";
    const st = statusOf(k);
    const color = !live ? t.dim : (t[st] ?? t.unknown ?? t.dim);
    const hovered = live && this.hovered === k.address;
    const open = !this.folded.has(k.address);
    const kind = live ? k.report?.kind : null;
    const msg = live ? k.report?.msg : `${k.reason || "ended"}${k.exit_code != null ? ` (${k.exit_code})` : ""}`;
    const indent = r.depth * INDENT;
    const dot = live && st === "working" ? svg("mods/swarm/spinner.svg").size(11).flex_none().text_color(t.working).spin(900) : div().size(8).rounded(4).flex_none().bg(color);
    const fold = div()
      .id(`swarm-fold-${k.address}`)
      .w(12)
      .flex_none()
      .text_size(10)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((h) => h.text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        open ? this.folded.add(k.address) : this.folded.delete(k.address);
        cx.notify();
      })
      .child(open ? "▾" : "▸");
    return v_flex()
      .id(`swarm-${k.address}`)
      .flex_none()
      .px(6)
      .py(3)
      .gap(3)
      .rounded(6)
      .when(current, (el) => el.bg(t.selected))
      .when(hovered && !current, (el) => el.bg(t.hover))
      .when(live, (el) =>
        el
          .cursor_pointer()
          .on_hover((on, cx) => {
            if (on) this.hovered = k.address;
            else if (this.hovered === k.address) this.hovered = null;
            cx.notify();
          })
          .on_click(() => this.go(k)),
      )
      .child(
        h_flex()
          .h(20)
          .gap(6)
          .items_center()
          .pl(indent)
          .child(r.kids ? fold : div().w(12).flex_none())
          .child(dot)
          .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(live ? t.muted : t.dim).child(agentOf(k)))
          .child(div().flex_1().min_w(0).truncate().text_color(live ? t.foreground : t.dim).child(nameOf(k)))
          .when(isShepherd(k), (el) => el.child(div().flex_none().px(5).h(16).rounded(4).bg(`${t.accent}26`).text_size(10).font_semibold().text_color(t.accent).flex().items_center().child("shepherd")))
          .when(r.adopted, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child("adopted")))
          .when(Boolean(kind), (el) => el.child(div().flex_none().px(5).h(16).rounded(4).bg(`${t.blocked}26`).text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child(`blocked: ${kind}`)))
          .when(Number(k.turn) > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${k.turn}`))),
      )
      .when(hovered, (el) => el.child(div().pl(indent + 18).child(this.actions(t, k))))
      .when(!hovered && Boolean(msg), (el) => el.child(div().pl(indent + 18).truncate().text_size(11).text_color(t.dim).child(msg)))
      .when(live && this.prompting === k.address, (el) => el.child(div().pl(indent + 18).pr(2).child(this.promptBox(t))));
  }

  /** @param {Context} cx */
  render(cx) {
    const t = /** @type {Theme} */ (theme());
    const live = /** @type {Terminal[]} */ (/** @type {unknown} */ (terminals()));
    if (this.showFinished) {
      const key = live.map((k) => k.address).join(" ");
      if (this.fetched !== key && !this.fetching && Date.now() - this.failedAt >= RETRY_MS) this.refreshFinished(cx, key);
    }
    const every = this.showFinished ? [...live, ...this.finished.values()] : live;
    const tree = treeOf(every);
    const shown = members(every, tree);
    const counts = Object.fromEntries(COUNTED.map((s) => [s, 0]));
    for (const k of shown) if (k.state === "live" && counts[statusOf(k)] !== undefined) counts[statusOf(k)]++;
    // Tree order: members with no shown row above them are roots; a folded row keeps its children out.
    const addresses = new Set(shown.map((k) => k.address));
    /** @type {Row[]} */
    const rows = [];
    /**
     * @param {Terminal} k
     * @param {number} depth
     */
    const walk = (k, depth) => {
      const kids = shown.filter((c) => tree.parent.get(c.address) === k.address);
      rows.push({ t: k, depth, kids: kids.length, adopted: tree.adopted.has(k.address) });
      if (!this.folded.has(k.address)) for (const c of kids) walk(c, depth + 1);
    };
    for (const k of shown) if (!addresses.has(tree.parent.get(k.address) ?? "")) walk(k, 0);
    const current = focused()?.terminal ?? null;
    return v_flex()
      .id("root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_color(t.foreground)
      .text_size(12.5)
      .child(this.header(t, counts))
      .when(rows.length === 0, (el) => el.child(div().px(12).py(10).text_size(12).text_color(t.dim).child("No agents are running. Press New agent, or run `herdr-swarm spawn <agent>` in a terminal.")))
      .child(
        v_flex()
          .id("swarm-list")
          .flex_1()
          .min_h(0)
          .px(4)
          .py(4)
          .overflow_y_scrollbar()
          .children(rows.map((r) => this.row(t, r, r.t.address === current))),
      )
      .child(this.footer(t, shown.length - shown.filter((k) => k.state === "live").length));
  }
}
