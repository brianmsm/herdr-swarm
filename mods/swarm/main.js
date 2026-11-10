// The swarm board: every agent of the swarm as a tree (bridges, their
// sub-agents and templated terminals) with counts by status, and per row the
// actions a bridge takes over its socket (docs/bridge-protocol.md) or, for
// anything else, through hc.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { terminals, panes, focused, theme, run, hc, home, readTextFile, notify, nextCommand } from "herdr";
import { call } from "./bridge.js";

// Where bridges write their tokens: ~/.herdr/swarm/<terminal>.token.
const TOKENS = (h) => `${h}/.herdr/swarm`;
const COUNTED = ["working", "blocked", "done", "idle"];
const WORD = { working: "working", blocked: "needs you", done: "done", idle: "idle" };
// A second click on Kill within this long does it.
const ARM_MS = 3000;
const INDENT = 12;
// Finished terminals shown at most, newest first.
const FINISHED_MAX = 40;
// After a failed fetch of the finished terminals, wait this long before trying again.
const RETRY_MS = 5000;

const isBridge = (t) => t?.labels?.["herdr.swarm"] === "acp";
// `program` is Herdr's word for a live terminal, `agent` hc's guess for a finished one.
const agentOf = (t) => t.labels?.["herdr.swarm.agent"] || t.template || t.report?.app || t.program?.name || t.agent || "";
const nameOf = (t) => t.name || t.labels?.where || t.address;
// error needs someone too, so it counts and colours as blocked.
const statusOf = (t) => (t.status === "error" ? "blocked" : t.status || null);

// The swarm: bridges, templated terminals and every terminal whose parent
// chain reaches one of those.
function members(all) {
  const byAddress = new Map(all.map((t) => [t.address, t]));
  const memo = new Map();
  const member = (t, trail) => {
    if (memo.has(t.address)) return memo.get(t.address);
    trail.add(t.address);
    const parent = t.parent && !trail.has(t.parent) ? byAddress.get(t.parent) : null;
    const yes = isBridge(t) || Boolean(t.template) || (parent ? member(parent, trail) : false);
    memo.set(t.address, yes);
    return yes;
  };
  return all.filter((t) => member(t, new Set()));
}

