#!/usr/bin/env node
// A stand-in for `herdr-swarm run` that speaks docs/bridge-protocol.md without
// an agent, for developing the acp mod. Node 24, no dependencies.
//
//   hc run --bg --label herdr.space=<id> --label herdr.tab=<id> -- \
//     node tools/mock-bridge.mjs [--permissions bypass|parent] [--task "..."] [--agent mock]
//
// Each prompt streams one canned turn: a thought, a markdown answer in chunks
// over about two seconds, a three-item plan, an edit tool call that goes
// pending → in_progress → completed with a small diff, a command tool call
// with text output, then `turn.end end_turn`. With `--permissions parent` the
// edit asks for permission first (all four option kinds) and waits.
// `--pace 2` runs the turn at half speed.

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
const cwd = flag("--cwd", process.cwd());
const pace = Number(flag("--pace", "1")) || 1;

const terminal = process.env.HC_TERMINAL_ID || null;
const tokenDir = path.join(os.homedir(), ".herdr", "swarm");
const tokenFile = path.join(tokenDir, `${terminal ?? process.pid}.token`);
const token = crypto.randomBytes(16).toString("hex");

const MODES = [
  { id: "normal", name: "Normal", description: "Asks before edits" },
  { id: "yolo", name: "YOLO", description: "Never asks" },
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
  sessionId: `mock-${crypto.randomBytes(4).toString("hex")}`,
  turn: 0,
  running: false,
  queued: 0,
  transcript: [],
  toolCalls: {},
  plan: null,
  modes: { available: MODES, current: "normal" },
  commands: COMMANDS,
  pendingPermissions: [],
  lastStopReason: null,
  error: null,
  shepherd: null,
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
const bridgeInfo = () => ({ version: VERSION, protocol: "1", terminal, agent, cwd, permissions, pid: process.pid, port, shepherd: false });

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

// `echoed`: the line came from the tty, which already showed it.
function enqueue(text, echoed = false) {
  const turn = ++nextTurn;
  queue.push({ turn, text, echoed });
  setQueued(queue.length);
  if (!state.running) void runQueue();
  return turn;
}

async function runQueue() {
  while (queue.length) {
    const { turn, text, echoed } = queue.shift();
    setQueued(queue.length);
    await runTurn(turn, text, echoed);
  }
}

async function runTurn(turn, text, echoed) {
  cancelled = false;
  state.turn = turn;
  state.running = true;
  state.lastStopReason = null;
  state.plan = null;
  state.transcript.push({ turn, role: "user", text, source: "socket" });
  out(echoed ? "\n" : `\n> ${text}\n\n`);
  notify("turn.start", { turn, text, source: "socket" });
  report("working");
  const reason = await script(turn, text);
  state.running = false;
  state.lastStopReason = reason;
  out(`\n-- ${reason} --\n`);
  // Nothing follows `exit` and `state=clear`.
  if (exiting) return;
  notify("turn.end", { turn, stopReason: reason });
  if (!queue.length) report("done");
}

function pieces(text, n) {
  const size = Math.ceil(text.length / n);
  const outp = [];
  for (let i = 0; i < text.length; i += size) outp.push(text.slice(i, i + size));
  return outp;
}

async function script(turn, text) {
  // Resolves true when the turn was cancelled while waiting.
  const step = async (ms) => {
    await sleep(ms);
    return cancelled;
  };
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
    case "prompt":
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
      return update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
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
    case "shepherd.release":
      return fail(-32602, "not a shepherd");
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
      ["label", terminal, "herdr.swarm=acp", `herdr.swarm.agent=${agent}`, `herdr.swarm.port=${port}`, `herdr.swarm.permissions=${permissions}`, `herdr.swarm.session=${state.sessionId}`],
      { stdio: "ignore" },
    );
  }
  out(`herdr-swarm ${VERSION} · ${agent} · ${cwd} · port ${port}\n`);
  report("idle");
  if (task) setTimeout(() => enqueue(task), 300);
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim()) enqueue(line.trim(), true);
});
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => exit(0, sig));
