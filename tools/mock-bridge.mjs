#!/usr/bin/env node
// A stand-in for `herdr-swarm run` that speaks docs/bridge-protocol.md without
// an agent, for developing the mods. Node 24, no dependencies.
//
//   hc run --bg --label herdr.space=<id> --label herdr.tab=<id> -- \
//     node tools/mock-bridge.mjs [--permissions bypass|parent] [--task "..."] [--agent mock] [--model ID] [--effort ID] [--shepherd [--loop]]
//
// Each prompt streams one canned turn: a thought, a markdown answer in chunks
// over about two seconds, a three-item plan, an edit tool call that goes
// pending → in_progress → completed with a small diff, a command tool call
// with text output, then `turn.end end_turn`. With `--permissions parent` the
// edit asks for permission first (all four option kinds) and waits.
// `--pace 2` runs the turn at half speed. A prompt that says "background" is
// followed, two seconds after its turn, by a turn of the agent's own
// (`source: "agent"`, no prompt), as Claude Code goes on by itself when a
// background task it started ends.
// `--resume ID` simulates ACP history replay: sends one session.loaded snapshot
// after startup, with that session ID and a canned historical turn.
//
// It offers config options as an agent does (`State.config`): a model in two
// groups, an effort and a mode; `config.set` changes one, `--model` and
// `--effort` start on one, and what it offers is recorded in
// ~/.herdr/swarm/agents/<agent>.json like a bridge's, so the spawn dialog
// has something to pick from after the mock's first run.
//
// `--shepherd` makes it a shepherd, for the shepherd mod: `State.shepherd`,
// three scripted members (`mock-1` and `mock-2` bridges as children, `mock-3`
// a TUI agent, adopted) and a trickle of their events (joined, done, blocked
// with a permission, error, exit; and `mock-4`, a TUI child that joins with
// its task not sent, turns ready and exits; `mock-3`'s done carries a GSD
// `next` whose stall cap holds it, `held`, until it exits), delivered as event turns with a short
// canned answer. Pause, resume, stop, adopt and release answer as the bridge
// does. The members are not terminals: nothing is started, labelled or
// interrupted, so a member's Open and permission buttons have nothing to
// reach, and `shepherd.adopt` takes any address as a new member. The round of
// events plays once and the mock then sits idle with its members; `--loop`
// replays it for as long as the mock runs.

import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawnSync } from "node:child_process";

const VERSION = "0.0.0-mock";
const argv = process.argv.slice(2);
// `--name value` or `--name=value`.
const flag = (name, fallback) => {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const agent = flag("--agent", "mock");
const permissions = flag("--permissions", "bypass") === "parent" ? "parent" : "bypass";
const task = flag("--task", null);
const resume = flag("--resume", null);
const cwd = flag("--cwd", process.cwd());
const pace = Number(flag("--pace", "1")) || 1;
const shepherd = argv.includes("--shepherd");
// `--golden` (a mock of `--gsd --golden`): only what hello reports, for the console's badge.
const golden = shepherd && argv.includes("--golden");
const loop = argv.includes("--loop");

const terminal = process.env.HC_TERMINAL_ID || null;
const tokenDir = path.join(os.homedir(), ".herdr", "swarm");
const tokenFile = path.join(tokenDir, `${terminal ?? process.pid}.token`);
const token = crypto.randomBytes(16).toString("hex");

const MODES = [
  { id: "normal", name: "Normal", description: "Asks before edits" },
  { id: "yolo", name: "YOLO", description: "Never asks" },
];
const MODELS = [
  { value: "default", name: "Default", description: "The recommended model", group: "Aliases" },
  { value: "large", name: "Large", description: "Slow and thorough", group: "Aliases" },
  { value: "small", name: "Small", description: "Quick answers", group: "Aliases" },
  { value: "mock-large-1", name: "Mock Large 1", group: "Pinned" },
  { value: "mock-small-1", name: "Mock Small 1", group: "Pinned" },
];
const EFFORTS = ["default", "low", "medium", "high"].map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) }));
// `current` falls back to the first value when the flag names one that is not offered.
const offered = (values, wanted) => (values.some((v) => v.value === wanted) ? wanted : values[0].value);
const config = (model, effort, mode) => [
  { id: "model", name: "Model", category: "model", type: "select", current: offered(MODELS, model), options: MODELS },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", current: offered(EFFORTS, effort), options: EFFORTS },
  { id: "mode", name: "Mode", category: "mode", type: "select", current: mode, options: MODES.map((m) => ({ value: m.id, name: m.name })) },
];
const COMMANDS = [
  { name: "help", description: "Show what the agent can do" },
  { name: "clear", description: "Start a fresh conversation" },
  { name: "compact", description: "Summarize the context so far" },
  { name: "model", description: "Switch the model", input: { hint: "model name" } },
  { name: "review", description: "Review the current diff" },
];
const PLAN = [
  { content: "Read the greeting module and its tests", priority: "high" },
  { content: "Add the excited flag and keep the old call sites working", priority: "medium" },
  { content: "Run the test suite", priority: "low" },
];
const FILE = path.join(cwd, "src", "greeting.ts");
const OLD = 'export function greeting(name: string) {\n  return "Hello, " + name;\n}\n';
const NEW = 'export function greeting(name: string, excited = false) {\n  const text = `Hello, ${name}`;\n  return excited ? text + "!" : text;\n}\n';
const TESTS = " RUN  v5.1.0\n\n ✓ src/greeting.test.ts (3 tests) 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n   Duration  212ms\n";

