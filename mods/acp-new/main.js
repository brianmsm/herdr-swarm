// The spawn dialog: pick an agent, its model and effort, a task, a permission
// mode and a folder, and whether it is a shepherd (`herdr-swarm run
// --shepherd`); Spawn opens a tab whose only pane is the acp mod, which
// starts the bridge. The models and efforts come from what the agent offered
// at its last start (~/.herdr/swarm/agents/<agent>.json, written by the
// bridge); an agent that has not run yet has none to pick.
// Opened from a space on another machine, the agent runs there: the agent
// list, the records and the folder are that machine's, and the Folder field
// names it. A machine the pane cannot reach (hc gets there through a command,
// not ssh, so `herdr-swarm tunnel` refuses it) is named as such and Spawn is off.
// Open with openOverlay({ mod: "acp-new", kind: "dialog" }); props
// `{ shepherd: true }` open it with the Shepherd switch on.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, hc, focused, panes, spaces, home, run, props, closeOverlay, theme, readTextFile, terminals } from "herdr";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {import("gpui-kit").AsyncContext} AsyncContext */
/** @typedef {import("gpui-kit").KeyEvent} KeyEvent */
/** Theme colours are hex, which the colour setters want; `theme()` only says `string`. */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** An agent to offer: a row of `herdr-swarm agents --json` boiled down, or the mock. */
/** @typedef {{ name: string, description: string, installed: boolean, mock?: boolean }} Agent */
/**
 * A row of `herdr-swarm agents --json` (src/agents.ts `AgentStatus`), read leniently:
 * another shape may name the agent `id`, say `available`, or carry a `title`.
 * @typedef {{ name?: string, id?: string, installed?: boolean, available?: boolean, install?: string, description?: string, title?: string, command?: string | string[] }} AgentRow
 */
/** One value of a config option; `group` is the name of the group the agent listed it under. */
/** @typedef {{ value: string, name: string, description?: string, group?: string }} ConfigValue */
/** One of an agent's session config options, as the bridge recorded it (src/state.ts `ConfigOption`). */
/** @typedef {{ id: string, name: string, category: string | null, type: "select" | "boolean", current: string | boolean, options: ConfigValue[] }} ConfigOption */
/** @typedef {{sessionId:string, cwd:string, title:string|null, updatedAt:string|null, additionalDirectories:string[]}} SessionRow */
/** @typedef {{loadSession:boolean,sessions:SessionRow[],nextCursor:string|null}} SessionPage */
/** What the dialog lets the person pick; the bridge finds the option by its category. */
/** @typedef {"model" | "effort"} Pick */
/** What a `catch` holds: an Error, or whatever was thrown. */
/** @typedef {{ message?: string }} Thrown */

/** @param {string} machine */
const INSTALL_THERE = (machine) => `In the herdr-swarm repo on this computer run \`script/install-remote ${machine}\`: it puts herdr-swarm on ${machine} as ~/.local/bin/herdr-swarm.`;
const INSTALL = "In the herdr-swarm repo run `pnpm install && script/install`: it builds herdr-swarm and installs it as ~/.local/bin/herdr-swarm, which must be on your PATH.";
/** @type {Agent} */
const MOCK = { name: "mock", description: "A canned bridge for trying the pane (tools/mock-bridge.mjs)", installed: true, mock: true };

// Where a bridge records what its agent offers: ~/.herdr/swarm/agents/<agent>.json,
// under the home folder `at` (this computer's, or the machine's).
/**
 * @param {string} at
 * @param {string} agent
 */