export default class Swarm extends View {
  init(_props, cx) {
    this.showFinished = false;
    this.finished = new Map(); // address -> hc record of a finished terminal
    this.fetched = null; // the live set the finished ones were fetched for
    this.fetching = false; // a fetch is in flight: a render must not start another
    this.failedAt = 0; // when the last fetch failed; retried after RETRY_MS
    this.folded = new Set(); // addresses whose children are hidden
    this.hovered = null; // the row under the pointer
    this.prompting = null; // the row whose prompt box is open
    this.armed = null; // the row whose Kill was clicked once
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

  // Runs an action; what it throws becomes a toast.
  act(cx, title, work) {
    cx.spawn(async (cx) => {
      try {
        await work();
      } catch (e) {
        notify({ title, body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  // One request to a bridge's socket.
  async bridgeCall(t, method, params) {
    const port = Number(t.labels?.["herdr.swarm.port"]);
    if (!port) throw new Error(`${t.address} has no bridge port yet.`);
    const token = (await readTextFile(`${TOKENS(home())}/${t.address}.token`))?.trim();
    if (!token) throw new Error(`No token at ${TOKENS("~")}/${t.address}.token.`);
    return call(port, token, method, params);
  }

  // `hc` with --json: its parsed output, or the error it printed (`{error: {message, hint?}}`).
  // Flags go before `--`: hc rejects flags after it and text that starts with "-" before it.
  async hcCall(args) {
    const dd = args.indexOf("--");
    const r = await hc(dd < 0 ? [...args, "--json"] : [...args.slice(0, dd), "--json", ...args.slice(dd)]);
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

  // terminals() lists live terminals only. Finished ones come from hc when the
  // toggle is on: the list (a summary), then one `hc get` (the full record:
  // labels, parent, template) per address not seen before. `fetched` records
  // the live set only once that succeeded, so a failure is tried again (after
  // RETRY_MS, not on every render) even if the live set never changes.
  refreshFinished(cx, live) {
    if (this.fetching) return;
    this.fetching = true;
    cx.spawn(async (cx) => {
      try {
        const ended = ((await this.hcCall(["ls", "--all"]))?.terminals ?? []).filter((t) => t.state !== "live").slice(-FINISHED_MAX);
        const records = await Promise.all(ended.map(async (t) => this.finished.get(t.address) ?? { ...t, ...(await this.hcCall(["get", t.address])) }));
        this.finished = new Map(records.map((t) => [t.address, t]));
        this.fetched = live;
        this.failedAt = 0;
      } catch (e) {
        this.fetched = null;
        this.failedAt = Date.now();
        notify({ title: "Finished agents", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.fetching = false;
      }
      cx.notify();
    });
  }

  // Click: the pane showing it, else a peek.
  go(t) {
    const shown = panes().some((p) => p.terminal === t.address);
    run(shown ? "pane.focus" : "terminal.peek", { terminal: t.address });
  }

  // An acp tab attached to the bridge, in its own space when it has one.
  open(t) {
    const space = t.labels?.["herdr.space"] || focused()?.space;
    run("tab.new", { name: `${agentOf(t)} ${nameOf(t)}`.trim().slice(0, 40), space, mod: "acp", props: { terminal: t.address } });
  }

  togglePrompt(t, cx) {
    this.prompting = this.prompting === t.address ? null : t.address;
    if (this.prompting) this.input.focus();
    cx.notify();
  }

  submitPrompt(cx) {
    const text = this.input.value().trim();
    const t = terminals().find((k) => k.address === this.prompting);
    if (!text || !t) return;
    this.act(cx, `Prompt ${t.address}`, async () => {
      if (isBridge(t)) await this.bridgeCall(t, "prompt", { text });
      else await this.hcCall(["send", t.address, "--", text]);
      this.input.set_value("");
      this.prompting = null;
    });
  }

  // hc presses the program's stop key and watches; "still_working" is worth a word.
  cancel(t, cx) {
    this.act(cx, `Cancel ${t.address}`, async () => {
      if (isBridge(t)) return this.bridgeCall(t, "cancel", {});
      const r = await this.hcCall(["interrupt", t.address]);
      if (r?.outcome === "still_working") notify({ title: `Cancel ${t.address}`, body: `Still working after ${r.key ?? "the stop key"}.`, level: "warning" });
    });
  }

  // The first click arms the button for ARM_MS; the second one kills.
  kill(t, cx) {
    if (this.armed !== t.address) {
      this.armed = t.address;
      cx.timer.after(ARM_MS, (cx) => {
        if (this.armed !== t.address) return;
        this.armed = null;
        cx.notify();
      });
      return cx.notify();
    }
    this.armed = null;
    this.act(cx, `Kill ${t.address}`, () => (isBridge(t) ? this.bridgeCall(t, "close", {}) : this.hcCall(["kill", t.address])));
  }

  key(e, cx) {
    if (e.key !== "escape" || (!this.prompting && !this.armed)) return;
    this.prompting = null;
    this.armed = null;
    cx.stop_propagation();
    cx.notify();
  }

  // ---- drawing ------------------------------------------------------------------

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
      .bg(primary ? t.solid : danger ? t.ansi1 + "22" : t.raised)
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

  header(t, counts) {
    return h_flex()
      .h(36)
      .flex_none()
      .px(10)
      .gap(10)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .children(
        COUNTED.map((st) =>
          h_flex()
            .id(`swarm-count-${st}`)
            .gap(4)
            .items_center()
            .tooltip(`${counts[st]} ${WORD[st]}`)
            .child(div().size(7).rounded(4).flex_none().bg(counts[st] ? t[st] : t.dim + "55"))
            .child(div().text_size(11.5).text_color(counts[st] ? t.foreground : t.dim).child(String(counts[st]))),
        ),
      )
      .child(div().flex_1())
      .child(this.button("swarm-new", "New agent", t, () => run("mod.open", { name: "acp-new" }), "primary"));
  }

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

  actions(t, k) {
    const armed = this.armed === k.address;
    return h_flex()
      .gap(4)
      .items_center()
      .when(isBridge(k), (el) => el.child(this.button(`swarm-open-${k.address}`, "Open", t, () => this.open(k))))
      .child(this.button(`swarm-prompt-${k.address}`, "Prompt", t, (_e, cx) => this.togglePrompt(k, cx)))
      .child(this.button(`swarm-cancel-${k.address}`, "Cancel", t, (_e, cx) => this.cancel(k, cx)))
      .child(this.button(`swarm-kill-${k.address}`, armed ? "Sure?" : "Kill", t, (_e, cx) => this.kill(k, cx), "danger"));
  }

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
          .when(Boolean(kind), (el) => el.child(div().flex_none().px(5).h(16).rounded(4).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child(`blocked: ${kind}`)))
          .when(Number(k.turn) > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${k.turn}`))),
      )
      .when(hovered, (el) => el.child(div().pl(indent + 18).child(this.actions(t, k))))
      .when(!hovered && Boolean(msg), (el) => el.child(div().pl(indent + 18).truncate().text_size(11).text_color(t.dim).child(msg)))
      .when(live && this.prompting === k.address, (el) => el.child(div().pl(indent + 18).pr(2).child(this.promptBox(t))));
  }

  render(cx) {
    const t = theme();
    const live = terminals();
    if (this.showFinished) {
      const key = live.map((k) => k.address).join(" ");
      if (this.fetched !== key && !this.fetching && Date.now() - this.failedAt >= RETRY_MS) this.refreshFinished(cx, key);
    }
    const shown = members(this.showFinished ? [...live, ...this.finished.values()] : live);
    const counts = Object.fromEntries(COUNTED.map((s) => [s, 0]));
    for (const k of shown) if (k.state === "live" && counts[statusOf(k)] !== undefined) counts[statusOf(k)]++;
    // Tree order: members whose parent isn't shown are roots; a folded row keeps its children out.
    const addresses = new Set(shown.map((k) => k.address));
    const rows = [];
    const walk = (k, depth) => {
      const kids = shown.filter((c) => c.parent === k.address);
      rows.push({ t: k, depth, kids: kids.length });
      if (!this.folded.has(k.address)) for (const c of kids) walk(c, depth + 1);
    };
    for (const k of shown) if (!k.parent || !addresses.has(k.parent)) walk(k, 0);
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