const answer = (text) =>
  `### Looking at \`${path.relative(cwd, FILE)}\`\n\n` +
  `You asked: *${text.replace(/[*_`]/g, "").slice(0, 80)}*. The function builds the greeting by string concatenation, ` +
  `so the simplest change is a second parameter with a default.\n\n` +
  `- keep \`greeting(name)\` working as before\n- add \`excited\` so callers can opt in\n- cover both paths in the tests\n\n` +
  "```ts\ngreeting(\"Ada\");          // Hello, Ada\ngreeting(\"Ada\", true);    // Hello, Ada!\n```\n\n" +
  `I'll make the edit now and run the tests.`;

let exiting = false;
const state = {
  status: { state: "idle" },
  sessionId: resume ? null : `mock-${crypto.randomBytes(4).toString("hex")}`,
  turn: 0,
  running: false,
  queued: 0,
  transcript: [],
  toolCalls: {},
  plan: null,
  modes: { available: MODES, current: "normal" },
  config: config(flag("--model", null), flag("--effort", null), "normal"),
  commands: COMMANDS,
  pendingPermissions: [],
  lastStopReason: null,
  error: null,
  shepherd: shepherd ? { paused: false, members: [], pending: 0, events: [] } : null,
};

// ---- output: stdout is the PTY transcript, the socket gets JSON lines ------

const clients = new Set();
const out = (s) => process.stdout.write(s);
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const osc = (fields) => out(`\x1b]7501;${fields}\x1b\\`);

function report(st, kind, msg) {
  state.status = { state: st, ...(kind ? { kind } : {}), ...(msg ? { msg } : {}) };
  osc(`state=${st}:app=${agent}${kind ? `:kind=${kind}` : ""}${msg ? `:msg=${b64(msg)}` : ""}`);
  notify("status", state.status);
}
function send(sock, msg) {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n");
}
function notify(method, params) {
  const line = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
  for (const c of clients) if (!c.destroyed) c.write(line);
}
let port = 0;
const bridgeInfo = () => ({ version: VERSION, protocol: "1", terminal, agent, cwd, permissions, pid: process.pid, port, shepherd, gsd: golden, golden, triage: null });

// ---- the merged snapshot a late client gets --------------------------------

