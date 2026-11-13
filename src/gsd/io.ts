/**
 * The only ways the GSD rules reach the outside: a program runner and a
 * file-system probe. Both are injected so tests can fake them; the defaults
 * use `node:child_process` and `node:fs`.
 */

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";

export interface RunResult {
  /** The exit code; null when a signal ended the program. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs: number;
  /** Written to the program's stdin, which is then closed (a triage `cmd:` backend). */
  input?: string;
  /** Ends the program when aborted; the run then rejects. */
  signal?: AbortSignal;
}

/**
 * Runs a program. Resolves with its exit code and output, whatever the code;
 * rejects only when it could not be started or ran past the timeout (as
 * Python's `subprocess.run` raises `OSError` or `TimeoutExpired`).
 */
export type Runner = (argv: string[], opts: RunOptions) => Promise<RunResult>;

export interface GsdFs {
  /** True for a regular file (symlinks followed), as `Path.is_file()`. */
  isFile(path: string): boolean;
  /** True for a directory (symlinks followed), as `Path.is_dir()`. */
  isDir(path: string): boolean;
}

export interface GsdDeps {
  run: Runner;
  fs: GsdFs;
  /** Where the resolver stops walking up for a marker outside git. */
  home: string;
}

export const nodeRunner: Runner = (argv, opts) =>
  new Promise((resolve, reject) => {
    const [file, ...args] = argv;
    if (!file) {
      reject(new Error("empty argv"));
      return;
    }
    const child = execFile(
      file,
      args,
      {
        timeout: opts.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          // The caller ended it: not the timeout's doing, though it is killed the same way.
          if (opts.signal?.aborted) {
            reject(new Error(`${argv.join(" ")} was stopped`));
            return;
          }
          if (e.killed) {
            reject(new Error(`${argv.join(" ")} timed out after ${opts.timeoutMs} ms`));
            return;
          }
          if (e.signal) {
            resolve({ code: null, stdout, stderr });
            return;
          }
          if (typeof e.code !== "number") {
            // Not started: ENOENT, EACCES, ...
            reject(err);
            return;
          }
          resolve({ code: e.code, stdout, stderr });
          return;
        }
        resolve({ code: 0, stdout, stderr });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });

function stat(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    // ENOTDIR, ELOOP, EACCES: Python's is_file()/is_dir() answer False too.
    return undefined;
  }
}

export const nodeFs: GsdFs = {
  isFile(path) {
    return stat(path)?.isFile() ?? false;
  },
  isDir(path) {
    return stat(path)?.isDirectory() ?? false;
  },
};

export function defaultDeps(): GsdDeps {
  return { run: nodeRunner, fs: nodeFs, home: homedir() };
}
