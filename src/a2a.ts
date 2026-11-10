/**
 * `herdr-swarm a2a`: the daemon (`start`, `stop`, `status`, `serve`) and the
 * client (`remotes`, `card`, `send`, `task`, `cancel`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  delegate,
  delegateCancel,
  delegateNoWait,
  delegateTask,
  DEFAULT_DELEGATE_SECONDS,
  listRemotes,
  remoteCard,
  type DelegateOptions,
  type DelegateResult,
  type RemoteSummary,
  type ResolveOptions,
} from "./a2a-client.ts";
import { A2A_DEFAULTS, runA2aServe, type A2aServeOptions, type A2aStatus } from "./a2a-server.ts";
import { hc, hcGet, hcJson, type HcTerminal } from "./hc.ts";
import { a2aTokenFile } from "./paths.ts";
import { sleep } from "./util.ts";

export const A2A_USAGE = `usage:
  herdr-swarm a2a start [serve options] [--json]
  herdr-swarm a2a stop
  herdr-swarm a2a status [--json]
  herdr-swarm a2a serve [--host H] [--port P] [--public-url URL] [--name NAME] [--agent AGENT] [--idle-timeout S] [--task-timeout S] [--token-file FILE] [--legacy]
  herdr-swarm a2a remotes [--json]
  herdr-swarm a2a card <remote|url> [--token T]
  herdr-swarm a2a send <remote|url> <text> [--context C] [--task T] [--no-wait] [--timeout S] [--token T] [--json]
  herdr-swarm a2a task <remote|url> <id> [--token T] [--json]
  herdr-swarm a2a cancel <remote|url> <id> [--token T] [--json]`;

export const DAEMON_LABEL = "herdr.swarm=a2a";
const START_WAIT_MS = 15_000;
const START_POLL_MS = 100;
const STATUS_TIMEOUT_MS = 5000;

const SERVE_OPTIONS = {
  host: { type: "string" },
  port: { type: "string" },
  "public-url": { type: "string" },
  name: { type: "string" },
  agent: { type: "string" },
  "idle-timeout": { type: "string" },
  "task-timeout": { type: "string" },
  "token-file": { type: "string" },
  legacy: { type: "boolean" },
} as const;

function seconds(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--${flag} must be a positive number of seconds, not ${value}`);
  }
  return n;
}

/** The `serve` flags as options; `start` validates them the same way before handing them to hc. */
export function parseServeArgs(args: string[]): A2aServeOptions {
  const { values } = parseArgs({ args, options: SERVE_OPTIONS });
  const port = values.port === undefined ? A2A_DEFAULTS.port : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`--port must be a port number, not ${values.port}`);
  }
  return {
    host: values.host ?? A2A_DEFAULTS.host,
    port,
    ...(values["public-url"] !== undefined ? { publicUrl: values["public-url"] } : {}),
    ...(values.name !== undefined ? { name: values.name } : {}),
    ...(values.agent !== undefined ? { agent: values.agent } : {}),
    idleTimeoutSeconds: seconds(
      "idle-timeout",
      values["idle-timeout"],
      A2A_DEFAULTS.idleTimeoutSeconds,
    ),
    taskTimeoutSeconds: seconds(
      "task-timeout",
      values["task-timeout"],
      A2A_DEFAULTS.taskTimeoutSeconds,
    ),
    ...(values["token-file"] !== undefined
      ? { tokenFile: path.resolve(values["token-file"]) }
      : {}),
    ...(values.legacy ? { legacy: true } : {}),
  };
}

/**
 * The serve flags with every path made absolute against the caller's cwd: the
 * daemon runs in whatever cwd hc gives its terminal.
 */
export function normalizeServeArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--token-file" && i + 1 < args.length) {
      out.push(arg, path.resolve(args[++i]!));
    } else if (arg.startsWith("--token-file=")) {
      out.push(`--token-file=${path.resolve(arg.slice("--token-file=".length))}`);
    } else out.push(arg);
  }
  return out;
}

/** This program as hc should run it: the running node plus the bundle (or the source entry). */
export function selfProgram(): string[] {
  return [process.execPath, path.resolve(process.argv[1] ?? "")];
}

/** The `hc run` argument list that starts the daemon in its own, kept terminal. */
export function buildA2aStartArgs(serveArgs: string[], program = selfProgram()): string[] {
  return [
    "run",
    "--bg",
    "--json",
    "--keep",
    "--no-notify",
    "--outlive-parent",
    "--name",
    "a2a",
    "--label",
    DAEMON_LABEL,
    "--",
    ...program,
    "a2a",
    "serve",
    ...serveArgs,
  ];
}

