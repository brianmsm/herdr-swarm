/**
 * The swarm as seen from one terminal: who is here, spawning children,
 * talking to them. Bridges (terminals labelled `herdr.swarm=acp`) are
 * driven over their control socket; every other terminal through hc.
 */
import path from "node:path";

import type { Permissions } from "./bridge.ts";
import { answer, parse, plan, refusal, type Answer, type MenuIo } from "./gsd/menu.ts";
import { denyReason, isDiscussionMenu, splitScreen } from "./gsd/policy.ts";
import {
  connectBridge,
  resolveEndpoint,
  type BridgeClient,
  type NotificationListener,
} from "./ctl.ts";
import {
  hc,
  hcGet,
  hcJson,
  hcKeys,
  hcSendUntagged,
  hcTemplates,
  isRemote,
  splitAddress,
  type HcTerminal,
} from "./hc.ts";
import { isShepherd, labelledShepherd, SHEPHERD_LABEL } from "./membership.ts";
import type { Status } from "./osc.ts";
import { resolveAgent } from "./registry.ts";
import {
  execTimeoutFor,
  NoSwarmThere,
  probeSwarm,
  remoteOp,
  remoteTemplates,
  waitChunkSeconds,
} from "./remote.ts";
import type { Adopted } from "./shepherd.ts";
import { buildSpawnArgs, buildTemplateArgs, requireFolder, type HcRunOptions } from "./spawn.ts";
import {
  AGENT_TURN_LINE,
  findConfigOption,
  toolCallLine,
  type ConfigOption,
  type PermissionRequest,
  type State,
} from "./state.ts";
import { errorMessage, formatTable, sleep, tailChars, toError } from "./util.ts";

export const CLIENT_NAME = "herdr-swarm mcp";
/** `reply` keeps this many characters of the last turn's agent text. */
export const REPLY_CAP = 8000;
/** How long a `wait` blocks when no timeout is given, in seconds. */
export const DEFAULT_WAIT_SECONDS = 600;
/** How much text a `read` keeps when no cap is given. */
export const DEFAULT_READ_CHARS = 16_000;
const GET_CONCURRENCY = 8;
/** `listSwarm({all})` fetches at most this many finished terminals, the newest ones. */
export const FINISHED_MAX = 40;
const SPAWN_TIMEOUT_MS = 30_000;
const SPAWN_POLL_MS = 100;
/** A remote bridge is polled through hc (a round trip each): less often. */
const REMOTE_POLL_MS = 500;
/** A template spawn blocks hc until the first message went out (up to 60 s), then ~6 s. */
const TEMPLATE_SPAWN_TIMEOUT_MS = 90_000;
const KILL_GRACE_MS = 5000;
/** A socket `kill` exits at once; this only covers a slow machine before `hc kill` steps in. */
const KILL_FORCE_MS = 3000;
/** How long a bridge has to answer `close` or `kill` before hc is asked instead. */
const KILL_ASK_MS = 3000;
const KILL_POLL_MS = 250;
const TRUNCATED = "[truncated]";

/** The terminal this process runs in, from hc. */
export function whoami(): string | null {
  return process.env.HC_TERMINAL_ID || null;
}

/** A bridge terminal: its agent is driven over the control socket. */
export function isBridge(info: HcTerminal): boolean {
  return info.labels?.["herdr.swarm"] === "acp";
}

/**
 * The label the GSD supervisor (`shepherd optin`, christmas-island/shepherd)
 * puts on a terminal it drives: `shepherd=auto`. One supervisor per terminal:
 * herdr-swarm adopts no such terminal and its tools type nothing into it.
 */
export const GSD_SUPERVISOR_LABEL = "shepherd";
export const GSD_SUPERVISOR_VALUE = "auto";

/** Whether the GSD supervisor drives `info`. */
export function gsdSupervised(info: HcTerminal): boolean {
  return info.labels?.[GSD_SUPERVISOR_LABEL] === GSD_SUPERVISOR_VALUE;
}

/** Why a terminal the GSD supervisor drives is refused, with the way out. */
export function gsdSupervisedReason(terminal: string): string {
  return `${terminal} is driven by the GSD supervisor (label ${GSD_SUPERVISOR_LABEL}=${GSD_SUPERVISOR_VALUE}); run \`shepherd optout ${terminal}\` first`;
}

// ---- list ---------------------------------------------------------------------

export interface SwarmMember {
  terminal: string;
  agent: string | null;
  name: string | null;
  parent: string | null;
  status: string | null;
  statusMsg?: string;
  permissions: string | null;
  cwd: string;
  state: string;
  template: string | null;
  bridge: boolean;
  /** The machine of a `machine/tX` address; null here. */
  machine: string | null;
  /**
   * How it is driven: a local bridge over its `socket`, a bridge on a machine
   * through `exec` (`hc exec --on`), anything else through `hc`, including a
   * remote bridge on a machine without herdr-swarm.
   */
  driver: "socket" | "exec" | "hc";
  /** Nesting under the nearest listed ancestor; roots are 0. */
  depth: number;
  /** The live shepherd this terminal is a member of; absent when it has none. */
  shepherd?: string;
  /** How it became that shepherd's member: started under it, or adopted by label. */
  via?: "child" | "adopted";
}

/**
 * Each live terminal's shepherd among `byAddress`: the parent when that is a
 * live shepherd, else the terminal its `herdr.swarm.shepherd` label names. A
 * label naming anything but a live shepherd is stale and counts for nothing.
 * `membership.ts` reads the label: a bare address is a terminal of the
 * member's own machine, `address@origin` one of the machine `origin`.
 */
function shepherdsOf(
  byAddress: Map<string, HcTerminal>,
): Map<string, { shepherd: string; via: "child" | "adopted" }> {
  const live = (address: string): boolean => isShepherd(byAddress.get(address));
  const out = new Map<string, { shepherd: string; via: "child" | "adopted" }>();
  for (const [address, info] of byAddress) {
    if (info.state === "finished") continue;
    if (info.parent && live(info.parent)) {
      out.set(address, { shepherd: info.parent, via: "child" });
      continue;
    }
    const named = labelledShepherd(info.labels?.[SHEPHERD_LABEL], address)?.address;
    if (named && named !== address && live(named)) {
      out.set(address, { shepherd: named, via: "adopted" });
    }
  }
  return out;
}

/**
 * The swarm: terminals labelled `herdr.swarm`, terminals started from a
 * template, a shepherd's adopted members, and every terminal whose parent
 * chain reaches one of those or the caller. Tree order, parents first. A
 * member of a live shepherd carries `shepherd` and `via`.
 */