const strip = ({ sessionUpdate, ...rest }) => rest;
function apply(u) {
  switch (u.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const role = u.sessionUpdate === "user_message_chunk" ? "user" : u.sessionUpdate === "agent_message_chunk" ? "agent" : "thought";
      const text = u.content?.type === "text" ? u.content.text : "";
      const last = state.transcript.at(-1);
      if (last && last.turn === state.turn && last.role === role) last.text += text;
      else state.transcript.push({ turn: state.turn, role, text });
      if (role === "agent") out(text);
      break;
    }
    case "tool_call":
      state.toolCalls[u.toolCallId] = { ...strip(u), turn: state.turn };
      // A tool entry keeps the call's place among the text, as the real bridge does.
      state.transcript.push({ turn: state.turn, role: "tool", text: u.title ?? u.toolCallId, toolCallId: u.toolCallId });
      out(`\n[${u.kind}] ${u.title} (${u.status})\n`);
      break;
    case "tool_call_update": {
      if (!state.toolCalls[u.toolCallId]) state.transcript.push({ turn: state.turn, role: "tool", text: u.title ?? u.toolCallId, toolCallId: u.toolCallId });
      const cur = state.toolCalls[u.toolCallId] ?? { toolCallId: u.toolCallId, turn: state.turn };
      for (const [k, v] of Object.entries(strip(u))) if (v !== null && v !== undefined) cur[k] = v;
      state.toolCalls[u.toolCallId] = cur;
      out(`[${cur.kind ?? "other"}] ${cur.title ?? u.toolCallId} (${cur.status})\n`);
      break;
    }
    case "plan":
      state.plan = u.entries;
      break;
    case "available_commands_update":
      state.commands = u.availableCommands;
      break;
    case "current_mode_update":
      state.modes.current = u.currentModeId;
      break;
  }
}
// The mode option follows the mode, and clients hear of every change to the list.
function setConfig(id, value) {
  const option = state.config.find((o) => o.id === id);
  if (option) option.current = value;
  notify("config", { config: state.config });
}
function update(u) {
  apply(u);
  notify("update", { sessionId: state.sessionId, update: u });
}
const chunk = (role, text) => ({
  sessionUpdate: role === "agent" ? "agent_message_chunk" : role === "thought" ? "agent_thought_chunk" : "user_message_chunk",
  content: { type: "text", text },
});
const plan = (statuses) => ({ sessionUpdate: "plan", entries: PLAN.map((p, i) => ({ ...p, status: statuses[i] })) });

// ---- turns -------------------------------------------------------------------

const queue = [];
let nextTurn = 0;
let cancelled = false;
let pendingAnswer = null;
let requests = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace));

function setQueued(n) {
  if (n === state.queued) return;
  state.queued = n;
  notify("queue", { queued: n });
}

// `source`: `stdin` (the tty already showed the line), `socket`, `task`, or
// `event` (a shepherd's batch: its text is made when the turn starts).
function enqueue(text, source = "socket") {
  const turn = ++nextTurn;
  queue.push({ turn, text, source });
  setQueued(queue.length);
  if (!state.running && state.sessionId) void runQueue();
  return turn;
}

async function runQueue() {
  while (queue.length) {
    const { turn, text, source } = queue.shift();
    setQueued(queue.length);
    await runTurn(turn, text, source);
  }
}

async function runTurn(turn, given, source) {
  cancelled = false;
  // A turn that starts after a stop takes the place of its `stopped` report.
  stopped = false;
  stopDue = false;
  state.turn = turn;
  state.running = true;
  state.lastStopReason = null;
  state.plan = null;
  const text = source === "event" ? takeEvents(turn) : given;
  state.transcript.push({ turn, role: "user", text, source });
  out(source === "stdin" ? "\n" : source === "agent" ? "\n(continues on its own)\n\n" : `\n> ${text}\n\n`);
  notify("turn.start", { turn, text, source });
  report("working");
  const reason = await script(turn, text, source);
  state.running = false;
  state.lastStopReason = reason;
  out(`\n-- ${reason} --\n`);
  // Nothing follows `exit` and `state=clear`.
  if (exiting) return;
  notify("turn.end", { turn, stopReason: reason });
  if (source !== "agent" && /background/i.test(text ?? "")) setTimeout(() => void ownTurn(), 2000 * pace);
  if (queue.length) return;
  if (!shepherd) return report("done");
  if (stopDue) {
    stopDue = false;
    return report("idle", null, "stopped");
  }
  // Held events start their own turn at once; else the status rule.
  if (!flush()) settle(true);
}

// A turn of the agent's own: no prompt, and nothing queued for it. A turn that
// runs then has the floor, as with the bridge, which waits for it to end.
async function ownTurn() {
  if (state.running || exiting) return;
  await runTurn(++nextTurn, "", "agent");
  if (queue.length) void runQueue();
}

