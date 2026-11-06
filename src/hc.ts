import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { findOnPath } from "./registry.ts";

const execFileAsync = promisify(execFile);

export interface HcTerminal {
  address: string;
  labels?: Record<string, string>;
  status?: { app?: string; state?: string } | null;
  state?: string;
  [key: string]: unknown;
}

export function hcPath(): string | null {
  return findOnPath("hc");
}

/** Run `hc` with arguments and return stdout; throws with stderr on failure. */
export async function hc(args: string[], opts: { timeoutMs?: number } = {}): Promise<string> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 64 * 1024 * 1024,
      env: process.env,
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string; code?: unknown };
    const detail = (e.stderr ?? "").trim() || e.message || String(err);
    throw new Error(`hc ${args.slice(0, 2).join(" ")} failed: ${detail}`, { cause: err });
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
  const out = await hc(["get", terminal, "--json"]);
  return JSON.parse(out) as HcTerminal;
}