export async function listSwarm(opts: { all?: boolean } = {}): Promise<SwarmMember[]> {
  const ls = await hcJson<{ terminals?: { address: string; state?: string }[] }>([
    "ls",
    "--json",
    ...(opts.all ? ["--all"] : []),
  ]);
  // One `hc get` per row: every live terminal, but of the finished ones (the core
  // remembers every one) only the newest; hc lists oldest first.
  const rows = ls.terminals ?? [];
  const finished = new Set(rows.filter((t) => t.state === "finished").slice(-FINISHED_MAX));
  const addresses = rows
    .filter((t) => t.state !== "finished" || finished.has(t))
    .map((t) => t.address);
  const infos = await mapLimit(addresses, GET_CONCURRENCY, (address) =>
    hcGet(address).catch(() => null),
  );
  const byAddress = new Map<string, HcTerminal>();
  addresses.forEach((address, i) => {
    const info = infos[i];
    if (info) byAddress.set(address, { ...info, address });
  });

  const me = whoami();
  const shepherds = shepherdsOf(byAddress);
  const members = new Set<string>(shepherds.keys());
  for (const [address, info] of byAddress) {
    if (info.labels?.["herdr.swarm"] !== undefined || info.template) members.add(address);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [address, info] of byAddress) {
      if (members.has(address) || !info.parent) continue;
      if (members.has(info.parent) || info.parent === me) {
        members.add(address);
        changed = true;
      }
    }
  }

  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const address of addresses) {
    if (!members.has(address)) continue;
    const parent = byAddress.get(address)!.parent ?? null;
    if (parent && members.has(parent)) {
      const list = children.get(parent) ?? [];
      list.push(address);
      children.set(parent, list);
    } else roots.push(address);
  }
  // A bridge on a machine is driven through exec, or through hc when herdr-swarm
  // is missing there: one probe per machine, remembered for this process.
  const drivers = new Map<string, "exec" | "hc">();
  const probes = new Set<string>();
  for (const address of addresses) {
    const { machine } = splitAddress(address);
    const info = byAddress.get(address);
    if (machine && info && members.has(address) && isBridge(info)) probes.add(machine);
  }
  await Promise.all(
    [...probes].map(async (machine) => {
      const has = await probeSwarm(machine).catch(() => true);
      drivers.set(machine, has ? "exec" : "hc");
    }),
  );
  const out: SwarmMember[] = [];
  const visit = (address: string, depth: number): void => {
    out.push({ ...toMember(byAddress.get(address)!, depth, drivers), ...shepherds.get(address) });
    for (const child of children.get(address) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return out;
}

function toMember(
  info: HcTerminal,
  depth: number,
  drivers: Map<string, "exec" | "hc"> = new Map(),
): SwarmMember {
  const labels = info.labels ?? {};
  const program = info.argv?.[0] ? path.basename(info.argv[0]) : null;
  const { machine } = splitAddress(info.address);
  const bridge = isBridge(info);
  const driver = !bridge ? "hc" : machine === null ? "socket" : (drivers.get(machine) ?? "exec");
  const member: SwarmMember = {
    terminal: info.address,
    agent: labels["herdr.swarm.agent"] ?? info.template ?? info.status?.app ?? program,
    name: info.name ?? null,
    parent: info.parent ?? null,
    status: info.status?.state ?? null,
    permissions: labels["herdr.swarm.permissions"] ?? null,
    cwd: info.cwd ?? "",
    state: info.state ?? "live",
    template: info.template ?? null,
    bridge,
    machine,
    driver,
    depth,
  };
  if (info.status?.msg) member.statusMsg = info.status.msg;
  return member;
}

/** `herdr-swarm ls` text: one row per member, indented two spaces per depth. */
export function formatSwarm(members: SwarmMember[]): string {
  const rows = members.map((m) => [
    `${"  ".repeat(m.depth)}${m.terminal}`,
    m.agent ?? "-",
    m.name ?? "-",
    m.state === "finished" ? "finished" : (m.status ?? "-"),
    m.permissions ?? "-",
    m.cwd,
  ]);
  return formatTable(rows);
}

// ---- spawn --------------------------------------------------------------------

export interface SpawnChildOptions {
  agent?: string;
  template?: string;
  task?: string;
  name?: string;
  cwd?: string;
  permissions?: Permissions;
  /** Copy the caller's `herdr.space` label so Herdr opens a tab for the child. */
  show?: boolean;
  /** Let hc type an exit note into the parent PTY (default off). */
  notify?: boolean;
  outlive?: boolean;
  parent?: string;
  on?: string;
  /** A value of the agent's model option (`--model`); a registry agent only. */
  model?: string;
  /** A value of the agent's thought-level option (`--effort`); a registry agent only. */
  effort?: string;
}

export interface SpawnChildResult {
  terminal: string;
  agent: string;
  name: string | null;
  parent: string | null;
  cwd: string;
  permissions: Permissions | null;
  template?: string;
  firstMessage?: Record<string, unknown>;
  /** A local bridge: the model and effort it runs on; null when the agent has no such option. */
  model?: string | null;
  effort?: string | null;
  /** A `model` or `effort` that was asked for and is not what the agent runs on. */
  warnings?: string[];
}

interface HcRunJson {
  address: string;
  cwd?: string;
  parent?: string | null;
  first_message?: Record<string, unknown>;
}

/** Start a child agent or template under the caller's terminal. */
export async function spawnChild(opts: SpawnChildOptions): Promise<SpawnChildResult> {
  if (Boolean(opts.agent) === Boolean(opts.template)) {
    throw new Error("spawn takes exactly one of agent or template");
  }
  if (opts.permissions && opts.permissions !== "bypass" && opts.permissions !== "parent") {
    throw new Error(`permissions must be bypass or parent, not ${String(opts.permissions)}`);
  }
  if (opts.template && (opts.model || opts.effort)) {
    throw new Error(
      `model and effort apply to a registry agent only: the command of the template "${opts.template}" picks its own model`,
    );
  }
  const parent = parentOn(opts.on, opts.parent);
  const common: HcRunOptions = {
    noNotify: opts.notify !== true,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(parent ? { parent } : {}),
    ...(opts.outlive ? { outlive: true } : {}),
    ...(opts.on ? { on: opts.on } : {}),
  };
  requireFolder(common);
  if (opts.show) {
    const me = whoami();
    const mine = me ? await hcGet(me).catch(() => null) : null;
    const space = mine?.labels?.["herdr.space"];
    if (space) common.space = space;
  }

  if (opts.agent) {
    resolveAgent(opts.agent);
    const args = buildSpawnArgs({
      agent: opts.agent,
      ...(opts.task !== undefined ? { task: opts.task } : {}),
      ...(opts.permissions ? { permissions: opts.permissions } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...common,
    });
    const started = await hcJson<HcRunJson>(args);
    // The terminal exists from here on: a start that fails still names it, so the caller
    // (an MCP server outside herdr-core keeps a list of what it started) can read and kill it.
    const { info, config } = await waitForBridge(started.address).catch((err: unknown) => {
      throw Object.assign(toError(err), { terminal: started.address });
    });
    const result: SpawnChildResult = {
      terminal: started.address,
      agent: opts.agent,
      name: info.name ?? opts.name ?? null,
      parent: info.parent ?? started.parent ?? null,
      cwd: info.cwd ?? started.cwd ?? "",
      permissions: opts.permissions ?? "bypass",
    };
    // A bridge on a machine is not asked: its start does not wait on an exec.
    if (config) {
      const warnings: string[] = [];
      for (const key of ["model", "effort"] as const) {
        const current = findConfigOption(config, key)?.current;
        result[key] = typeof current === "string" ? current : null;
        const wanted = opts[key];
        if (wanted && wanted !== current) {
          warnings.push(
            `${key} ${wanted} was not set (${opts.agent} ${
              current === undefined ? `has no ${key} option` : `runs on ${String(current)}`
            }); set_config on ${started.address} lists what it offers`,
          );
        }
      }
      if (warnings.length > 0) result.warnings = warnings;
    }
    return result;
  }

  await requireTemplate(opts.template!, opts.on);
  const args = buildTemplateArgs({
    template: opts.template!,
    ...(opts.task !== undefined ? { task: opts.task } : {}),
    ...common,
  });
  const started = await hcJson<HcRunJson>(args, { timeoutMs: TEMPLATE_SPAWN_TIMEOUT_MS });
  const info = await hcGet(started.address).catch(() => null);
  const result: SpawnChildResult = {
    terminal: started.address,
    agent: opts.template!,
    template: opts.template!,
    name: info?.name ?? opts.name ?? null,
    parent: info?.parent ?? started.parent ?? null,
    cwd: info?.cwd ?? started.cwd ?? "",
    permissions: permissionsLabel(info),
  };
  const first = started.first_message ?? info?.first_message;
  if (first) result.firstMessage = first;
  return result;
}

/**
 * The `--parent` of a spawn on machine `on`. hc resolves it there, so a
 * terminal here cannot be named: without one, hc links the child to the
 * calling terminal across machines (`hc get m/tX` then shows it as parent),
 * so the caller's own terminal is left out; a terminal on that machine is
 * given bare; anything else cannot be linked.
 */
function parentOn(on: string | undefined, parent: string | undefined): string | undefined {
  if (!on || parent === undefined) return parent;
  if (parent === whoami()) return undefined;
  const split = splitAddress(parent);
  if (split.machine === on) return split.terminal;
  throw new Error(`hc cannot link a child on ${on} to ${parent}; spawn from that terminal`);
}

/**
 * Throw unless hc has a usable template `name` (on `machine`, where the run
 * happens): `hc run` would otherwise run it as a program.
 */
async function requireTemplate(name: string, machine?: string): Promise<void> {
  const templates = machine ? await remoteTemplates(machine) : await hcTemplates();
  const known = templates.filter((t) => !t.error).map((t) => t.name);
  if (known.includes(name)) return;
  const where = machine ? ` on ${machine}` : "";
  throw new Error(`unknown template "${name}"${where} (known: ${[...known].sort().join(", ")})`);
}

function permissionsLabel(info: HcTerminal | null): Permissions | null {
  const value = info?.labels?.["herdr.swarm.permissions"];
  return value === "bypass" || value === "parent" ? value : null;
}

/**
 * Poll until the bridge in `address` has published its port, then until its
 * session accepts prompts (the first `status` report), or until it exits.
 * `config` is what a local bridge's session offers, read once it is ready.
 */
async function waitForBridge(
  address: string,
): Promise<{ info: HcTerminal; config: ConfigOption[] | null }> {
  if (isRemote(address)) return { info: await waitForRemoteBridge(address), config: null };
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  let info: HcTerminal;
  for (;;) {
    info = await hcGet(address);
    if (info.labels?.["herdr.swarm.port"]) break;
    if (info.state === "finished") throw await exitedEarly(address, info);
    if (Date.now() > deadline) throw new Error(`${address}: no bridge port after 30 s`);
    await sleep(SPAWN_POLL_MS);
  }
  let first: FirstReport;
  let config: ConfigOption[] | null = null;
  try {
    first = await withBridge(info, async (client, hello, inbox) => {
      if (hello.state.sessionId) {
        config = hello.state.config ?? [];
        return { status: hello.state.status };
      }
      const report = await firstReport(inbox, Math.max(1000, deadline - Date.now()));
      if (report && "status" in report && report.status.state !== "error") {
        // The hello came before the session: what it offers is in the state by now.
        const state = (await client.request("state").catch(() => null)) as State | null;
        config = state?.config ?? [];
      }
      return report;
    });
  } catch (err) {
    const now = await hcGet(address).catch(() => info);
    if (now.state === "finished") throw await exitedEarly(address, now);
    throw err;
  }
  if (first === null) throw new Error(`${address}: the agent did not start within 30 s`);
  if ("exit" in first) throw await exitedBeforeReady(address, first.exit);
  if (first.status.state === "error") {
    throw new Error(
      `${address}: the agent failed to start: ${first.status.msg ?? "unknown reason"}`,
    );
  }
  return { info, config };
}

/**
 * A bridge on another machine: its socket is out of reach, so readiness is read
 * from hc alone, polled: the port label, then the first status report (idle,
 * or working when a task was queued; error fails). `hc wait` would instead sit
 * out a first turn already running.
 */
async function waitForRemoteBridge(address: string): Promise<HcTerminal> {
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  for (;;) {
    const info = await hcGet(address);
    if (info.state === "finished") throw await exitedEarly(address, info);
    const port = info.labels?.["herdr.swarm.port"];
    const status = info.status?.state;
    if (port && status) {
      if (status === "error") {
        throw new Error(
          `${address}: the agent failed to start: ${info.status?.msg ?? "unknown reason"}`,
        );
      }
      return info;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${address}: ${port ? "the agent did not start" : "no bridge port"} within 30 s`,
      );
    }
    await sleep(REMOTE_POLL_MS);
  }
}

/** How the wait for a bridge's first report ended: its status, its exit reason, or nothing in time. */
type FirstReport = { status: Status } | { exit: string | null } | null;

/**
 * The bridge's first `status` or `exit` notification, or null once `timeoutMs`
 * passed. An `exit` carries no state, so it must not pass for a status: a
 * child ended while its session was still being set up has not started.
 */
function firstReport(inbox: Inbox, timeoutMs: number): Promise<FirstReport> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => finish(null), timeoutMs).unref();
    const finish = (result: FirstReport | Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      inbox.on(null);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const on: NotificationListener = (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "status") finish({ status: params as Status });
      else if (method === "exit") finish({ exit: typeof p.reason === "string" ? p.reason : null });
      else if (method === "__closed__") finish(new Error("connection closed"));
    };
    for (const e of inbox.drain()) if (!done) on(e.method, e.params);
    if (!done) inbox.on(on);
  });
}

function exitedEarly(address: string, info: HcTerminal): Promise<Error> {
  const why = info.reason ?? "unknown reason";
  return withScreenTail(address, `${address} exited before the bridge started (${why})`);
}

function exitedBeforeReady(address: string, reason: string | null): Promise<Error> {
  const why = reason ?? "unknown reason";
  return withScreenTail(address, `${address}: the agent exited before it was ready (${why})`);
}

/** `message`, plus the terminal's last screen lines when hc can still read them. */
async function withScreenTail(address: string, message: string): Promise<Error> {
  const tail = await readScreen(address, 2000).catch(() => "");
  return new Error(tail ? `${message}\n${tail}` : message);
}

// ---- prompt, cancel, kill, answer --------------------------------------------------

export interface PromptResult {
  turn?: number;
  started?: boolean;
  status?: string | null;
}

export async function prompt(terminal: string, text: string): Promise<PromptResult> {
  const info = await hcGet(terminal);
  if (isBridge(info)) {
    if (!isRemote(terminal)) {
      return (await withBridge(info, (c) => c.request("prompt", { text }))) as PromptResult;
    }
    const remote = await viaExec(() => remoteOp<PromptResult>(terminal, "prompt", ["--", text]));
    if (remote !== NO_SWARM) return remote;
  }
  // Flags before `--`: hc rejects text that starts with "-" and flags after `--`.
  return hcJson<PromptResult>(["send", terminal, "--json", "--", text]);
}

/** The exec's answer, or NO_SWARM when the machine has no herdr-swarm (hc drives it then). */
const NO_SWARM = Symbol("no herdr-swarm there");

async function viaExec<T>(run: () => Promise<T>): Promise<T | typeof NO_SWARM> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof NoSwarmThere) return NO_SWARM;
    throw err;
  }
}

export async function cancel(terminal: string): Promise<void> {
  const info = await hcGet(terminal);
  if (isBridge(info)) {
    if (!isRemote(terminal)) {
      await withBridge(info, (c) => c.request("cancel"));
      return;
    }
    if ((await viaExec(() => remoteOp<null>(terminal, "cancel"))) !== NO_SWARM) return;
  }
  await hc(["interrupt", terminal]);
}

/** Graceful: ask the bridge to close, then `hc kill` if the terminal is still live after 5 s. */
export async function kill(terminal: string, graceful = true): Promise<void> {
  const info = await hcGet(terminal);
  if (info.state === "finished") return;
  if (isBridge(info) && isRemote(terminal)) {
    // herdr-swarm there does the graceful part; whatever goes wrong with that
    // (no herdr-swarm, a stalled exec, an hc error), hc kill still ends it.
    const args = graceful ? [] : ["--no-graceful"];
    try {
      await remoteOp<null>(terminal, "kill", args, { timeoutSeconds: KILL_GRACE_MS / 1000 + 30 });
      return;
    } catch {
      /* hc kill below */
    }
  } else if (isBridge(info)) {
    const method = graceful ? "close" : "kill";
    try {
      await withBridge(info, (c) => c.request(method, undefined, KILL_ASK_MS), KILL_ASK_MS);
    } catch {
      /* no socket, or a bridge that does not answer: hc does it */
    }
    const gone = await pollUntil(
      async () => (await hcGet(terminal)).state === "finished",
      graceful ? KILL_GRACE_MS : KILL_FORCE_MS,
      KILL_POLL_MS,
    );
    if (gone) return;
  }
  await hc(["kill", terminal]);
}

export async function answerPermission(
  terminal: string,
  requestId: string,
  optionId: string,
): Promise<void> {
  const info = await hcGet(terminal);
  if (!isBridge(info))
    throw new Error(`${terminal} is not a bridge; it has no permissions to answer`);
  if (isRemote(terminal)) {
    // No lower-fidelity way: a held permission can only be answered over the socket there.
    await remoteOp<null>(terminal, "answer", [requestId, optionId]);
    return;
  }
  await withBridge(info, (c) => c.request("answer_permission", { requestId, optionId }));
}

/**
 * The permission requests a bridge holds now. A bridge on another machine is
 * asked through a one-second `wait` there; a terminal that is not a bridge,
 * or whose machine has no herdr-swarm, has none to answer.
 */
export async function pendingPermissions(terminal: string): Promise<PermissionRequest[]> {
  const info = await hcGet(terminal);
  if (!isBridge(info) || info.state === "finished") return [];
  if (!isRemote(terminal)) {
    const state = (await withBridge(info, (c) => c.request("state"))) as State;
    return state.pendingPermissions;
  }
  const remote = await viaExec(() =>
    remoteOp<WaitResult>(terminal, "wait", ["--timeout", "1"], {
      timeoutSeconds: execTimeoutFor(1),
    }),
  );
  return remote === NO_SWARM ? [] : remote.pendingPermissions;
}

// ---- config -------------------------------------------------------------------------

/** A bridge's session config options: `{terminal, config}`, the shape of the `config` command. */
export interface ConfigResult {
  terminal: string;
  config: ConfigOption[];
}

function requireLiveBridge(terminal: string, info: HcTerminal): void {
  if (!isBridge(info)) {
    throw new Error(
      `${terminal} is not a bridge: only an ACP agent under a bridge has config options (the command line of a plain terminal agent picks its model)`,
    );
  }
  if (info.state === "finished") throw new Error(`${terminal} has finished`);
}

/**
 * What the agent in `terminal` offers and runs on (model, effort, mode,
 * ...). A bridge here over its socket, a bridge on a machine through
 * `herdr-swarm config` there; nothing else has config options.
 */
export async function getConfig(terminal: string): Promise<ConfigResult> {
  const info = await hcGet(terminal);
  requireLiveBridge(terminal, info);
  if (isRemote(terminal)) {
    const remote = await remoteOp<ConfigResult>(terminal, "config");
    return { terminal, config: remote.config };
  }
  const state = (await withBridge(info, (c) => c.request("state"))) as State;
  // A bridge from before config options has no such field.
  return { terminal, config: state.config ?? [] };
}

/**
 * Set one config option of the agent in `terminal`. `key` is `model` or
 * `effort` (found by category, since the option id differs per agent), an
 * option id, or a category. Answers the full list afterwards.
 */
export async function setConfig(
  terminal: string,
  key: string,
  value: string | boolean,
): Promise<ConfigResult> {
  const info = await hcGet(terminal);
  requireLiveBridge(terminal, info);
  if (isRemote(terminal)) {
    const remote = await remoteOp<ConfigResult>(terminal, "config", ["--", key, String(value)]);
    return { terminal, config: remote.config };
  }
  return withBridge(info, async (client) => {
    const state = (await client.request("state")) as State;
    const config = state.config ?? [];
    const option = findConfigOption(config, key);
    if (!option) {
      const known = config.map((o) => o.id).join(", ");
      throw new Error(
        known
          ? `${terminal} has no option ${key} (it has: ${known})`
          : `${terminal}: the agent offers no config options`,
      );
    }
    const res = (await client.request("config.set", {
      id: option.id,
      value: configValue(option, value),
    })) as { config: ConfigOption[] };
    return { terminal, config: res.config };
  });
}

/** `value` as the option's type takes it: a command line gives a boolean option text. */
function configValue(option: ConfigOption, value: string | boolean): string | boolean {
  if (option.type !== "boolean" || typeof value === "boolean") return value;
  const text = value.toLowerCase();
  if (["true", "on", "yes", "1"].includes(text)) return true;
  if (["false", "off", "no", "0"].includes(text)) return false;
  throw new Error(`${option.id} takes true or false, not ${value}`);
}

/** `herdr-swarm config` text: one row per option, the current value and what else it offers. */
export function formatConfig(config: ConfigOption[]): string {
  if (config.length === 0) return "the agent offers no config options";
  return formatTable([
    ["OPTION", "CATEGORY", "CURRENT", "VALUES"],
    ...config.map((o) => [
      o.id,
      o.category ?? "-",
      String(o.current),
      o.type === "boolean" ? "true, false" : o.options.map((v) => v.value).join(", "),
    ]),
  ]);
}

// ---- keys -----------------------------------------------------------------------------

/** A TUI repaints after a key: the screen is read this long after the last one. */
const KEYS_SETTLE_MS = 500;
const KEYS_SCREEN_CHARS = 4000;
const KEYS_MAX = 64;
/** A parent chain longer than this is not followed. */
const ANCESTORS_MAX = 64;

export interface KeysResult {
  terminal: string;
  /** The keys as they were pressed. */
  keys: string[];
  /** hc's answer: the terminal's status and turn after the keys. */
  status: string | null;
  turn: number | null;
  /** The tail of the screen shortly after the keys. */
  screen?: string;
  /** Reading the screen failed; the keys were pressed all the same. */
  screenError?: string;
}

/**
 * Whether the terminal `info` is in `caller`'s swarm: it is a descendant
 * of the caller (its parent chain reaches the caller), or the caller is a
 * live shepherd and the terminal carries its `herdr.swarm.shepherd` label.
 */
async function inSwarmOf(caller: string, info: HcTerminal): Promise<boolean> {
  const address = info.address ?? "";
  if (labelledShepherd(info.labels?.[SHEPHERD_LABEL], address)?.address === caller) {
    if (isShepherd(await hcGet(caller).catch(() => null))) return true;
  }
  const seen = new Set<string>();
  let parent = info.parent ?? null;
  while (parent && !seen.has(parent) && seen.size < ANCESTORS_MAX) {
    if (parent === caller) return true;
    seen.add(parent);
    parent = (await hcGet(parent).catch(() => null))?.parent ?? null;
  }
  return false;
}

/**
 * Refuse `terminal` unless it is in the caller's own swarm: a descendant of
 * the caller's terminal, for a shepherd an adopted member, or one of `own`
 * (terminals the caller started itself, which is all a caller outside an hc
 * terminal has). The MCP tools that drive or read a terminal go through
 * this; the commands do not, they are the person's. A tool that types into
 * the terminal (`TYPING_TOOLS`) is refused, even for an own terminal, when
 * the GSD supervisor drives it.
 */
export async function requireInSwarm(
  terminal: string,
  tool: string,
  opts: { caller?: string | null; own?: ReadonlySet<string> } = {},
): Promise<void> {
  const caller = opts.caller === undefined ? whoami() : opts.caller;
  const typing = TYPING_TOOLS.has(tool);
  if (!typing && opts.own?.has(terminal)) return;
  const info = await hcGet(terminal);
  const address = info.address ?? terminal;
  if (!opts.own?.has(terminal) && !opts.own?.has(address)) {
    await requireDescendantOrMember(terminal, tool, caller, info, address);
  }
  if (typing && gsdSupervised(info)) throw new Error(gsdSupervisedReason(terminal));
}

/** The tools that type into a terminal, or interrupt it: one supervisor per terminal. */
const TYPING_TOOLS: ReadonlySet<string> = new Set([
  "prompt",
  "cancel",
  "answer_permission",
  "keys",
]);

async function requireDescendantOrMember(
  terminal: string,
  tool: string,
  caller: string | null,
  info: HcTerminal,
  address: string,
): Promise<void> {
  if (!caller) {
    throw new Error(
      `${terminal} was not started by you: outside a herdr-core terminal (HC_TERMINAL_ID is not set) ${tool} reaches only the terminals you spawned`,
    );
  }
  if (address === caller || terminal === caller) {
    throw new Error(`${terminal} is your own terminal`);
  }
  if (!(await inSwarmOf(caller, { ...info, address }))) {
    throw new Error(
      `${terminal} is not in your swarm: ${tool} reaches only terminals started under ${caller} and, for a shepherd, its adopted members`,
    );
  }
}

/**
 * The terminal `keys` and `answer_menu` may press keys in, or an error: the
 * caller must be inside an hc terminal, and the target must be in its own
 * swarm (its descendants and, for a shepherd, its adopted members), not its
 * own terminal, not finished, not a bridge (a bridge has no dialogs, its
 * permissions are answered over its socket) and not driven by the GSD
 * supervisor (`shepherd=auto`). Returns hc's info on it.
 */
export async function requireKeysTarget(
  terminal: string,
  caller: string | null,
  tool = "keys",
): Promise<HcTerminal> {
  if (!caller) {
    throw new Error(
      `${tool} works only from inside a herdr-core terminal (HC_TERMINAL_ID is not set): it presses keys in the caller's own swarm`,
    );
  }
  const info = await hcGet(terminal);
  await requireDescendantOrMember(terminal, tool, caller, info, info.address ?? terminal);
  if (info.state === "finished") throw new Error(`${terminal} has finished`);
  if (isBridge(info)) {
    throw new Error(
      `${terminal} is a bridge, not a plain terminal agent: answer its permission requests with answer_permission and send it text with prompt`,
    );
  }
  if (gsdSupervised(info)) throw new Error(gsdSupervisedReason(terminal));
  return info;
}

/**
 * Press keys in a plain terminal agent, to answer a dialog it shows, and read
 * its screen afterwards. Only for a terminal `requireKeysTarget` allows;
 * `caller` is the terminal this process runs in. There is one route, hc,
 * which reaches a terminal on another machine too.
 */
export async function pressKeys(
  terminal: string,
  keys: string[],
  caller: string | null = whoami(),
): Promise<KeysResult> {
  if (keys.length === 0) throw new Error("keys needs at least one key");
  if (keys.length > KEYS_MAX) throw new Error(`keys takes at most ${KEYS_MAX} keys at a time`);
  if (keys.some((key) => typeof key !== "string" || key.trim() === "")) {
    throw new Error("keys: a key name is empty");
  }
  await requireKeysTarget(terminal, caller);
  const pressed = await hcKeys(terminal, keys);
  const result: KeysResult = {
    terminal,
    keys,
    status: pressed.status ?? null,
    turn: typeof pressed.turn === "number" ? pressed.turn : null,
  };
  await sleep(KEYS_SETTLE_MS);
  try {
    result.screen = await readScreen(terminal, KEYS_SCREEN_CHARS);
  } catch (err) {
    result.screenError = errorMessage(err);
  }
  return result;
}

// ---- answer_menu -----------------------------------------------------------------------

/** After a key, the first look at the screen waits this long (shepherd's first pause). */
const MENU_SETTLE_MS = 250;

export interface AnswerMenuResult {
  terminal: string;
  /** The dialog was answered and closed. */
  answered: boolean;
  /** Per question answered or started: what was chosen. */
  picks: Answer[];
  /** The answerer stopped (or, in a dry run, would stop); the dialog is left as it is. */
  stopped?: boolean;
  /** Why it stopped. */
  reason?: string;
  /** Set for a dry run: nothing was pressed. */
  dryRun?: boolean;
  /** A dry run: what the answerer would do on this screen. */
  plan?: string;
  /** Every key pressed and every failed check, in order. */
  trace: string[];
  /** The tail of the screen at the end. */
  screen?: string;
  /** Reading the final screen failed. */
  screenError?: string;
}

/** The screen (no history), keys and status of a terminal, through hc. */
function hcMenuIo(terminal: string): MenuIo {
  const screen = (): Promise<string> => screenText(terminal);
  return {
    screen,
    press: async (key) => {
      await hcKeys(terminal, [key]);
      await sleep(MENU_SETTLE_MS);
      return screen();
    },
    state: async () => (await hcGet(terminal)).status?.state ?? null,
  };
}

/**
 * Answer the AskUserQuestion dialog on a plain terminal agent's screen on
 * the golden path (`src/gsd/menu.ts`): the one recommended option of a
 * single select, every real option of a multi-select, then submit;
 * closed-loop, never Esc. Refused when the question or a chosen option
 * touches a never-auto area (a discussion-area menu excepted), when no
 * single option is recommended, and for any target `keys` refuses. With
 * `dryRun` nothing is pressed: the plan and any refusal come back.
 */
export async function answerMenu(
  terminal: string,
  opts: { dryRun?: boolean; shouldStop?: () => boolean } = {},
  caller: string | null = whoami(),
): Promise<AnswerMenuResult> {
  await requireKeysTarget(terminal, caller, "answer_menu");
  const io = hcMenuIo(terminal);
  const tail = (text: string): string => capTail(text.trim(), KEYS_SCREEN_CHARS);
  const before = await io.screen();
  const d = parse(before);
  if (d === null) {
    return {
      terminal,
      answered: false,
      picks: [],
      stopped: true,
      reason: "no recognizable dialog on screen",
      trace: [],
      screen: tail(before),
    };
  }
  if (opts.dryRun) {
    const why = refusal(d, denyReason, isDiscussionMenu);
    return {
      terminal,
      answered: false,
      dryRun: true,
      plan: plan(d),
      picks: [],
      ...(why ? { stopped: true, reason: why } : {}),
      trace: [],
      screen: tail(before),
    };
  }
  const res = await answer(io, denyReason, {
    exempt: isDiscussionMenu,
    ...(opts.shouldStop ? { shouldStop: opts.shouldStop } : {}),
  });
  const result: AnswerMenuResult = {
    terminal,
    answered: res.ok,
    picks: res.answers,
    ...(res.ok ? {} : { stopped: true, reason: res.detail }),
    trace: res.steps,
  };
  try {
    result.screen = tail(await io.screen());
  } catch (err) {
    result.screenError = errorMessage(err);
  }
  return result;
}

// ---- command ---------------------------------------------------------------------------

/** After the probe key and after its backspace (shepherd's actuator waits 0.7 s). */
const PROBE_SETTLE_MS = 700;
/** How long `command` looks for the turn its send started, past hc's own wait. */
const COMMAND_START_WAIT_MS = 5_000;
const COMMAND_MAX_CHARS = 1_000;
/** A slash command (Claude Code, `/`) or a Codex skill (`$`): one line. */
const COMMAND_RE = /^[/$][A-Za-z0-9]/;

export interface CommandResult {
  terminal: string;
  command: string;
  /** The text was typed and Enter pressed. */
  sent: true;
  /**
   * A turn started. A command the agent runs itself, such as `/clear`,
   * starts none: false is no failure there.
   */
  started: boolean;
  /** What the input box held before, when it held something: a suggestion, cleared by typing. */
  suggestion?: string;
  status: string | null;
  turn: number | null;
}

/** The screen (no history) and keys of a terminal, through hc, for the probe. */
interface CommandIo {
  screen: () => Promise<string>;
  press: (key: string) => Promise<void>;
}

function hcCommandIo(terminal: string): CommandIo {
  return {
    screen: () => screenText(terminal),
    press: async (key) => {
      await hcKeys(terminal, [key]);
      await sleep(PROBE_SETTLE_MS);
    },
  };
}

/**
 * Tell Claude Code's suggested next prompt (grey text in the input box)
 * from a person's unsent draft, as shepherd's actuator does: type one key
 * and read the box. A suggestion is replaced (`x`), a draft grows (`<draft>x`).
 * The key is always taken back.
 */
async function probeInput(
  io: CommandIo,
  before: string,
): Promise<"suggestion" | "draft" | "unknown"> {
  await io.press("x");
  let after: string | null;
  try {
    after = splitScreen(await io.screen()).input;
  } finally {
    await io.press("backspace");
  }
  if (after === "x") return "suggestion";
  if (after === `${before}x`) return "draft";
  return "unknown";
}

/**
 * Type a slash command into a plain terminal agent and press Enter,
 * untagged: `prompt` wraps its text in `<hc from=...>`, which the agent reads
 * as chat, so a built-in command such as `/clear` never runs that way. Only
 * a `done` or `idle` terminal, and only one `keys` may reach. A non-empty
 * input box is probed first; a draft, or a box the probe cannot read, refuses
 * before anything is sent. `io` is for tests.
 */
export async function sendCommand(
  terminal: string,
  command: string,
  caller: string | null = whoami(),
  io: CommandIo = hcCommandIo(terminal),
): Promise<CommandResult> {
  const text = command.trim();
  if (!COMMAND_RE.test(text) || /[\r\n]/.test(text)) {
    throw new Error(
      `command takes one line that starts with / (or $ for Codex), such as /clear; send other text with prompt`,
    );
  }
  if (text.length > COMMAND_MAX_CHARS) {
    throw new Error(`command takes at most ${COMMAND_MAX_CHARS} characters`);
  }
  const info = await requireKeysTarget(terminal, caller, "command");
  const state = info.status?.state ?? null;
  if (state !== "done" && state !== "idle") {
    throw new Error(
      state === "blocked"
        ? `${terminal} is blocked: answer its dialog first (read, keys or answer_menu)`
        : `${terminal} is ${state ?? "not reporting a status"}: send a command only when it is done or idle (wait first)`,
    );
  }
  const box = splitScreen(await io.screen()).input;
  if (box === null) throw new Error(`${terminal}: no input box on its screen; nothing sent`);
  let suggestion: string | undefined;
  if (box) {
    const kind = await probeInput(io, box);
    if (kind === "draft") {
      throw new Error(
        `${terminal}: its input box holds an unsent draft, nothing sent: ${box.slice(0, 200)}`,
      );
    }
    if (kind !== "suggestion") {
      throw new Error(
        `${terminal}: could not tell what its input box holds, nothing sent: ${box.slice(0, 200)}`,
      );
    }
    suggestion = box;
  }
  const before = typeof info.turn === "number" ? info.turn : 0;
  const sent = await hcSendUntagged(terminal, text);
  let started = sent.started === true;
  let status = sent.status ?? null;
  let turn = typeof sent.turn === "number" ? sent.turn : null;
  const deadline = Date.now() + COMMAND_START_WAIT_MS;
  while (!started && Date.now() < deadline) {
    await sleep(250);
    const now = await hcGet(terminal);
    status = now.status?.state ?? null;
    turn = typeof now.turn === "number" ? now.turn : null;
    started = (turn ?? 0) > before || status === "working" || status === "blocked";
  }
  return {
    terminal,
    command: text,
    sent: true,
    started,
    ...(suggestion !== undefined ? { suggestion } : {}),
    status,
    turn,
  };
}

// ---- a shepherd's controls ------------------------------------------------------------

/**
 * One `shepherd.*` request to the shepherd bridge in `shepherd`: over its
 * socket here, through `herdr-swarm <op>` on its machine there. There is no
 * way through hc: only the bridge holds the buffer and the members.
 */
async function shepherdRequest<T>(
  shepherd: string,
  op: "stop" | "adopt" | "release",
  terminal?: string,
): Promise<T> {
  const info = await hcGet(shepherd);
  if (!isBridge(info)) throw new Error(`${shepherd} is not a shepherd`);
  if (isRemote(shepherd))
    return remoteOp<T>(shepherd, op, terminal === undefined ? [] : [terminal]);
  try {
    return (await withBridge(info, (c) =>
      // A shepherd answers these after the work: Stop waits for every member's cancel, a
      // member on another machine for up to its own exec timeout.
      c.request(
        `shepherd.${op}`,
        terminal === undefined ? undefined : { terminal },
        SHEPHERD_REQUEST_TIMEOUT_MS,
      ),
    )) as T;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("not a shepherd")) {
      throw new Error(`${shepherd} is not a shepherd`, { cause: err });
    }
    throw err;
  }
}

/**
 * `terminal` as the shepherd's machine names it. A shepherd on a machine is
 * reached through an exec there, where only that machine's terminals have a
 * name.
 */
function memberAddress(shepherd: string, terminal: string): string {
  const { machine } = splitAddress(shepherd);
  if (machine === null) return terminal;
  const member = splitAddress(terminal);
  if (member.machine !== machine) {
    throw new Error(
      `${terminal} is not on ${machine}: the shepherd ${shepherd} takes terminals of its own machine (${machine}/tX)`,
    );
  }
  return member.terminal;
}

/** An address the shepherd's machine gave, as it is written here. */
function fromShepherd(shepherd: string, terminal: string): string {
  const { machine } = splitAddress(shepherd);
  return machine === null || isRemote(terminal) ? terminal : `${machine}/${terminal}`;
}

/** `shepherd.stop`: the members that were interrupted and those that could not be. */
export interface StopResult {
  interrupted: string[];
  failed: { terminal: string; error: string }[];
}

/**
 * The soft killswitch of a shepherd: its delivery is paused, its turn and
 * queue cancelled, its buffered events dropped and every member interrupted.
 * Nothing is killed.
 */
export async function stopShepherd(shepherd: string): Promise<StopResult> {
  const result = await shepherdRequest<StopResult>(shepherd, "stop");
  return {
    interrupted: result.interrupted.map((t) => fromShepherd(shepherd, t)),
    failed: result.failed.map((f) => ({ ...f, terminal: fromShepherd(shepherd, f.terminal) })),
  };
}

/** Make the running `terminal` a member of `shepherd`; the answer is its member record. */
export async function adopt(shepherd: string, terminal: string): Promise<Adopted> {
  const member = await shepherdRequest<Adopted>(
    shepherd,
    "adopt",
    memberAddress(shepherd, terminal),
  );
  return {
    ...member,
    terminal: fromShepherd(shepherd, member.terminal),
    ...(member.sharedCheckout
      ? { sharedCheckout: member.sharedCheckout.map((t) => fromShepherd(shepherd, t)) }
      : {}),
  };
}

/** Let an adopted member of `shepherd` go; nothing happens for a child or a non-member. */
export async function release(shepherd: string, terminal: string): Promise<void> {
  await shepherdRequest<null>(shepherd, "release", memberAddress(shepherd, terminal));
}

// ---- wait -------------------------------------------------------------------------

export type WaitReason =
  "idle" | "turn_end" | "permission" | "error" | "exit" | "message" | "timeout";

export interface WaitResult {
  terminal: string;
  settled: boolean;
  reason: WaitReason;
  status: string | null;
  stopReason: string | null;
  turn: number;
  reply: string | null;
  pendingPermissions: PermissionRequest[];
  exit: { code: number | null; reason: string | null } | null;
  /** `reason: "message"`: the terminal that sent a message to this process's own terminal. */
  from?: string;
}

export interface WaitOptions {
  /** Aborting it ends the wait early, as a timeout would (`settled: false`). */
  signal?: AbortSignal;
}

/**
 * Wait until one of the terminals settles: nothing running or queued after a
 * turn, a permission pending, the agent gone, or the timeout. Every terminal's
 * last known state comes back; `settled` is true only for those that settled.
 */
export async function wait(
  terminals: string[],
  timeoutSeconds = DEFAULT_WAIT_SECONDS,
  opts: WaitOptions = {},
): Promise<WaitResult[]> {
  if (terminals.length === 0) throw new Error("wait needs at least one terminal");
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  if (opts.signal?.aborted) stop.abort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timeoutMs = Math.max(0, timeoutSeconds) * 1000;
  let outcomes: PromiseSettledResult<WaitResult>[];
  try {
    outcomes = await Promise.allSettled(
      terminals.map(async (terminal) => {
        try {
          return await waitOne(terminal, timeoutMs, stop.signal);
        } finally {
          // The first to settle, time out or fail ends the others: a rejection must
          // not leave them holding sockets or `hc wait` processes until the timeout.
          stop.abort();
        }
      }),
    );
  } finally {
    // The daemon waits many times on one per-task signal: a listener left
    // behind per wait would pile up there.
    opts.signal?.removeEventListener("abort", onAbort);
  }
  const results: WaitResult[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      throw toError(outcome.reason);
    }
    results.push(outcome.value);
  }
  return results;
}