function pieces(text, n) {
  const size = Math.ceil(text.length / n);
  const outp = [];
  for (let i = 0; i < text.length; i += size) outp.push(text.slice(i, i + size));
  return outp;
}

async function script(turn, text, source) {
  // Resolves true when the turn was cancelled while waiting.
  const step = async (ms) => {
    await sleep(ms);
    return cancelled;
  };
  if (source === "event") {
    const n = Number(/count="(\d+)"/.exec(text)?.[1] ?? 0);
    update(chunk("thought", "News from the members. "));
    if (await step(400)) return "cancelled";
    update(chunk("agent", `Noted ${n} event${n === 1 ? "" : "s"}; nothing for me to do until the others report.`));
    if (await step(600)) return "cancelled";
    return "end_turn";
  }
  if (source === "agent") {
    for (const piece of pieces("The background check finished: all 42 tests pass, so the change is ready.", 4)) {
      update(chunk("agent", piece));
      if (await step(250)) return "cancelled";
    }
    return "end_turn";
  }
  if (text.startsWith("/")) {
    const name = text.slice(1).split(/\s+/)[0];
    const known = COMMANDS.find((c) => c.name === name);
    update(chunk("agent", known ? `Ran \`/${name}\`: ${known.description.toLowerCase()}.` : `Unknown command \`/${name}\`.`));
    return "end_turn";
  }
  update(chunk("thought", "The user wants "));
  if (await step(300)) return "cancelled";
  update(chunk("thought", `"${text.slice(0, 60)}". I should read the greeting module first, make the smallest change that works, then run the tests.`));
  if (await step(400)) return "cancelled";
  update(plan(["in_progress", "pending", "pending"]));
  for (const piece of pieces(answer(text), 9)) {
    update(chunk("agent", piece));
    if (await step(220)) return "cancelled";
  }
  update(plan(["completed", "in_progress", "pending"]));

  const edit = `call-${turn}-1`;
  const title = `Edit ${path.relative(cwd, FILE)}`;
  update({ sessionUpdate: "tool_call", toolCallId: edit, title, kind: "edit", status: "pending", content: [], locations: [{ path: FILE, line: 1 }] });
  if (permissions === "parent") {
    const ok = await askPermission(edit, title, "edit");
    if (ok === null) return "cancelled";
    if (!ok) {
      update({ sessionUpdate: "tool_call_update", toolCallId: edit, status: "failed", content: [{ type: "content", content: { type: "text", text: "Permission denied." } }] });
      update(chunk("agent", "\n\nI couldn't edit the file, so I'll stop here."));
      return "end_turn";
    }
  }
  if (await step(300)) return "cancelled";
  update({ sessionUpdate: "tool_call_update", toolCallId: edit, status: "in_progress" });
  if (await step(700)) return "cancelled";
  update({ sessionUpdate: "tool_call_update", toolCallId: edit, status: "completed", content: [{ type: "diff", path: FILE, oldText: OLD, newText: NEW }] });
  update(plan(["completed", "completed", "in_progress"]));

  const test = `call-${turn}-2`;
  update({ sessionUpdate: "tool_call", toolCallId: test, title: "pnpm test", kind: "execute", status: "in_progress", content: [], rawInput: { command: "pnpm test" } });
  if (await step(900)) return "cancelled";
  update({ sessionUpdate: "tool_call_update", toolCallId: test, status: "completed", content: [{ type: "content", content: { type: "text", text: TESTS } }], rawOutput: { exitCode: 0 } });
  update(plan(["completed", "completed", "completed"]));
  if (await step(200)) return "cancelled";
  update(chunk("agent", "\n\nDone: `greeting` takes an optional `excited` flag and the three tests pass."));
  return "end_turn";
}