const CACHE = (at, agent) => `${at}/.herdr/swarm/agents/${agent.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
// What script/install-remote writes on a machine, from the home folder `exec` runs in
// there: a core whose PATH lacks ~/.local/bin does not find the bare name.
const WRAPPER = ".local/bin/herdr-swarm";
/** @type {Record<Pick, string>} */
const CATEGORY = { model: "model", effort: "thought_level" };
/** @type {Record<Pick, string>} */
const LABEL = { model: "Model", effort: "Effort" };

/**
 * The options in an agent's record, or null when there is none to read.
 * @param {string | null} text
 * @returns {ConfigOption[] | null}
 */
function parseCache(text) {
  if (!text) return null;
  try {
    // JSON.parse: `{ agent, version, at, config }` (src/agents.ts `AgentCache`).
    const config = JSON.parse(text)?.config;
    return Array.isArray(config) ? config : null;
  } catch {
    return null;
  }
}

/**
 * `herdr-swarm agents --json` as a list of { name, description, installed }.
 * @param {string} text
 * @returns {Agent[]}
 */
function parseAgents(text) {
  // JSON.parse: a list, `{ agents: [...] }`, or a map by name.
  const raw = JSON.parse(text);
  /** @type {AgentRow[]} */
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.agents) ? raw.agents : Object.entries(raw ?? {}).map(([name, v]) => ({ name, ...(v ?? {}) }));
  return list
    .map((a) => ({
      name: String(a?.name ?? a?.id ?? ""),
      installed: a?.installed !== false && a?.available !== false,
      // What it runs, or how to get it when it is missing.
      description: String((a?.installed === false && a?.install) || a?.description || a?.title || (Array.isArray(a?.command) ? a.command.join(" ") : (a?.command ?? ""))),
    }))
    .filter((a) => a.name);
}

/**
 * Why `herdr-swarm tunnel` refuses `machine`, in its words (src/tunnel.ts
 * `sshTarget`), or null when it would start: the pane reaches a bridge on
 * another machine through ssh only.
 * @param {string} machine
 * @param {unknown} listing `hc machine ls --json`, parsed
 * @returns {string | null}
 */
function noTunnel(machine, listing) {
  const all = /** @type {{ machines?: unknown } | null} */ (listing)?.machines;
  /** @type {{ name?: unknown, target?: unknown, via?: unknown }[]} */
  const machines = Array.isArray(all) ? all.filter(Boolean) : [];
  const found = machines.find((m) => m.name === machine);
  if (!found) return `unknown machine ${machine} (hc machine ls: ${machines.map((m) => m.name).join(", ") || "none"}): no tunnel`;
  if (found.via !== undefined && found.via !== null && found.via !== false) return `machine ${machine} is reached through a command, not ssh: no tunnel`;
  if (typeof found.target !== "string" || !found.target) return `hc machine ls names no ssh target for ${machine}: no tunnel`;
  return null;
}

export default class AcpNew extends View {
  /**
   * @param {import("gpui-shell").Props | undefined} _props
   * @param {AsyncContext} cx
   */
  init(_props, cx) {
    /** @type {Agent[] | null | undefined} */
    this.agents = undefined; // undefined: looking; null: herdr-swarm missing
    this.failure = ""; // herdr-swarm ran and failed
    /** @type {string | null} */
    this.agent = null;
    /** @type {"bypass" | "parent"} */
    this.permissions = "bypass";
    this.permissionsPicked = false;
    /** @type {boolean} */
    this.shepherd = props()?.shepherd === true; // start it with --shepherd
    /** @type {Map<string, ConfigOption[] | null>} */
    this.offers = new Map(); // agent -> what it offered at its last start; null: it has not run
    /** @type {string | null} */
    this.model = null; // null: the agent's default, nothing passed
    /** @type {string | null} */
    this.effort = null;
    /** @type {Pick | null} */
    this.choosing = null; // the selector whose values take the list's place
    this.filter = ""; // what is typed in the value picker's filter box
    this.filterFocused = false;
    this.error = "";
    this.resumeMode = false;
    this.resumeAll = false;
    this.resumeSupported = false;
    this.resumeLoading = false;
    this.resumeGeneration = 0;
    this.resumeQueryCwd = "";
    /** @type {SessionRow[]} */
    this.resumeRows = [];
    /** @type {string|null} */
    this.resumeCursor = null;
    /** @type {SessionRow|null} */
    this.resumeSelected = null;
    this.resumeSearch = InputState.new({ placeholder: "Filter loaded sessions…" });
    this.resumeSearch.on("change", (_e,cx) => cx.notify());
    this.noPane = ""; // why the pane could not reach an agent on this machine: nothing is spawned there
    const f = focused();
    const tab = f?.tab;
    const space = spaces().find((s) => s.id === f?.space);
    /** @type {string | null} */
    this.machine = space?.machine ?? null; // the focused space's machine: the agent runs there (null: here)
    /** @type {string | null} */
    this.there = this.machine ? null : home(); // the home folder where the agent runs, once known
    const machine = this.machine;
    // On a machine the folders are that machine's: "~" is its home, which the pane expands there.
    const cwd = panes().find((p) => p.tab === tab && p.cwd)?.cwd || (machine ? space?.folder || "~" : space?.folder || spaces().find((s) => s.active)?.folder || home());
    this.task = TextareaState.new({ placeholder: "What should it do? Optional.", rows: 3 });
    this.taskFocused = false;
    this.task.on("focus", (_e, cx) => {
      this.taskFocused = true;
      cx.notify();
    });
    this.task.on("blur", (_e, cx) => {
      this.taskFocused = false;
      cx.notify();
    });
    this.folder = InputState.new({ value: cwd, placeholder: "folder" });
    this.folderFocused = false;
    this.folder.on("focus", (_e, cx) => {
      this.folderFocused = true;
      cx.notify();
    });
    this.folder.on("blur", (_e, cx) => {
      this.folderFocused = false;
      cx.notify();
    });
    this.folder.on("submit", (_e, cx) => this.spawn(cx));
    // One filter box shared by the Model and Effort pickers: many agents
    // (OpenRouter) offer hundreds of values, so the list must be searchable.
    this.values = InputState.new({ placeholder: "Filter values…" });
    this.values.on("change", (_e, cx) => {
      this.filter = this.values.value().trim().toLowerCase();
      cx.notify();
    });
    this.values.on("focus", (_e, cx) => {
      this.filterFocused = true;
      cx.notify();
    });
    this.values.on("blur", (_e, cx) => {
      this.filterFocused = false;
      cx.notify();
    });
    this.handle = cx.focus_handle();
    this.task.focus();
    cx.timer.after(600, () => {
      if (!this.resumeMode && !this.choosing) this.task.focus();
    });
    if (machine)
      cx.spawn(async (cx) => {
        // Only a plain answer turns Spawn off; when hc cannot say, the pane asks again and refuses itself.
        const r = await hc(["machine", "ls", "--json"]).catch(/** @returns {null} */ () => null);
        if (r?.code !== 0) return;
        try {
          // JSON.parse: `{ machines: [{ name, target, via }] }`.
          this.noPane = noTunnel(machine, JSON.parse(r.stdout)) ?? "";
        } catch {
          return;
        }
        if (this.noPane) cx.notify();
      });
    cx.spawn(async (cx) => {
      const on = machine ? { on: machine } : undefined;
      // The mock is a file of the repo on this computer: not offered on a machine.
      const mock = machine ? [] : [MOCK];
      let r;
      try {
        r = await exec("herdr-swarm", ["agents", "--json"], on).catch((e) => {
          if (!machine) throw e;
          return exec(WRAPPER, ["agents", "--json"], on);
        });
      } catch (e) {
        // Only a program that cannot start is missing.
        this.agents = null;
        this.missing = String(/** @type {Thrown} */ (e)?.message ?? e);
        this.agent = machine ? null : MOCK.name;
        return cx.notify();
      }
      try {
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `herdr-swarm exited ${r.code}`);
        this.agents = [...parseAgents(r.stdout), ...mock];
      } catch (e) {
        this.failure = String(/** @type {Thrown} */ (e)?.message ?? e);
        this.agents = mock;
      }
      this.agent = this.agents.find((a) => a.installed)?.name ?? null;
      cx.notify();
      if (machine) {
        // The records are under that machine's home.
        const h = await exec("sh", ["-c", 'printf %s "$HOME"'], on).catch(/** @returns {null} */ () => null);
        this.there = (h?.code === 0 && h.stdout.trim()) || null;
      }
      const there = this.there;
      for (const a of this.agents) {
        if (!a.installed) continue;
        /** @type {string | null} */
        let text = null;
        try {
          if (there) text = await readTextFile(CACHE(there, a.name), on);
        } catch {
          // No record: the agent has not run here.
        }
        this.offers.set(a.name, parseCache(text));
        cx.notify();
      }
    });
  }

  /**
   * The chosen agent's model (or effort) option, when it has run here and has one.
   * @param {Pick} key
   * @returns {ConfigOption | null}
   */
  option(key) {
    const config = (this.agent ? this.offers.get(this.agent) : null) ?? [];
    const o = config.find((k) => k?.category === CATEGORY[key]) ?? config.find((k) => k?.id === key);
    return o && o.type === "select" && Array.isArray(o.options) && o.options.length > 0 ? o : null;
  }

  close() {
    this.resumeGeneration++;
    closeOverlay(props().overlay);
  }

  /** @param {Context} cx */
  newSession(cx) {
    const wasResume = this.resumeMode;
    this.resumeMode = false;
    if (wasResume && !this.permissionsPicked) this.permissions = "bypass";
    this.resumeGeneration++;
    this.resumeLoading = false;
    this.resumeSelected = null;
    this.error = "";
    if (wasResume) this.task.focus();
    cx.notify();
  }

  /** @param {Context} cx @param {boolean} [more] */
  loadSessions(cx, more = false) {
    if (!this.agent || this.agent === "mock" || this.machine) return;
    if (more && (!this.resumeCursor || this.resumeLoading)) return;
    const generation = ++this.resumeGeneration;
    const agent = this.agent;
    const entering = !this.resumeMode;
    this.resumeMode = true;
    if (entering && !this.permissionsPicked) this.permissions = "parent";
    this.resumeLoading = true;
    this.error = "";
    this.choosing = null;
    if (!more) {
      this.resumeRows = [];
      this.resumeSelected = null;
      this.resumeSupported = false;
      this.resumeCursor = null;
      this.resumeSearch.set_value("");
      this.resumeQueryCwd = (this.folder.value().trim() || home()).replace(/^~(?=\/|$)/, home());
      this.resumeSearch.focus();
    }
    const cursor = this.resumeCursor;
    const args = ["sessions", agent, "--json", `--cwd=${this.resumeQueryCwd}`];
    if (this.resumeAll) args.push("--all");
    if (more && cursor) args.push(`--cursor=${cursor}`);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const r = await exec("herdr-swarm", args);
        if (generation !== this.resumeGeneration) return;
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "Session listing failed");
        const page = /** @type {SessionPage} */ (JSON.parse(r.stdout));
        if (!Array.isArray(page.sessions)) throw new Error("Invalid session list");
        this.resumeSupported = page.loadSession === true;
        const existing = new Set(this.resumeRows.map(s => s.sessionId));
        this.resumeRows.push(...page.sessions.filter(s => s.sessionId && s.cwd && !existing.has(s.sessionId)));
        this.resumeCursor = page.nextCursor ?? null;
        if (!this.resumeSupported) this.error = "This agent cannot load prior history via ACP.";
      } catch (e) {
        if (generation === this.resumeGeneration) this.error = String(/** @type {Thrown} */ (e)?.message ?? e);
      } finally {
        if (generation === this.resumeGeneration) { this.resumeLoading = false; cx.notify(); }
      }
    });
  }

  /** @param {string} id */
  liveSession(id) {
    return terminals().find(t => t.state === "live" && t.labels?.["herdr.swarm.session"] === id);
  }

  /** @param {Theme} t @param {(id:string,label:string,primary:boolean,action:(cx:Context)=>void,off?:boolean)=>any} button */
  sessionPicker(t, button) {
    const query = this.resumeSearch.value().trim().toLowerCase();
    const rows = this.resumeRows.filter(s => !query || [s.title ?? "", s.cwd, s.sessionId].some(v=>v.toLowerCase().includes(query)));
    return v_flex().flex_none().min_h(0).gap(4)
      .child(h_flex().items_center().gap(6)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.resumeAll ? "All projects" : this.resumeQueryCwd))
        .child(button("session-scope", this.resumeAll ? "This folder" : "All projects", false, cx=>{ this.resumeAll=!this.resumeAll; this.loadSessions(cx); }, this.resumeLoading))
        .child(button("session-refresh","Refresh",false,cx=>this.loadSessions(cx),this.resumeLoading)))
      .child(div().h(28).px(6).rounded(6).border_1().border_color(t.input).child(Input.new(this.resumeSearch).w_full().h_full()))
      .child(v_flex().id("resume-list").h(132).overflow_y_scrollbar().gap(2)
        .when(!rows.length,el=>el.child(div().px(8).py(6).text_color(t.dim).text_size(11.5).child(this.resumeLoading ? "Listing sessions…" : "No matching sessions on loaded pages.")))
        .children(rows.map(s => {
          const live = this.liveSession(s.sessionId), on = this.resumeSelected?.sessionId === s.sessionId;
          return v_flex().id("resume-"+s.sessionId).flex_none().min_h(34).px(7).py(3).rounded(5)
            .when(on,el=>el.bg(t.selected))
            .when(!live && this.resumeSupported,el=>el.cursor_pointer().hover(h=>h.bg(t.hover)).on_click((_e,cx)=>{
              this.resumeSelected=s; this.folder.set_value(s.cwd); this.error=""; cx.notify();
            }))
            .child(h_flex().items_center().gap(5)
              .child(div().flex_1().min_w(0).truncate().text_color(live?t.dim:t.foreground).child(s.title || s.sessionId))
              .when(Boolean(live),el=>el.child(div().text_size(10).text_color(t.dim).child("Already open"))))
            .child(div().text_size(10).text_color(t.dim).truncate().child(s.cwd + (s.updatedAt ? " · "+s.updatedAt.slice(0,10) : "")));
        })))
      .child(h_flex().items_center().gap(5)
        .child(div().flex_1().text_size(10.5).text_color(t.dim).child(this.resumeLoading ? "Loading…" : this.resumeRows.length+" sessions loaded"))
        .when(Boolean(this.resumeCursor),el=>el.child(button("session-more","More",false,cx=>this.loadSessions(cx,true),this.resumeLoading))));
  }

  /** @param {Context} cx */
  spawn(cx) {
    // The button is off; this is what ⌘↵ meets.
    if (this.noPane) return;
    const agent = this.agent;
    if (!agent) {
      this.error = "Pick an agent.";
      return cx.notify();
    }
    const selected = this.resumeMode ? this.resumeSelected : null;
    if (this.resumeMode && (!selected || !this.resumeSupported || this.resumeLoading)) {
      this.error = "Select a session that can be loaded.";
      return cx.notify();
    }
    if (selected && this.liveSession(selected.sessionId)) {
      this.error = "This session is already running. Open its existing view from Swarm.";
      return cx.notify();
    }
    const task = selected ? "" : this.task.value().trim();
    // "~" on a machine whose home is not known yet stays "~": the pane expands it there.
    const cwd = selected?.cwd ?? (this.folder.value().trim() || "~").replace(/^~(?=\/|$)/, this.there ?? "~");
    const f = focused();
    const name = `${this.shepherd ? "shepherd " : ""}${agent} ${selected ? "resume · " + (selected.title || selected.sessionId).slice(0,24) : task.slice(0, 24)}`.trim();
    // Only what this agent offers: a choice made for another agent is not passed on.
    const model = !selected && this.option("model") ? (this.model ?? undefined) : undefined;
    const effort = !selected && this.option("effort") ? (this.effort ?? undefined) : undefined;
    this.close();
    run("tab.new", { name, space: f?.space, mod: "acp", props: { spawn: { agent, task: task || undefined, permissions: this.permissions, cwd, shepherd: this.shepherd || undefined, model, effort, resume: selected?.sessionId, additionalDirectories: selected?.additionalDirectories } } });
  }

  /** Empties the value picker's filter box. */
  clearFilter() {
    this.filter = "";
    this.values.set_value("");
  }

  /**
   * Leaves the value picker. Its filter box goes with it, so the keyboard
   * returns to the task: a focus left on a box that is gone reaches no key
   * handler, and neither Esc nor ⌘↵ would do anything.
   */
  closeValues() {
    this.choosing = null;
    this.clearFilter();
    this.task.focus();
  }

  /**
   * @param {KeyEvent} e
   * @param {Context} cx
   */
  key(e, cx) {
    if (e.key === "escape") {
      // Clear a filter, then leave an open list, then leave the dialog.
      if (this.choosing && this.filter) {
        this.clearFilter();
        this.values.focus();
      } else if (this.choosing) this.closeValues();
      else this.close();
      cx.notify();
      return cx.stop_propagation();
    }
    if (e.key === "enter" && (e.modifiers.platform || e.modifiers.control)) {
      this.spawn(cx);
      return cx.stop_propagation();
    }
  }

  /**
   * @param {Theme} t
   * @param {string} text
   */
  field(t, text) {
    return div().text_size(11.5).text_color(t.dim).child(text);
  }

  /**
   * @param {Theme} t
   * @param {string} id
   * @param {string} label
   * @param {"bypass" | "parent"} value
   * @param {string} hint
   */
  radio(t, id, label, value, hint) {
    const on = this.permissions === value;
    return h_flex()
      .id(id)
      .h(26)
      .px(9)
      .gap(6)
      .items_center()
      .rounded(6)
      .border_1()
      .border_color(on ? t.accent : t.input)
      .bg(on ? t.selected : t.raised)
      .text_color(on ? t.foreground : t.muted)
      .cursor_pointer()
      .hover((h) => h.bg(t.hover))
      .on_click((_e, cx) => {
        this.permissions = value;
        this.permissionsPicked = true;
        cx.notify();
      })
      .child(div().size(8).rounded(4).flex_none().when(on, (el) => el.bg(t.accent)).when(!on, (el) => el.border(1.5).border_color(t.dim)))
      .child(div().child(label))
      .child(div().text_size(10.5).text_color(t.dim).child(hint));
  }

  /**
   * The Shepherd switch: on, the agent starts as a shepherd.
   * @param {Theme} t
   */
  shepherdSwitch(t) {
    const on = this.shepherd;
    return h_flex()
      .id("acp-new-shepherd")
      .h(30)
      .flex_none()
      .gap(7)
      .items_center()
      .cursor_pointer()
      .text_color(on ? t.foreground : t.muted)
      .hover((h) => h.text_color(t.foreground))
      .tooltip("A shepherd runs a group of agents: it spawns or adopts them and is woken by their events.")
      .on_click((_e, cx) => {
        this.shepherd = !on;
        cx.notify();
      })
      .child(
        h_flex()
          .w(26)
          .h(14)
          .px(2)
          .flex_none()
          .items_center()
          .rounded(7)
          .bg(on ? t.accent : `${t.dim}55`)
          .when(on, (el) => el.justify_end())
          .child(div().size(10).rounded(5).flex_none().bg(on ? t.solid_foreground : t.muted)),
      )
      .child(div().text_size(12).child("Shepherd"));
  }

  /** @param {Theme} t */
  agentList(t) {
    if (this.agents === undefined) return div().px(8).py(6).text_color(t.dim).child("Asking herdr-swarm for its agents…");
    const list = this.agents ?? (this.machine ? [] : [MOCK]);
    return v_flex()
      .id("acp-new-agents")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .gap(1)
      .children(
        list.map((a) => {
          const on = this.agent === a.name;
          return h_flex()
            .id(`acp-new-agent-${a.name}`)
            .h(26)
            .flex_none()
            .px(8)
            .gap(8)
            .items_center()
            .rounded(6)
            .when(on, (el) => el.bg(t.selected))
            .when(a.installed, (el) =>
              el
                .cursor_pointer()
                .hover((h) => h.bg(t.hover))
                .on_click((_e, cx) => {
                  // Another agent offers other values: back to its defaults.
                  if (this.agent !== a.name) {
                    this.model = this.effort = null;
                    this.newSession(cx);
                  }
                  this.agent = a.name;
                  this.error = "";
                  cx.notify();
                }),
            )
            .child(div().w(12).flex_none().text_color(t.accent).child(on ? "●" : ""))
            .child(div().flex_none().text_color(a.installed ? t.foreground : t.dim).child(a.name))
            .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(a.description ?? ""))
            .child(div().flex_none().text_size(10.5).text_color(a.installed ? (a.mock ? t.dim : t.done) : t.blocked).child(a.installed ? (a.mock ? "dev" : "installed") : "not installed"));
        }),
      );
  }

  /**
   * The Model and Effort selectors of the chosen agent, or why there are none.
   * @param {Theme} t
   */
  selectors(t) {
    const row = h_flex().h(26).flex_none().gap(8).items_center();
    if (!this.agent || this.agents === undefined) return row;
    /** @type {Pick[]} */
    const keys = ["model", "effort"];
    const shown = keys.filter((k) => this.option(k));
    if (!shown.length) {
      const known = this.offers.get(this.agent);
      const hint = known === undefined ? "" : known === null ? "Model and effort appear here after this agent's first run." : "This agent offers no model or effort to pick.";
      return row.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(hint));
    }
    return row.children(
      shown.map((key) => {
        const option = this.option(key);
        const value = key === "model" ? this.model : this.effort;
        const on = this.choosing === key;
        const label = value === null ? "agent default" : (option.options.find((v) => v.value === value)?.name ?? value);
        return h_flex()
          .id(`acp-new-${key}`)
          .h(26)
          .px(9)
          .gap(6)
          .min_w(0)
          .items_center()
          .rounded(6)
          .border_1()
          .border_color(on ? t.accent : t.input)
          .bg(on ? t.selected : t.raised)
          .cursor_pointer()
          .hover((h) => h.bg(t.hover))
          .on_click((_e, cx) => {
            if (on) this.closeValues();
            else {
              this.choosing = key;
              this.clearFilter();
              this.values.focus();
              cx.timer.after(80, () => this.choosing === key && this.values.focus());
            }
            cx.notify();
          })
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(LABEL[key]))
          .child(div().min_w(0).truncate().text_color(value === null ? t.muted : t.foreground).child(label))
          .child(div().flex_none().text_size(9).text_color(t.dim).child(on ? "▴" : "▾"));
      }),
    );
  }

  /**
   * The values of the open selector, in the agent list's place: "agent
   * default" first, then what the agent offered. A filter box keeps long
   * lists (OpenRouter has hundreds) searchable; a click chooses and closes.
   * @param {Theme} t
   * @param {Pick} key
   */
  valueList(t, key) {
    const option = this.option(key);
    const value = key === "model" ? this.model : this.effort;
    /** @type {{ value: string | null, name: string, description?: string, group?: string }[]} */
    const all = [{ value: null, name: "agent default", description: `whatever ${this.agent} starts on` }, ...option.options];
    // "agent default" stays reachable only while it matches; otherwise the
    // filter shows exactly the values that contain what was typed.
    const values = this.filter ? all.filter((v) => `${v.name} ${v.value ?? ""} ${v.group ?? ""} ${v.description ?? ""}`.toLowerCase().includes(this.filter)) : all;
    /** @type {string | undefined} */
    let group;
    return v_flex()
      .id("acp-new-values")
      .flex_1()
      .min_h(0)
      .gap(1)
      .child(
        div()
          .id("acp-new-filter")
          .h(26)
          .flex_none()
          .px(8)
          .flex()
          .items_center()
          .rounded(6)
          .border_1()
          .border_color(this.filterFocused ? t.accent : t.input)
          .bg(t.background)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.values).h_full().flex_1().min_w(0).text_size(12).text_color(t.foreground))
          // Clears the filter without the keyboard, whatever Esc does in the host.
          .when(Boolean(this.values.value()), (el) =>
            el.child(
              div()
                .id("acp-new-filter-clear")
                .flex_none()
                .px(4)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((h) => h.text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.clearFilter();
                  this.values.focus();
                  cx.notify();
                })
                .child("×"),
            ),
          ),
      )
      .when(!values.length, (el) => el.child(div().flex_none().px(8).py(6).text_size(11.5).text_color(t.dim).child("No values match.")))
      .child(
        v_flex()
          .id("acp-new-value-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .gap(1)
          .children(
            values.flatMap((v, i) => {
              const on = value === v.value;
              const row = h_flex()
                .id(`acp-new-value-${i}`)
                .h(26)
                .flex_none()
                .px(8)
                .gap(8)
                .items_center()
                .rounded(6)
                .when(on, (el) => el.bg(t.selected))
                .cursor_pointer()
                .hover((h) => h.bg(t.hover))
                .on_click((_e, cx) => {
                  if (key === "model") this.model = v.value;
                  else this.effort = v.value;
                  this.closeValues();
                  cx.notify();
                })
                .child(div().w(12).flex_none().text_color(t.accent).child(on ? "●" : ""))
                .child(div().flex_none().text_color(v.value === null ? t.muted : t.foreground).child(v.name ?? v.value))
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(v.description ?? ""));
              // The agent's own grouping, as a heading where the group changes.
              if (v.group === group) return [row];
              group = v.group;
              return v.group ? [div().flex_none().px(8).pt(4).text_size(10.5).text_color(t.dim).child(v.group), row] : [row];
            }),
          ),
      );
  }

  render() {
    const t = /** @type {Theme} */ (theme());
    const choosing = this.choosing && this.option(this.choosing) ? this.choosing : null;
    /** @param {boolean} focusedNow */
    const box = (focusedNow) => div().rounded(7).border_1().border_color(focusedNow ? t.accent : t.input).bg(t.background);
    /**
     * @param {string} id
     * @param {string} label
     * @param {boolean} primary
     * @param {(cx: Context) => void} action
     * @param {boolean} [off] shown, and does nothing
     */
    const button = (id, label, primary, action, off) =>
      h_flex()
        .id(id)
        .h(30)
        .px(14)
        .items_center()
        .rounded(8)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12.5)
        .when(Boolean(off), (el) => el.opacity(0.4))
        .when(!off, (el) =>
          el
            .cursor_pointer()
            .hover((h) => h.opacity(0.88))
            .on_click((_e, cx) => action(cx)),
        )
        .child(label);
    return v_flex()
      .id("acp-new")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .min_h(0)
      .p(16)
      .gap(8)
      .bg(t.popover)
      .text_color(t.foreground)
      .text_size(13)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("New agent")).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(this.field(t, choosing ? `${LABEL[choosing]} for ${this.agent}` : "Agent"))
      .when(this.agents === null, (el) =>
        el.child(
          v_flex()
            .gap(2)
            .px(8)
            .py(6)
            .rounded(7)
            .bg(t.raised)
            .text_size(11.5)
            .child(div().text_color(t.blocked).child(this.machine ? `herdr-swarm is not installed on ${this.machine}, so no agent can start there.` : "herdr-swarm is not installed, so only the mock is available."))
            .child(div().text_size(11).text_color(t.dim).child(this.missing ?? ""))
            .child(div().text_color(t.muted).child(this.machine ? INSTALL_THERE(this.machine) : INSTALL)),
        ),
      )
      .when(Boolean(this.noPane), (el) =>
        el.child(
          v_flex()
            .gap(2)
            .px(8)
            .py(6)
            .rounded(7)
            .bg(t.raised)
            .text_size(11.5)
            .child(div().text_color(t.blocked).child(`No agent pane on ${this.machine}: ${this.noPane}.`))
            .child(div().text_color(t.muted).child(`The pane reaches an agent on another machine through ssh. Start one from a terminal instead: herdr-swarm spawn <agent> --on ${this.machine}.`)),
        ),
      )
      .when(Boolean(this.failure), (el) => el.child(div().px(8).py(6).rounded(7).bg(t.raised).text_size(11.5).text_color(t.blocked).child(`herdr-swarm agents --json failed: ${this.failure}`)))
      .child(
        choosing
          ? div().flex_1().min_h(120).flex().child(this.valueList(t, choosing).w_full())
          : div().h(this.agents ? Math.min(5, this.agents.length) * 27 + 4 : 30).flex_none().flex().child(this.agentList(t).w_full()),
      )
      .child(h_flex().gap(6).items_center()
        .child(this.field(t,"Session"))
        .child(button("session-new","New session",!this.resumeMode,cx=>this.newSession(cx)))
        .child(button("session-resume","Resume session",this.resumeMode,cx=>this.loadSessions(cx),!this.agent || this.agent==="mock" || Boolean(this.machine))))
      .when(!this.resumeMode, el=>el.child(this.selectors(t))
        .child(this.field(t,"Task"))
        .child(box(this.taskFocused).flex_none().px(8).py(4).child(Textarea.new(this.task).w_full().text_size(12.5).text_color(t.foreground))))
      .when(this.resumeMode,el=>el.child(this.sessionPicker(t,button)))
      .child(
        h_flex()
          .gap(16)
          .items_end()
          .child(
            v_flex()
              .gap(6)
              .child(this.field(t, "Permissions"))
              .child(h_flex().gap(6).child(this.radio(t, "acp-new-bypass", "Bypass", "bypass", "answers itself")).child(this.radio(t, "acp-new-parent", "Parent", "parent", "asks you"))),
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .child(this.field(t, this.machine ? `Folder on ${this.machine}` : "Folder"))
              .child(box(this.folderFocused).h(28).px(8).flex().items_center().child(Input.new(this.folder).w_full().h_full().text_size(12).text_color(t.foreground))),
          ),
      )
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
      // The picker takes the free height; without it this keeps the buttons at the bottom.
      .when(!choosing, (el) => el.child(div().flex_1().min_h(8)))
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(8)
          .child(this.shepherdSwitch(t))
          .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(this.noPane ? "esc close" : "⌘↵ spawn · esc close"))
          .child(button("acp-new-cancel", "Cancel", false, () => this.close()))
          .child(button("acp-new-spawn", this.resumeMode ? "Resume" : "Spawn", true, (cx) => this.spawn(cx), Boolean(this.noPane) || (this.resumeMode && (!this.resumeSelected || this.resumeLoading || !this.resumeSupported)))),
      );
  }
}