/** The live daemon terminal, by its label. */
export async function findDaemon(): Promise<HcTerminal | null> {
  const ls = await hcJson<{ terminals?: { address: string; state?: string }[] }>([
    "ls",
    "--json",
    "--label",
    DAEMON_LABEL,
  ]);
  const live = (ls.terminals ?? []).find((t) => t.state !== "finished");
  return live ? hcGet(live.address) : null;
}

async function waitForDaemon(address: string): Promise<HcTerminal> {
  const deadline = Date.now() + START_WAIT_MS;
  for (;;) {
    const info = await hcGet(address);
    if (info.labels?.["herdr.a2a.port"]) return info;
    if (info.state === "finished") {
      const screen = await hcJson<{ text?: string }>([
        "read",
        address,
        "--json",
        "--lines",
        "20",
      ]).catch(() => ({ text: "" }));
      const tail = (screen.text ?? "").trim();
      throw new Error(
        `the daemon exited before it listened (${info.reason ?? "unknown reason"})${tail ? `\n${tail}` : ""}`,
      );
    }
    if (Date.now() > deadline) throw new Error(`${address}: the daemon published no port in 15 s`);
    await sleep(START_POLL_MS);
  }
}

async function start(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const serveArgs = args.filter((a) => a !== "--json");
  parseServeArgs(serveArgs);
  const running = await findDaemon();
  if (running) {
    const url = running.labels?.["herdr.a2a.url"] ?? "starting";
    throw new Error(
      `an a2a daemon is already running in ${running.address} (${url}); herdr-swarm a2a stop ends it`,
    );
  }
  const started = await hcJson<{ address: string }>(
    buildA2aStartArgs(normalizeServeArgs(serveArgs)),
  );
  const info = await waitForDaemon(started.address);
  const result = {
    terminal: started.address,
    url: info.labels?.["herdr.a2a.url"] ?? null,
    tokenFile: info.labels?.["herdr.a2a.token"] ?? null,
  };
  print(
    json,
    result,
    `a2a daemon started in ${result.terminal}: ${result.url}\ntoken: ${result.tokenFile}`,
  );
  return 0;
}

async function stop(): Promise<number> {
  const running = await findDaemon();
  if (!running) throw new Error("no a2a daemon is running");
  await hc(["kill", running.address]);
  process.stdout.write(`stopped the a2a daemon in ${running.address}\n`);
  return 0;
}

async function status(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const running = await findDaemon();
  if (!running) throw new Error("no a2a daemon is running (herdr-swarm a2a start)");
  const labels = running.labels ?? {};
  const port = labels["herdr.a2a.port"];
  if (!port) throw new Error(`the a2a daemon in ${running.address} has not published its port yet`);
  const tokenPath = labels["herdr.a2a.token"] ?? a2aTokenFile();
  const token = readFileSync(tokenPath, "utf8").trim();
  // The URL the daemon published (a proxy, another bind address); the port alone
  // is the fallback for a daemon that has not labelled it.
  const base = (labels["herdr.a2a.url"] ?? `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const res = await fetch(`${base}/status`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET /status on ${running.address}: HTTP ${res.status}`);
  const body = (await res.json()) as A2aStatus;
  const full = { ...body, terminal: running.address };
  print(values.json, full, formatStatus(full));
  return 0;
}

export function formatStatus(s: A2aStatus & { terminal: string | null }): string {
  const lines = [
    `a2a daemon in ${s.terminal ?? "-"}: ${s.url} (${s.name}, herdr-swarm ${s.version})`,
    `token: ${s.tokenFile}`,
    `agent: ${s.agent}; roles: ${s.roles.length ? s.roles.join(", ") : "none"}`,
    `up ${s.uptimeSeconds} s, ${s.tasks.length} open task${s.tasks.length === 1 ? "" : "s"}, ${s.children.length} child${s.children.length === 1 ? "" : "ren"}`,
  ];
  if (s.tasks.length) {
    lines.push("tasks:");
    for (const t of s.tasks) {
      lines.push(
        `  ${t.taskId}  ${t.state}  ${t.role ?? s.agent}  ${t.terminal ?? "-"}  ${t.seconds} s`,
      );
    }
  }
  if (s.children.length) {
    lines.push("children:");
    for (const c of s.children) {
      const idle = c.busy ? "busy" : `idle ${c.idleSeconds} s`;
      lines.push(`  ${c.contextId}  ${c.terminal}  ${c.role ?? c.agent}  ${idle}`);
    }
  }
  return lines.join("\n");
}