async function waitOne(
  terminal: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WaitResult> {
  const info = await hcGet(terminal);
  if (info.state === "finished") return exited(info);
  if (!isBridge(info)) return waitHc(info, timeoutMs, signal);
  if (isRemote(terminal)) {
    const result = await viaExec(() => waitRemote(info, timeoutMs, signal));
    return result === NO_SWARM ? waitHc(info, timeoutMs, signal) : result;
  }
  try {
    return await waitBridge(info, timeoutMs, signal);
  } catch (err) {
    // The bridge may have gone away between `hc get` and the connect.
    const now = await hcGet(terminal).catch(() => null);
    if (now && now.state === "finished") return exited(now);
    throw err;
  }
}

/**
 * A bridge on another machine: `herdr-swarm wait` there, in exec slices under
 * hc's cap, until it settles, the caller's timeout, or the signal.
 */
async function waitRemote(
  info: HcTerminal,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WaitResult> {
  const address = info.address;
  const deadline = Date.now() + timeoutMs;
  const chunk = waitChunkSeconds();
  for (;;) {
    const remaining = Math.max(0, deadline - Date.now());
    const seconds = Math.min(chunk, Math.max(1, Math.ceil(remaining / 1000)));
    let result: WaitResult;
    try {
      result = await remoteOp<WaitResult>(address, "wait", ["--timeout", String(seconds)], {
        timeoutSeconds: execTimeoutFor(seconds),
        signal,
      });
    } catch (err) {
      if (!signal.aborted) throw err;
      const now = await hcGet(address).catch(() => info);
      return { ...exited(now), settled: false, reason: "timeout", exit: null };
    }
    // The remote printed its bare address.
    result.terminal = address;
    if (result.settled || signal.aborted || Date.now() >= deadline) return result;
  }
}

function exited(info: HcTerminal): WaitResult {
  return {
    terminal: info.address,
    settled: true,
    reason: "exit",
    status: info.status?.state ?? null,
    stopReason: null,
    turn: info.turn ?? 0,
    reply: null,
    pendingPermissions: [],
    exit: { code: info.exit_code ?? null, reason: info.reason ?? null },
  };
}

interface HcWaitJson {
  ended?: boolean;
  reason?: string;
  status?: string | null;
  turn?: number;
  exit_code?: number | null;
  signal?: string | null;
  from?: string;
}

async function waitHc(
  info: HcTerminal,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WaitResult> {
  const terminal = info.address;
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  let res: HcWaitJson;
  try {
    res = await hcJson<HcWaitJson>(["wait", terminal, "--json", "--timeout", String(seconds)], {
      timeoutMs: timeoutMs + 10_000,
      signal,
    });
  } catch (err) {
    if (!signal.aborted) throw err;
    const now = await hcGet(terminal).catch(() => info);
    return { ...exited(now), settled: false, reason: "timeout", exit: null };
  }
  const turn = res.turn ?? 0;
  // hc: `ended` is true for both a status change and an exit; `reason` tells them apart.
  const exitedNow = res.reason === "exit" || res.exit_code != null || Boolean(res.signal);
  // hc also ends a wait when some terminal sends a message to the caller's own terminal.
  const reason: WaitReason = exitedNow
    ? "exit"
    : res.reason === "message"
      ? "message"
      : !res.ended || res.reason === "timeout"
        ? "timeout"
        : res.status === "blocked"
          ? "permission"
          : res.status === "error"
            ? "error"
            : turn > 0
              ? "turn_end"
              : "idle";
  const reply =
    reason === "timeout" ? null : await readScreen(terminal, REPLY_CAP).catch(() => null);
  const result: WaitResult = {
    terminal,
    settled: reason !== "timeout",
    reason,
    status: res.status ?? null,
    stopReason: null,
    turn,
    reply,
    pendingPermissions: [],
    exit: exitedNow
      ? { code: res.exit_code ?? null, reason: res.signal ? `signal ${res.signal}` : null }
      : null,
  };
  if (reason === "message" && res.from) result.from = res.from;
  return result;
}

/** What the waiter tracks from `hello` and the notifications that follow. */
interface BridgeModel {
  running: boolean;
  queued: number;
  turn: number;
  pending: PermissionRequest[];
  status: Status;
  stopReason: string | null;
  exit: { code: number | null; reason: string | null } | null;
  /** A shepherd reports `working` between its turns while its members work. */
  shepherd: boolean;
}

interface Hello {
  state: State;
}

function modelFrom(state: State): BridgeModel {
  return {
    running: state.running,
    queued: state.queued,
    turn: state.turn,
    pending: [...state.pendingPermissions],
    status: state.status,
    stopReason: state.lastStopReason,
    exit: null,
    // An older bridge has no such field.
    shepherd: state.shepherd != null,
  };
}

/**
 * Fold one notification into the model. Returns true when the event can
 * settle a wait: `queue` and `turn.start` never do, because the bridge sends
 * `queue 0` a moment before the `turn.start` of the turn it just dequeued.
 */
function applyNotification(model: BridgeModel, method: string, params: unknown): boolean {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "turn.start":
      model.running = true;
      model.turn = Number(p.turn);
      model.pending = [];
      return false;
    case "turn.end":
      if (p.turn === model.turn) {
        model.running = false;
        model.stopReason = typeof p.stopReason === "string" ? p.stopReason : null;
      } else if (!model.running) {
        // A queued turn dropped by `cancel` while nothing was running.
        model.stopReason = typeof p.stopReason === "string" ? p.stopReason : null;
      }
      return true;
    case "queue":
      model.queued = Number(p.queued);
      return false;
    case "permission.request":
      model.pending.push(params as PermissionRequest);
      return true;
    case "permission.answered":
      model.pending = model.pending.filter((r) => r.requestId !== p.requestId);
      return false;
    case "status":
      model.status = params as Status;
      // The bridge reports `working` before it broadcasts `turn.start`, right after
      // the `queue 0` of the turn it dequeued: a working report means a turn runs.
      // A shepherd's `working` may be its waiting report, with no turn behind it.
      if (model.status.state === "working" && !model.shepherd) model.running = true;
      return true;
    case "exit":
      model.exit = {
        code: typeof p.code === "number" ? p.code : null,
        reason: typeof p.reason === "string" ? p.reason : null,
      };
      return true;
    case "__closed__":
      model.exit ??= { code: null, reason: "bridge connection closed" };
      return true;
    default:
      return false;
  }
}

function settledReason(model: BridgeModel): WaitReason | null {
  if (model.exit) return "exit";
  if (model.pending.length > 0) return "permission";
  if (model.status.state === "error") return "error";
  if (model.running || model.queued > 0) return null;
  // A shepherd whose turn ended stays `working` until its members are quiet and
  // their events are delivered: only then has it settled.
  if (model.shepherd && model.status.state === "working") return null;
  return model.turn === 0 ? "idle" : "turn_end";
}

async function waitBridge(
  info: HcTerminal,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<WaitResult> {
  return withBridge(info, async (client, hello, inbox) => {
    const first = hello.state;
    const model = modelFrom(first);
    let reason = settledReason(model);
    // What arrived with the hello reply is newer than its snapshot (the bridge
    // broadcasts to a client only after answering its hello): fold it in first.
    for (const e of inbox.drain()) {
      if (reason !== null) break;
      if (applyNotification(model, e.method, e.params)) reason = settledReason(model);
    }
    if (reason === null) {
      reason = await new Promise<WaitReason | null>((resolve) => {
        const finish = (r: WaitReason | null): void => {
          clearTimeout(timer);
          inbox.on(null);
          signal.removeEventListener("abort", onAbort);
          resolve(r);
        };
        const onAbort = (): void => finish(null);
        const timer = setTimeout(() => finish(null), timeoutMs);
        inbox.on((method, params) => {
          if (!applyNotification(model, method, params)) return;
          const r = settledReason(model);
          if (r) finish(r);
        });
        if (signal.aborted) finish(null);
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    let state = first;
    if (!model.exit) {
      try {
        state = (await client.request("state")) as State;
      } catch {
        /* the bridge went away; the hello snapshot is what we have */
      }
    }
    return {
      terminal: info.address,
      settled: reason !== null,
      reason: reason ?? "timeout",
      // The `status` report follows `turn.end`; the fresh snapshot has it.
      status: state.status.state,
      stopReason: model.stopReason,
      turn: model.turn,
      reply: capTail(agentText(state, model.turn), REPLY_CAP),
      pendingPermissions: model.pending,
      exit: model.exit,
    };
  });
}

// ---- read ---------------------------------------------------------------------------

export interface ReadResult {
  terminal: string;
  text: string;
}

/** The transcript of the last `turns` turns of a bridge, or the screen of any other terminal. */
export async function read(
  terminal: string,
  opts: { turns?: number; maxChars?: number } = {},
): Promise<ReadResult> {
  const info = await hcGet(terminal);
  const maxChars = opts.maxChars ?? DEFAULT_READ_CHARS;
  if (isBridge(info) && info.state !== "finished") {
    if (isRemote(terminal)) {
      const args = ["--turns", String(opts.turns ?? 1), "--max-chars", String(maxChars)];
      const remote = await viaExec(() => remoteOp<ReadResult>(terminal, "read", args));
      if (remote !== NO_SWARM) return { terminal, text: remote.text };
    } else {
      const state = (await withBridge(info, (c) => c.request("state"))) as State;
      return { terminal, text: formatTranscript(state, opts.turns ?? 1, maxChars) };
    }
  }
  return { terminal, text: await readScreen(terminal, maxChars) };
}

/** The A2A daemon hands back whole turns: this is the most it keeps of one. */
export const TURN_TEXT_CAP = 1_000_000;

/**
 * The agent text of a terminal's last ended turn, without `reply`'s cap: a bridge's
 * transcript entries for that turn, or the screen of any other terminal. Ended: a turn
 * that starts while the caller fetches (a prompt, or one the agent runs by itself) does
 * not take the place of the one whose end it heard of.
 */
export async function lastAgentText(terminal: string, maxChars = TURN_TEXT_CAP): Promise<string> {
  const info = await hcGet(terminal);
  if (isBridge(info) && info.state !== "finished") {
    if (isRemote(terminal)) {
      const args = ["--agent", "--max-chars", String(maxChars)];
      const remote = await viaExec(() => remoteOp<ReadResult>(terminal, "read", args));
      if (remote !== NO_SWARM) return remote.text;
    } else {
      const state = (await withBridge(info, (c) => c.request("state"))) as State;
      return capTail(agentText(state, lastEndedTurn(state)), maxChars);
    }
  }
  return readScreen(terminal, maxChars);
}

/** What hc shows of a terminal: its screen, and `history` lines scrolled off above it. */
async function screenText(terminal: string, history = 0): Promise<string> {
  const args = ["read", terminal, "--json", "--lines", String(history)];
  return (await hcJson<{ text?: string }>(args)).text ?? "";
}

async function readScreen(terminal: string, maxChars: number): Promise<string> {
  return capTail((await screenText(terminal, 200)).trim(), maxChars);
}

/** The PTY-style text of the last `turns` turns: prompts, agent text, tool lines, stop reason. */
export function formatTranscript(state: State, turns = 1, maxChars = DEFAULT_READ_CHARS): string {
  const last = state.turn;
  const first = Math.max(1, last - Math.max(1, turns) + 1);
  const lines: string[] = [];
  let current = -1;
  for (const entry of state.transcript) {
    if (entry.turn < first || entry.turn > last) continue;
    if (entry.turn !== current) {
      if (current !== -1) lines.push("");
      current = entry.turn;
    }
    switch (entry.role) {
      case "user":
        lines.push(entry.source === "agent" ? AGENT_TURN_LINE : `> ${entry.text}`);
        break;
      case "agent":
        lines.push(entry.text);
        break;
      case "tool": {
        const call = entry.toolCallId ? state.toolCalls[entry.toolCallId] : undefined;
        lines.push(call ? toolCallLine(call) : `[tool] ${entry.text}`);
        break;
      }
      default:
        break;
    }
  }
  if (!state.running && state.lastStopReason && current === last) {
    lines.push("", `-- ${state.lastStopReason} --`);
  }
  return capTail(lines.join("\n"), maxChars);
}

/** The turn that ended last: the latest, or while one runs, the latest before it. */
function lastEndedTurn(state: State): number {
  if (!state.running) return state.turn;
  let turn = 0;
  for (const e of state.transcript) if (e.turn < state.turn && e.turn > turn) turn = e.turn;
  return turn;
}

function agentText(state: State, turn: number): string {
  return state.transcript
    .filter((e) => e.turn === turn && e.role === "agent")
    .map((e) => e.text)
    .join("");
}

/** Keep the last `maxChars` characters (`tailChars`), marked as cut. */
export function capTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${TRUNCATED}\n${tailChars(text, maxChars)}`;
}

// ---- helpers ----------------------------------------------------------------------

interface Notification {
  method: string;
  params: unknown;
}

/**
 * The notifications of one bridge connection, held until something listens.
 * Registered before `hello` goes out, it catches what the bridge sends in the
 * same chunk as the reply; `drain` hands those over in order, `on` takes the
 * live ones from then on.
 */
class Inbox {
  private queued: Notification[] = [];
  private handler: NotificationListener | null = null;

  readonly push: NotificationListener = (method, params) => {
    if (this.handler) this.handler(method, params);
    else this.queued.push({ method, params });
  };

  /** Everything held so far, oldest first; the inbox forgets it. */
  drain(): Notification[] {
    const out = this.queued;
    this.queued = [];
    return out;
  }

  /** Deliver what comes next to `fn`; `null` holds notifications again. */
  on(fn: NotificationListener | null): void {
    this.handler = fn;
  }
}

/** No request of this library to a bridge takes this long, a shepherd's controls apart. */
const BRIDGE_REQUEST_TIMEOUT_MS = 60_000;
/** Past the 75 s a cancel on another machine can take (`remote.ts`, `hc.ts`). */
const SHEPHERD_REQUEST_TIMEOUT_MS = 180_000;

/** Connect to a bridge for one call: `hello`, run `fn`, end the connection. */
async function withBridge<T>(
  info: HcTerminal,
  fn: (client: BridgeClient, hello: Hello, inbox: Inbox) => Promise<T>,
  helloTimeoutMs?: number,
): Promise<T> {
  // hc forwards no ports: the port label of a remote bridge means nothing here.
  if (isRemote(info.address)) {
    throw new Error(`${info.address} is on another machine; its socket cannot be dialled here`);
  }
  const endpoint = await resolveEndpoint(info.address, undefined, info);
  const inbox = new Inbox();
  const { client, hello } = await connectBridge(endpoint, CLIENT_NAME, inbox.push, helloTimeoutMs);
  // As long as the remote route waits: a stopped bridge must not hold `kill`, a cancel or a
  // shepherd's Stop for ever.
  client.timeoutMs = BRIDGE_REQUEST_TIMEOUT_MS;
  try {
    return await fn(client, hello as Hello, inbox);
  } finally {
    client.end();
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function pollUntil(
  done: () => Promise<boolean>,
  ms: number,
  stepMs: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await done().catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}
