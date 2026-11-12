/**
 * Helpers for the `src/gsd` suites (shepherd's `tests/helpers.py`): a view
 * builder, fixtures, and fakes for the runner and the file system so no test
 * runs git, node or python3 or reads a real repo.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { GsdDeps, GsdFs, RunOptions, RunResult, Runner } from "../src/gsd/io.ts";
import type { TerminalView } from "../src/gsd/types.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "gsd");

export function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as Record<string, unknown>;
}

export function view(overrides: Partial<TerminalView> = {}): TerminalView {
  return {
    address: "t9",
    space: "demo",
    tab: "orient",
    app: "claude-code",
    program: "claude",
    state: "done",
    kind: null,
    msg: null,
    title: "Execute plan",
    turn: 3,
    statusMs: 0,
    cwd: "/tmp/demo",
    labels: {},
    dangerous: false,
    raw: {},
    ...overrides,
  };
}

export function deep<T>(value: T): T {
  return structuredClone(value);
}

/** An in-memory file system: the files and directories it holds. */
export function fakeFs(
  files: Iterable<string> = [],
  dirs: Iterable<string> = [],
): GsdFs & {
  files: Set<string>;
  dirs: Set<string>;
} {
  const f = new Set(files);
  const d = new Set(dirs);
  return {
    files: f,
    dirs: d,
    isFile: (p) => f.has(p),
    isDir: (p) => d.has(p),
  };
}

export interface RunCall {
  argv: string[];
  opts: RunOptions;
}

type Reply = Partial<RunResult> | Error;

/**
 * A runner answering each argv from `reply`; every call is recorded. A reply
 * that is an Error rejects, as a program that could not start.
 */
export function fakeRunner(reply: (argv: string[], opts: RunOptions) => Reply): Runner & {
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  const run = (async (argv: string[], opts: RunOptions) => {
    calls.push({ argv, opts });
    const r = reply(argv, opts);
    if (r instanceof Error) throw r;
    return { code: 0, stdout: "", stderr: "", ...r };
  }) as Runner & { calls: RunCall[] };
  run.calls = calls;
  return run;
}

/** A runner that fails the test if anything is run. */
export const noRunner: Runner = async (argv) => {
  throw new Error(`unexpected run: ${argv.join(" ")}`);
};

export function deps(over: Partial<GsdDeps> = {}): GsdDeps {
  return { run: noRunner, fs: fakeFs(), home: "/home/u", ...over };
}
