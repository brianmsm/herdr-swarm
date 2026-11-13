/**
 * Ask each workflow's own deterministic router what is next (shepherd DESIGN §4.3).
 *
 * The shepherd never parses STATE.md itself: GSD Path's `pipeline_state.py
 * status` and GSD Core's `gsd-tools smart-entry --json` are the only
 * authorities.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

import { defaultDeps, type GsdDeps } from "./io.ts";
import { head, pyJsonDumps, pyStr, splitlines } from "./py.ts";
import {
  defaultGsdConfig,
  GATE_APPROVAL,
  GATE_HUMAN,
  GATE_NONE,
  makeStep,
  type GsdConfig,
  type NextStep,
  type Workflow,
} from "./types.ts";
import { errorMessage } from "../util.ts";

type Json = Record<string, unknown>;

/** Path phases whose run is itself an owner approval; never auto-advance into them. */
export const PATH_APPROVAL_PHASES = new Set(["ship", "roadmap"]);
/** Core situations that are mechanical continuations. */
export const CORE_ADVANCE_SITUATIONS = new Set(["planning", "executing"]);
export const CORE_APPROVAL_SITUATIONS = new Set(["complete"]);
export const CORE_HUMAN_REASONS: Record<string, string> = {
  "no-project": "no .planning project",
  paused: "work was paused deliberately",
  blocked: "STATE.md lists blockers",
  "verify-failed": "verification failed",
  "needs-first-phase": "roadmap has no phases",
  "verify-pending": "verification / UAT is conversational and needs the owner",
  "idle-stranded": "idle with unpushed work",
  unknown: "smart-entry could not classify the state",
};

/** The 16-hex-digit fingerprint of `parts`, identical to shepherd's `_fp`. */
export function fingerprint(...parts: unknown[]): string {
  return createHash("sha256").update(pyJsonDumps(parts)).digest("hex").slice(0, 16);
}