function askPermission(toolCallId, title, kind) {
  const requestId = `perm-${++requests}`;
  const options = [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
  ];
  const req = { requestId, toolCall: { toolCallId, title, kind, status: "pending" }, options };
  state.pendingPermissions.push(req);
  report("blocked", "permission", title);
  notify("permission.request", req);
  return new Promise((resolve) => {
    pendingAnswer = {
      requestId,
      resolve(optionId, wasCancelled) {
        state.pendingPermissions = state.pendingPermissions.filter((p) => p.requestId !== requestId);
        pendingAnswer = null;
        notify("permission.answered", wasCancelled ? { requestId, cancelled: true } : { requestId, optionId });
        if (wasCancelled) return resolve(null);
        report("working");
        resolve(Boolean(optionId?.startsWith("allow")));
      },
    };
  });
}

function cancel() {
  cancelled = true;
  // Queued turns end first, in order; the running turn ends itself after.
  for (const q of queue.splice(0)) notify("turn.end", { turn: q.turn, stopReason: "cancelled" });
  setQueued(0);
  if (pendingAnswer) pendingAnswer.resolve(null, true);
}

// ---- shepherd mode: scripted members and a trickle of their events ----------

const sh = state.shepherd;
const EVENTS_MAX = 200;
let eventId = 0;
// After `shepherd.stop`: the members sit still until a resume or a prompt.
let stopped = false;
// The `stopped` report waits for the cancelled turn to end.
let stopDue = false;

const member = (address) => sh.members.find((m) => m.terminal === address);
const membersChanged = () => notify("shepherd.members", { members: sh.members });

function setMember(address, patch) {
  const m = member(address);
  if (!m) return;
  Object.assign(m, patch);
  membersChanged();
  settle(false);
}

function addMember(m, extra) {
  sh.members.push({ status: null, msg: null, turn: 0, ...m });
  membersChanged();
  addEvent("joined", m.terminal, extra);
  return member(m.terminal);
}

function removeMember(address, type, extra) {
  if (!member(address)) return;
  addEvent(type, address, extra);
  sh.members = sh.members.filter((m) => m.terminal !== address);
  membersChanged();
  settle(false);
}

function addEvent(type, address, extra = {}) {
  const m = member(address);
  if (!m) return;
  const e = { id: ++eventId, at: Date.now(), type, terminal: address, name: m.name, agent: m.agent, kind: m.kind, via: m.via, batch: null, ...extra };
  sh.events.push(e);
  if (sh.events.length > EVENTS_MAX) sh.events.splice(0, sh.events.length - EVENTS_MAX);
  sh.pending++;
  notify("shepherd.event", { event: e });
  flush();
}

const held = () => sh.events.filter((e) => e.batch === null && !e.dropped);
// A handled event (--golden) is a note: it starts no turn and goes with the next one that does.
const due = () => held().some((e) => !e.handled);

// Starts an event turn when there is something to deliver and nothing in its way.
function flush() {
  if (!sh || exiting || sh.paused || state.running || queue.length || !due()) return false;
  enqueue(null, "event");
  return true;
}

