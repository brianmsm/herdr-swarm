/**
 * Driving a bridge on another machine. hc forwards no ports, so a remote
 * bridge's socket is unreachable from here: the swarm library runs
 * `herdr-swarm <op> tX --json` there through `hc exec --on <m>` and reads the
 * JSON it printed. A machine without herdr-swarm is remembered for this
 * process, and its terminals are driven through hc (`hc send`, `hc wait`,
 * `hc read` with the full address) at lower fidelity.
 */
import { HcError, hcExec, splitAddress, type HcExecResult, type HcTemplate } from "./hc.ts";
import type { Op } from "./ops.ts";

/** hc caps `exec --timeout` at 600 s: a remote wait runs in slices under it. */
export const WAIT_CHUNK_SECONDS = 590;
/** What the exec gets on top of the wait's own timeout, to start and answer. */
const EXEC_MARGIN_SECONDS = 10;
const OP_TIMEOUT_SECONDS = 60;
const PROBE_TIMEOUT_SECONDS = 30;

/** Machines where an exec found no herdr-swarm, for this process. */
const noSwarm = new Set<string>();
/** Machines where a probe found it, for this process: `ls` asks once. */
const hasSwarm = new Set<string>();

/** Thrown when the terminal's machine has no herdr-swarm: the caller drives it through hc. */
export class NoSwarmThere extends Error {
  readonly machine: string;
  constructor(machine: string, cause?: unknown) {
    super(
      `herdr-swarm is not installed on ${machine} (script/install-remote ${machine} puts it there)`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "NoSwarmThere";
    this.machine = machine;
  }
}

/** Whether this process has already found `machine` without herdr-swarm. */
export function lacksSwarm(machine: string): boolean {
  return noSwarm.has(machine);
}

/** Forget what was learnt about machines (tests). */
export function forgetMachines(): void {
  noSwarm.clear();
  hasSwarm.clear();
}

/**
 * The wait slice a remote `wait` runs per exec: `HERDR_SWARM_WAIT_CHUNK_SECONDS`
 * (tests use small values), else 590.
 */
export function waitChunkSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HERDR_SWARM_WAIT_CHUNK_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return WAIT_CHUNK_SECONDS;
  return Math.min(WAIT_CHUNK_SECONDS, raw);
}

/**
 * hc could not start the program there: only its own `spawn_failed`. Never
 * the message: a local failure's text carries the argv, prompt included.
 */
function notFound(err: HcError): boolean {
  return err.kind === "spawn_failed";
}

/** Run `argv` on `machine`; a missing program there is remembered and reported as NoSwarmThere. */
async function execThere(
  machine: string,
  argv: string[],
  opts: { timeoutSeconds: number; signal?: AbortSignal },
): Promise<HcExecResult> {
  if (noSwarm.has(machine)) throw new NoSwarmThere(machine);
  let res: HcExecResult;
  try {
    res = await hcExec(machine, argv, opts);
  } catch (err) {
    if (err instanceof HcError && notFound(err)) {
      noSwarm.add(machine);
      throw new NoSwarmThere(machine, err);
    }
    throw err;
  }
  if (res.code === 127 && /not found/i.test(res.stderr)) {
    noSwarm.add(machine);
    throw new NoSwarmThere(machine);
  }
  return res;
}

export interface RemoteOpOptions {
  timeoutSeconds?: number;
  signal?: AbortSignal;
}

/**
 * Run `herdr-swarm <op> <tX> --json <args>` on the terminal's machine and
 * parse what it printed. Its failure (stderr `error: ...`) becomes an error
 * here with the same message.
 */
export async function remoteOp<T>(
  address: string,
  op: Op,
  args: string[] = [],
  opts: RemoteOpOptions = {},
): Promise<T> {
  const { machine, terminal } = splitAddress(address);
  if (machine === null) throw new Error(`${address} is not on a machine`);
  const res = await execThere(machine, ["herdr-swarm", op, terminal, "--json", ...args], {
    timeoutSeconds: opts.timeoutSeconds ?? OP_TIMEOUT_SECONDS,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (res.timedOut) throw new Error(`herdr-swarm ${op} ${address}: hc exec ran out of time`);
  if (res.code !== 0) {
    const detail = (res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`).replace(
      /^error: /,
      "",
    );
    throw new Error(`herdr-swarm ${op} ${address} failed: ${detail}`);
  }
  try {
    return JSON.parse(res.stdout) as T;
  } catch {
    throw new Error(`herdr-swarm ${op} ${address}: not JSON: ${res.stdout.slice(0, 200)}`);
  }
}

/** `hc exec --on <m> -- herdr-swarm --version`: whether herdr-swarm answers there (remembered). */
export async function probeSwarm(machine: string): Promise<boolean> {
  if (noSwarm.has(machine)) return false;
  if (hasSwarm.has(machine)) return true;
  try {
    const res = await execThere(machine, ["herdr-swarm", "--version"], {
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
    });
    if (res.code === 0) hasSwarm.add(machine);
    return res.code === 0;
  } catch (err) {
    if (err instanceof NoSwarmThere) return false;
    throw err;
  }
}

/** The exec timeout for one wait slice of `seconds`. */
export function execTimeoutFor(seconds: number): number {
  return seconds + EXEC_MARGIN_SECONDS;
}

/** The templates hc knows on `machine`: `hc exec --on <m> -- hc templates --json`. */
export async function remoteTemplates(machine: string): Promise<HcTemplate[]> {
  const res = await hcExec(machine, ["hc", "templates", "--json"], { timeoutSeconds: 30 });
  if (res.code !== 0) {
    throw new Error(
      `cannot list the templates on ${machine}: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
  try {
    return (JSON.parse(res.stdout) as { templates?: HcTemplate[] }).templates ?? [];
  } catch {
    throw new Error(`hc templates on ${machine}: not JSON: ${res.stdout.slice(0, 200)}`);
  }
}