// ---- client -----------------------------------------------------------------------

async function remotes(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const list = await listRemotes();
  print(values.json, list, list.length ? formatRemotes(list) : "no remotes configured");
  return 0;
}

export function formatRemotes(list: RemoteSummary[]): string {
  const rows = list.map((r) => [
    r.name,
    r.url,
    r.token ? (r.header === "X-API-Key" ? "x-api-key" : "bearer") : "none",
    r.error
      ? `error: ${r.error}`
      : r.card
        ? `${r.card.name}${r.card.description ? `: ${r.card.description}` : ""}`
        : "",
  ]);
  const header = ["REMOTE", "URL", "AUTH", "CARD"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cols: string[]): string =>
    cols
      .map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}

function tokenOptions(token: string | undefined): ResolveOptions {
  return token !== undefined ? { token } : {};
}

async function card(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { token: { type: "string" } },
  });
  const target = positionals[0];
  if (!target || positionals.length > 1) throw new Error(`card takes one target\n${A2A_USAGE}`);
  const result = await remoteCard(target, tokenOptions(values.token));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

export interface SendArgs {
  target: string;
  text: string;
  /** False with `--no-wait`: return once the remote accepted the message. */
  wait: boolean;
  json: boolean;
  timeoutSeconds: number;
  opts: DelegateOptions;
}

/** `send <target> <text...> [--context C] [--task T] [--no-wait] [--timeout S] [--token T] [--json]`. */
export function parseSendArgs(args: string[]): SendArgs {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    allowNegative: true,
    options: {
      context: { type: "string" },
      task: { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      token: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const [target, ...rest] = positionals;
  if (!target || rest.length === 0)
    throw new Error(`send takes a target and the text\n${A2A_USAGE}`);
  return {
    target,
    text: rest.join(" "),
    wait: values.wait !== false,
    json: values.json === true,
    timeoutSeconds: seconds("timeout", values.timeout, DEFAULT_DELEGATE_SECONDS),
    opts: {
      ...tokenOptions(values.token),
      ...(values.context !== undefined ? { contextId: values.context } : {}),
      ...(values.task !== undefined ? { taskId: values.task } : {}),
    },
  };
}

async function send(args: string[]): Promise<number> {
  const { target, text, wait, json, timeoutSeconds, opts } = parseSendArgs(args);
  const result = wait
    ? await delegate(target, text, { ...opts, timeoutSeconds })
    : await delegateNoWait(target, text, opts);
  print(json, result, formatResult(result));
  return 0;
}

export function formatResult(r: DelegateResult): string {
  const lines: string[] = [];
  if (r.reply) lines.push(r.reply);
  if (r.message && r.message !== r.reply) lines.push(`[${r.state.toLowerCase()}] ${r.message}`);
  lines.push(
    `-- ${r.state}${r.settled ? "" : " (still running)"}: task ${r.taskId ?? "-"}, context ${r.contextId ?? "-"} --`,
  );
  return lines.join("\n");
}

function targetAndId(command: string, args: string[]) {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: { token: { type: "string" }, json: { type: "boolean" } },
  });
  const [target, id] = parsed.positionals;
  if (!target || !id || parsed.positionals.length > 2) {
    throw new Error(`${command} takes a target and a task id\n${A2A_USAGE}`);
  }
  return { target, id, json: parsed.values.json, opts: tokenOptions(parsed.values.token) };
}

async function task(args: string[]): Promise<number> {
  const { target, id, json, opts } = targetAndId("task", args);
  const result = await delegateTask(target, id, opts);
  print(json, result, formatResult(result));
  return 0;
}

async function cancelTask(args: string[]): Promise<number> {
  const { target, id, json, opts } = targetAndId("cancel", args);
  const result = await delegateCancel(target, id, opts);
  print(json, result, `task ${result.taskId}: ${result.state}`);
  return 0;
}

function print(json: boolean | undefined, value: unknown, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

export async function runA2a(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(`${A2A_USAGE}\n`);
      return command === undefined ? 1 : 0;
    case "start":
      return start(rest);
    case "stop":
      if (rest.length > 0) throw new Error("stop takes no arguments");
      return stop();
    case "status":
      return status(rest);
    case "serve":
      return runA2aServe(parseServeArgs(rest));
    case "remotes":
      return remotes(rest);
    case "card":
      return card(rest);
    case "send":
      return send(rest);
    case "task":
      return task(rest);
    case "cancel":
      return cancelTask(rest);
    default:
      throw new Error(`unknown a2a command: ${command}\n${A2A_USAGE}`);
  }
}