function obj(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

/** `d.get(key, dflt)`: the default only when the key is absent. */
function get(d: Json, key: string, dflt: unknown): unknown {
  return key in d ? d[key] : dflt;
}

/** A Python `len()` of a truthy value, for the pending-answers count. */
function len(value: unknown): number {
  if (Array.isArray(value) || typeof value === "string") return value.length;
  if (value && typeof value === "object") return Object.keys(value).length;
  return 0;
}

function phaseOf(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

async function runJson(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  deps: GsdDeps,
): Promise<Json> {
  const out = await deps.run(argv, { cwd, timeoutMs });
  if (out.code !== 0) {
    throw new Error(`exit ${pyStr(out.code)}: ${head((out.stderr || out.stdout).trim(), 300)}`);
  }
  return JSON.parse(out.stdout) as Json;
}

/** `git rev-parse HEAD`; a failure to run git is a router error, as in Python. */
export async function gitHead(root: string, deps: GsdDeps = defaultDeps()): Promise<string | null> {
  const out = await deps.run(["git", "-C", root, "rev-parse", "HEAD"], { timeoutMs: 5_000 });
  if (out.code !== 0) return null;
  return out.stdout.trim() || null;
}

function errorStep(workflow: Workflow, root: string, err: unknown): NextStep {
  const message = errorMessage(err);
  return makeStep({
    workflow,
    root,
    situation: "router-error",
    gate: GATE_HUMAN,
    reason: `router failed: ${message}`,
    fingerprint: fingerprint("error", message),
  });
}

// ---------------------------------------------------------------- GSD Path

/** The project's selected Path runtime (gsd-path SKILL.md, "runtime selection"). */
export async function pathHelperDir(
  root: string,
  cfg: GsdConfig,
  deps: GsdDeps = defaultDeps(),
): Promise<string> {
  const declared = join(root, ".gsd-path", "runtime.json");
  if (deps.fs.isFile(declared)) {
    const selector = join(root, ".gsd-path", "status_runtime.py");
    const out = await deps.run(["python3", "-B", selector, "--repo", root, "--runtime-path"], {
      timeoutMs: cfg.routerTimeoutMs,
    });
    if (out.code !== 0 || !out.stdout.trim()) {
      throw new Error(`runtime selection failed: ${head((out.stderr || out.stdout).trim(), 300)}`);
    }
    const lines = splitlines(out.stdout.trim());
    return lines[lines.length - 1] ?? "";
  }
  const legacy = join(root, ".gsd-path", "runtime");
  if (deps.fs.isDir(legacy)) return legacy;
  return join(cfg.gsdPathSkill, "scripts");
}

export async function pathStatus(
  root: string,
  cfg: GsdConfig,
  deps: GsdDeps = defaultDeps(),
): Promise<Json> {
  const helpers = await pathHelperDir(root, cfg, deps);
  let script = join(helpers, "pipeline_state.py");
  if (!deps.fs.isFile(script)) script = join(helpers, "scripts", "pipeline_state.py");
  return runJson(
    ["python3", "-B", script, "status", "--repo", root],
    root,
    cfg.routerTimeoutMs,
    deps,
  );
}

export function normalizePath(root: string, status: Json): NextStep {
  const state = obj(status.state);
  const route = obj(status.route);
  const git = obj(status.git);
  const pending = status.pending_answers || [];
  const phase = state.phase;
  const situation = `${pyStr(phase)}/${pyStr(state.status)}`;
  const action = route.action;
  const fp = fingerprint(
    "path",
    phase,
    state.status,
    state.milestone,
    git.head,
    len(pending),
    action,
  );
  const base = {
    workflow: "path" as const,
    root,
    situation,
    phase: phaseOf(phase),
    fingerprint: fp,
    raw: status,
  };

  if (status.pending_error) {
    return makeStep({
      ...base,
      gate: GATE_HUMAN,
      reason: `pending-answers error: ${pyStr(status.pending_error)}`,
    });
  }
  if (len(pending)) {
    return makeStep({
      ...base,
      gate: GATE_HUMAN,
      reason: `${len(pending)} pending answer(s) in .project/discuss/ANSWERS.md`,
    });
  }
  if (action !== "run-phase") {
    return makeStep({
      ...base,
      gate: GATE_HUMAN,
      reason: `${pyStr(action)}: ${pyStr(get(route, "reason", ""))}`.trim(),
    });
  }
  if (typeof route.phase === "string" && PATH_APPROVAL_PHASES.has(route.phase)) {
    return makeStep({
      ...base,
      gate: GATE_APPROVAL,
      skill: "gsd-path",
      reason: `${route.phase} is an owner gate (never pre-approvable)`,
    });
  }
  return makeStep({
    ...base,
    gate: GATE_NONE,
    skill: "gsd-path",
    reason: `continue ${pyStr(route.phase)} (${pyStr(get(route, "reason", ""))})`,
  });
}

// ---------------------------------------------------------------- GSD Core

export function coreEntry(root: string, cfg: GsdConfig, deps: GsdDeps = defaultDeps()) {
  return runJson(
    ["node", cfg.gsdTools, "smart-entry", "--json", "--cwd", root],
    root,
    cfg.routerTimeoutMs,
    deps,
  );
}

export function normalizeCore(root: string, entry: Json, head: string | null = null): NextStep {
  const situation = (entry.situation as string) || "unknown";
  const signals = obj(entry.signals);
  const actions = ((entry.actions as unknown[]) || []).map(obj);
  const recommended = actions.find((a) => a.recommended) ?? actions[0] ?? {};
  const phase = signals.current_phase;
  const fp = fingerprint("core", situation, phase, signals.status, signals.progress, head);
  const base = {
    workflow: "core" as const,
    root,
    situation: String(situation),
    phase: phaseOf(phase),
    fingerprint: fp,
    raw: entry,
  };
  if (CORE_ADVANCE_SITUATIONS.has(situation) && recommended.command) {
    return makeStep({
      ...base,
      gate: GATE_NONE,
      command: strOrNull(recommended.command),
      reason: (entry.summary as string) || situation,
    });
  }
  if (CORE_APPROVAL_SITUATIONS.has(situation)) {
    return makeStep({
      ...base,
      gate: GATE_APPROVAL,
      command: strOrNull(recommended.command),
      reason: "milestone complete: completion/ship needs the owner",
    });
  }
  return makeStep({
    ...base,
    gate: GATE_HUMAN,
    command: strOrNull(recommended.command),
    reason: Object.hasOwn(CORE_HUMAN_REASONS, situation)
      ? CORE_HUMAN_REASONS[situation]!
      : situation,
  });
}

// ---------------------------------------------------------------- dispatch

export async function route(
  root: string | null,
  workflow: Workflow,
  cfg: GsdConfig = defaultGsdConfig(),
  deps: GsdDeps = defaultDeps(),
): Promise<NextStep> {
  if (root === null || workflow === "none") {
    return makeStep({
      workflow: "none",
      root: root || null,
      situation: "-",
      gate: GATE_HUMAN,
      reason: "not a GSD project",
    });
  }
  try {
    if (workflow === "path") return normalizePath(root, await pathStatus(root, cfg, deps));
    const entry = await coreEntry(root, cfg, deps);
    return normalizeCore(root, entry, await gitHead(root, deps));
  } catch (err) {
    // Any router failure is a human item.
    return errorStep(workflow, root, err);
  }
}