// The event turn takes the whole buffer; this is its prompt (docs/bridge-protocol.md).
function takeEvents(turn) {
  const events = held();
  for (const e of events) e.batch = turn;
  sh.pending = 0;
  const esc = (v) =>
    String(v)
      .replace(/\s*\n\s*/g, " ")
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  const lines = [`<swarm-events count="${events.length}">`];
  for (const e of events) {
    const attrs = [
      ["type", e.type],
      ["terminal", e.terminal],
      ["name", e.name],
      ["agent", e.agent],
      ["kind", e.kind],
      ["via", e.via],
      ["turn", e.turn],
      ["blocked", e.blocked],
      ["msg", e.type === "done" ? null : e.msg],
      ["task", e.task],
      ["reason", e.reason],
      ["code", e.exitCode],
      ["truncated", e.truncated ? "true" : null],
      ["enrich-error", e.enrichError],
      ["next-error", e.nextError],
      ["handled", e.handled],
    ];
    const open = `<event ${attrs
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}="${esc(v)}"`)
      .join(" ")}`;
    const next = e.next
      ? `<next ${[
          ["action", e.next.action],
          ["rule", e.next.rule],
          ["reason", e.next.reason],
          ["command", e.next.command],
          ["clear", e.next.clear],
          ["input", e.next.input],
          ["reply", e.next.reply],
          ["golden-error", e.next.goldenError],
          ["workflow", e.next.workflow],
          ["phase", e.next.phase],
        ]
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => `${k}="${esc(v)}"`)
          .join(" ")}/>`
      : null;
    const body = [
      ...(next ? [next] : []),
      ...(e.type === "done" && e.reply ? [e.reply.replace(/<\/(event|swarm-events)/g, "&lt;/$1").replace(/<next\b/g, "&lt;next")] : []),
      ...(e.permissions ?? []).flatMap((p) => [
            `<permission requestId="${esc(p.requestId)}" title="${esc(p.title)}">`,
            ...p.options.map((o) => `<option id="${esc(o.optionId)}" kind="${esc(o.kind)}">${esc(o.name)}</option>`),
            "</permission>",
          ]),
    ];
    if (body.length) lines.push(`${open}>`, ...body, "</event>");
    else lines.push(`${open}/>`);
  }
  lines.push("</swarm-events>");
  return lines.join("\n");
}

// The status rule between turns: `working` while members work or events are
// held (a paused shepherd's: `waiting on 0 agents`), else `done`.
// `turnEnded`: a turn just ended, which is when the waiting report is made;
// afterwards it only follows the number of working members.
function settle(turnEnded) {
  if (!sh || exiting || stopped || state.running || queue.length) return;
  const n = sh.members.filter((m) => m.status === "working").length;
  const msg = `waiting on ${n} agent${n === 1 ? "" : "s"}`;
  if (n || due()) {
    if (turnEnded || (state.status.state === "working" && state.status.msg !== msg)) report("working", null, msg);
  } else if (turnEnded || state.status.state === "working") report("done");
}

const SCREEN = Array.from({ length: 14 }, (_, i) => (i === 13 ? "⏺ Found the caller: src/hello.ts:12 passes no flag." : `  src/file-${i + 1}.ts: ${i * 3 + 2} matches`)).join("\n");
const turnOf = (address) => (member(address)?.turn ?? 0) + 1;

// What the members do in one round: wait, then act.
const ROUND = [
  [
    3000,
    () => {
      setMember("mock-1", { status: "done", turn: turnOf("mock-1") });
      addEvent("done", "mock-1", { turn: member("mock-1")?.turn, reply: "All 119 tests pass.\n\n- 3 new tests for the `excited` flag\n- nothing skipped" });
    },
  ],
  [
    2500,
    () => {
      const options = [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ];
      setMember("mock-2", { status: "blocked", msg: "Run rm -rf build" });
      addEvent("blocked", "mock-2", { blocked: "permission", msg: "Run rm -rf build", permissions: [{ requestId: `perm-${eventId + 1}`, title: "Run rm -rf build", options }] });
    },
  ],
  [4000, () => setMember("mock-2", { status: "working", msg: null })],
  [
    2500,
    () => {
      // As a --gsd shepherd sees it: the stall cap holds the member, and the event says so.
      const reason = "last 2 advances left the state unchanged";
      setMember("mock-3", { status: "done", turn: turnOf("mock-3"), held: { rule: "stall", reason } });
      const next = { workflow: "core", root: "/home/me/demo", phase: "04", situation: "executing", action: "inbox", rule: "stall", reason, fingerprint: "3f2a9c41d07b5e18" };
      addEvent("done", "mock-3", { turn: member("mock-3")?.turn, reply: SCREEN, truncated: true, next });
    },
  ],
  [
    2500,
    () => {
      setMember("mock-2", { status: "error", msg: "session/prompt rejected: overloaded" });
      addEvent("error", "mock-2", { msg: "session/prompt rejected: overloaded" });
    },
  ],
  [
    2000,
    () => {
      // As a --golden shepherd's S2 re-check reports it: the sibling went quiet, mock-3 was advanced.
      const next = { workflow: "core", root: "/home/me/demo", phase: "04", situation: "executing", action: "advance", rule: "advance", reason: "Phase 4 of 7 · executing", command: "/gsd-progress --next", clear: "/clear", handled: "advanced: /clear, then /gsd-progress --next" };
      addEvent("note", "mock-3", { reason: "re-checked after a sibling hold", handled: next.handled, next });
    },
  ],
  [3000, () => removeMember("mock-3", "exit", { reason: "killed", exitCode: 1 })],
  [5000, () => member("mock-3") ?? addMember({ terminal: "mock-3", name: "scout", agent: "claude", kind: "tui", via: "adopted", status: "working" })],
  [
    1000,
    () => {
      setMember("mock-1", { status: "working" });
      setMember("mock-2", { status: "working", msg: null });
    },
  ],
  // A TUI child behind a dialog: hc could not send its task, and it reports nothing.
  [2000, () => member("mock-4") ?? addMember({ terminal: "mock-4", name: "ui", agent: "claude-tui", kind: "tui", via: "child", task: "not sent" }, { task: "not sent", reason: "it never reported its status, so it may be showing a dialog; check its screen (hc read mock-4), then hc send mock-4" })],
  [
    3000,
    () => {
      setMember("mock-4", { status: "idle", task: undefined });
      addEvent("ready", "mock-4", { task: "not sent" });
    },
  ],
  [2000, () => removeMember("mock-4", "exit", { reason: "killed", exitCode: null })],
];

async function trickle() {
  await sleep(500);
  addMember({ terminal: "mock-1", name: "tests", agent: "claude-acp", kind: "bridge", via: "child", status: "working" });
  addMember({ terminal: "mock-2", name: "fix", agent: "codex-acp", kind: "bridge", via: "child", status: "working" });
  addMember({ terminal: "mock-3", name: "scout", agent: "claude", kind: "tui", via: "adopted", status: "working" });
  do {
    for (const [ms, step] of ROUND) {
      await sleep(ms);
      while (stopped && !exiting) await sleep(300);
      if (exiting) return;
      step();
    }
  } while (loop);
}

// The soft killswitch: hold delivery, cancel, drop what was buffered, still the members.
function stop() {
  setPaused(true);
  cancel();
  for (const e of held()) e.dropped = true;
  sh.pending = 0;
  stopped = true;
  const interrupted = sh.members.map((m) => m.terminal);
  // An interrupted member reports `done`: a new event, held until the resume.
  for (const m of sh.members.filter((k) => k.status === "working")) {
    setMember(m.terminal, { status: "done" });
    addEvent("done", m.terminal, { turn: m.turn, reply: "" });
  }
  if (state.running) stopDue = true;
  else report("idle", null, "stopped");
  return { interrupted, failed: [] };
}

function setPaused(paused) {
  if (sh.paused !== paused) {
    sh.paused = paused;
    notify("shepherd.paused", { paused });
  }
  if (paused) return;
  stopped = false;
  if (!flush()) settle(false);
}

// ---- requests ----------------------------------------------------------------

function handle(sock, line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send(sock, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    if (!sock.authed) sock.destroy();
    return;
  }
  const { id, method, params = {} } = msg ?? {};
  const reply = (result) => id !== undefined && send(sock, { jsonrpc: "2.0", id, result });
  const fail = (code, message) => id !== undefined && send(sock, { jsonrpc: "2.0", id, error: { code, message } });
  if (!sock.authed) {
    if (method !== "hello") return sock.destroy();
    if (params.token !== token) {
      fail(-32001, "unauthorized");
      return sock.end();
    }
    sock.authed = true;
    clients.add(sock);
    return reply({ bridge: bridgeInfo(), state });
  }
  switch (method) {
    case "hello":
      return reply({ bridge: bridgeInfo(), state });
    case "state":
      return reply(state);
    case "ping":
      return reply(null);
    case "prompt":
      if (!state.sessionId) return fail(-32003, "no_session");
      if (typeof params.text !== "string") return fail(-32602, "invalid params");
      return reply({ turn: enqueue(params.text) });
    case "cancel":
      cancel();
      return reply(null);
    case "answer_permission":
      if (!pendingAnswer || pendingAnswer.requestId !== params.requestId) return fail(-32002, "unknown_request");
      reply(null);
      return pendingAnswer.resolve(params.optionId, false);
    case "set_mode":
      if (!MODES.some((m) => m.id === params.modeId)) return fail(-32602, "invalid params");
      reply(null);
      update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
      return setConfig("mode", params.modeId);
    case "config.set": {
      const option = state.config.find((o) => o.id === params.id);
      if (!option) return fail(-32602, `unknown option: ${params.id} (known: ${state.config.map((o) => o.id).join(", ")})`);
      if (!option.options.some((v) => v.value === params.value)) return fail(-32602, `unknown value for ${option.id}: ${params.value} (offered: ${option.options.map((v) => v.value).join(", ")})`);
      if (option.category === "mode") update({ sessionUpdate: "current_mode_update", currentModeId: params.value });
      setConfig(option.id, params.value);
      return reply({ config: state.config });
    }
    case "close":
      reply(null);
      return exit(0, "close");
    case "kill":
      reply(null);
      return exit(1, "kill");
    case "shepherd.pause":
    case "shepherd.resume":
    case "shepherd.stop":
    case "shepherd.adopt":
    case "shepherd.release": {
      if (!sh) return fail(-32602, "not a shepherd");
      if (method === "shepherd.pause" || method === "shepherd.resume") {
        setPaused(method === "shepherd.pause");
        return reply(null);
      }
      if (method === "shepherd.stop") return reply(stop());
      const address = params.terminal;
      if (typeof address !== "string" || !address) return fail(-32602, "terminal is required");
      if (method === "shepherd.adopt") {
        if (address === terminal) return fail(-32602, "a shepherd cannot adopt itself");
        return reply(member(address) ?? addMember({ terminal: address, name: null, agent: "adopted", kind: "tui", via: "adopted", status: "idle" }));
      }
      if (member(address)?.via === "adopted") removeMember(address, "left");
      return reply(null);
    }
    default:
      return fail(-32601, "unknown method");
  }
}

function exit(code, reason) {
  if (exiting) return;
  exiting = true;
  cancel();
  notify("exit", { code, reason });
  osc("state=clear");
  try {
    fs.unlinkSync(tokenFile);
  } catch {}
  for (const c of clients) c.end();
  setTimeout(() => process.exit(code), 50);
}

// ---- start -------------------------------------------------------------------

fs.mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(tokenFile, token, { mode: 0o600 });
// What this "agent" offers, with its defaults, as a bridge records it at every session start.
try {
  fs.mkdirSync(path.join(tokenDir, "agents"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(tokenDir, "agents", `${agent.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), JSON.stringify({ agent, version: VERSION, at: Date.now(), config: config(null, null, "normal") }, null, 2) + "\n", { mode: 0o600 });
} catch {}

