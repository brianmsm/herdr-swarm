import { execFile } from "node:child_process";

/** Small helpers shared across the CLI, the swarm library and the A2A code. */

/** The message of an error, or the string form of anything else thrown. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The checkout `cwd` is in (git's toplevel), or null when it is in none or
 * git does not answer in time.
 */
export function gitToplevel(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      { timeout: 5_000 },
      (err, stdout) => {
        const top = err ? "" : String(stdout).trim();
        resolve(top || null);
      },
    );
  });
}
