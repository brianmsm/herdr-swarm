import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { findOnPath } from "./registry.ts";

const execFileAsync = promisify(execFile);

/** `hc get --json`: the fields the swarm code reads; hc may add more. */
export interface HcTerminal {
  address: string;
  argv?: string[];
  cwd?: string;
  labels?: Record<string, string>;
  status?: { state?: string; app?: string; kind?: string; msg?: string } | null;
  state?: string;
  parent?: string | null;
  name?: string | null;
  template?: string | null;
  exit_code?: number | null;
  reason?: string | null;
  turn?: number;
  first_message?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function hcPath(): string | null {
  return findOnPath("hc");
}

/** Run `hc` with arguments and return stdout; throws with stderr on failure. */
export async function hc(args: string[], opts: HcOptions = {}): Promise<string> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 64 * 1024 * 1024,
      env: process.env,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string; code?: unknown };
    const detail = (e.stderr ?? "").trim() || e.message || String(err);
    throw new Error(`hc ${args.slice(0, 2).join(" ")} failed: ${detail}`, { cause: err });
  }
}

/** Run `hc` and parse its JSON stdout. */
export async function hcJson<T>(args: string[], opts: HcOptions = {}): Promise<T> {
  const out = await hc(args, opts);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new Error(`hc ${args.slice(0, 2).join(" ")}: not JSON: ${out.slice(0, 200)}`);
  }
}

/** Set labels on a terminal. Failures are returned, not thrown, so callers can log them. */
export async function hcLabel(
  terminal: string,
  labels: Record<string, string>,
): Promise<Error | null> {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
  if (pairs.length === 0) return null;
  try {
    await hc(["label", terminal, ...pairs]);
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

export async function hcGet(terminal: string): Promise<HcTerminal> {
  return hcJson<HcTerminal>(["get", terminal, "--json"]);
}

/** One row of `hc templates --json`; a file hc could not parse carries `error`. */
export interface HcTemplate {
  name: string;
  description?: string;
  command?: string;
  error?: string;
}

/** The templates hc knows, usable ones first in hc's order; broken ones keep their `error`. */
export async function hcTemplates(opts: HcOptions = {}): Promise<HcTemplate[]> {
  const res = await hcJson<{ templates?: HcTemplate[] }>(["templates", "--json"], opts);
  return res.templates ?? [];
}