const server = net.createServer((sock) => {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) handle(sock, line);
    }
  });
  sock.on("close", () => clients.delete(sock));
  sock.on("error", () => {});
});
server.listen(0, "127.0.0.1", () => {
  port = server.address().port;
  if (terminal) {
    spawnSync(
      "hc",
      ["label", terminal, "herdr.swarm=acp", `herdr.swarm.agent=${agent}`, `herdr.swarm.port=${port}`, `herdr.swarm.permissions=${permissions}`, ...(!resume ? [`herdr.swarm.session=${state.sessionId}`] : []), ...(shepherd ? ["herdr.swarm.role=shepherd", "herdr.swarm.origin=mock"] : [])],
      { stdio: "ignore" },
    );
  }
  out(`herdr-swarm ${VERSION} · ${agent} · ${cwd} · port ${port}\n`);
  const ready = () => {
    if (exiting) return;
    if (resume) {
      state.sessionId = resume;
      state.turn = 1;
      state.transcript = [
        { turn: 1, role: "user", text: "A historical question" },
        { turn: 1, role: "agent", text: "A historical answer" },
      ];
      nextTurn = state.turn;
      for (const queued of queue) queued.turn = ++nextTurn;
      if (terminal) spawnSync("hc", ["label", terminal, `herdr.swarm.session=${resume}`], { stdio: "ignore" });
      notify("session.loaded", { state });
    }
    report("idle");
    if (queue.length) void runQueue();
    if (task) setTimeout(() => enqueue(task, "task"), 300);
    if (shepherd) void trickle();
  };
  if (resume) setTimeout(ready, 300 * pace);
  else ready();
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim()) enqueue(line.trim(), "stdin");
});
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => exit(0, sig));
