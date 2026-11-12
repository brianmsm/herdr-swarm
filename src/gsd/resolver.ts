/** Terminal working directory to project root and workflow (shepherd DESIGN §4.2). */

import { dirname, join, normalize } from "node:path";

import { defaultDeps, type GsdDeps } from "./io.ts";
import type { Workflow } from "./types.ts";

export const PATH_MARKER = join(".project", "STATE.md");
export const CORE_MARKER = join(".planning", "STATE.md");

export interface Resolved {
  root: string | null;
  workflow: Workflow;
}

/** `git rev-parse --show-toplevel` from `cwd`; null outside git or when git fails. */
export async function gitRoot(cwd: string, deps: GsdDeps = defaultDeps()): Promise<string | null> {
  let out;
  try {
    out = await deps.run(["git", "-C", cwd, "rev-parse", "--show-toplevel"], { timeoutMs: 5_000 });
  } catch {
    return null;
  }
  const top = out.stdout.trim();
  if (out.code !== 0 || !top) return null;
  return top;
}

/** Path wins over Core: dual-marker repos were migrated Core -> Path. */
export function detectWorkflow(root: string, deps: Pick<GsdDeps, "fs"> = defaultDeps()): Workflow {
  if (deps.fs.isFile(join(root, PATH_MARKER))) return "path";
  if (deps.fs.isFile(join(root, CORE_MARKER))) return "core";
  return "none";
}

/** `Path(p)`: collapsed separators and `.`, no trailing slash (`..` is kept). */
function pathOf(p: string): string {
  const n = normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/**
 * The project root and workflow of a working directory.
 *
 * The root is the git toplevel (worktrees are their own roots). When cwd is
 * not in a git repo, walk up looking for a workflow marker so a non-git
 * project is still recognized (the routers then report their own errors),
 * stopping at the home directory.
 */
export async function resolve(cwd: string, deps: GsdDeps = defaultDeps()): Promise<Resolved> {
  if (!cwd) return { root: null, workflow: "none" };
  const root = await gitRoot(cwd, deps);
  if (root !== null) return { root, workflow: detectWorkflow(root, deps) };
  const home = pathOf(deps.home);
  let candidate = pathOf(cwd);
  for (;;) {
    const workflow = detectWorkflow(candidate, deps);
    if (workflow !== "none") return { root: candidate, workflow };
    if (candidate === home) break;
    const parent = dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return { root: null, workflow: "none" };
}
