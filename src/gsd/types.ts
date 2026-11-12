/**
 * Core types of the GSD rules layer, ported from shepherd's `model.py` and
 * the config keys its rules read (`config.py`).
 */

import { homedir } from "node:os";
import { join } from "node:path";

import type { HcTerminal } from "../hc.ts";

/** Gate values for `NextStep.gate`. */
/** Mechanical: the shepherd may advance. */
export const GATE_NONE = "none";
/** Needs the owner: answers, UAT, blockers, errors. */
export const GATE_HUMAN = "human";
/** An approval the owner must give (ship, roadmap, milestone). */
export const GATE_APPROVAL = "approval";
export type Gate = typeof GATE_NONE | typeof GATE_HUMAN | typeof GATE_APPROVAL;

export type Workflow = "path" | "core" | "none";

export const DANGEROUS_FLAGS = ["--dangerously-skip-permissions", "--yolo"];

/** Per-agent command conventions (shepherd DESIGN §4.5). */
export const ADAPTERS: Record<string, { prefix: string; fresh: string }> = {
  "claude-code": { prefix: "/", fresh: "/clear" },
  codex: { prefix: "$", fresh: "/new" },
};

/** What the rules read about one terminal. */
export interface TerminalView {
  address: string;
  space: string;
  tab: string;
  /** The OSC 7501 app (claude-code, codex, ...), or null for plain programs. */
  app: string | null;
  /** Basename of the foreground argv[0]. */
  program: string;
  /** idle | working | done | blocked | error | null */
  state: string | null;
  /** permission | question | auth (blocked only) */
  kind: string | null;
  msg: string | null;
  title: string | null;
  turn: number;
  statusMs: number | null;
  cwd: string;
  labels: Record<string, string>;
  dangerous: boolean;
  raw: Record<string, unknown>;
}

export function isAgent(view: TerminalView): boolean {
  return view.app !== null;
}

export function optedIn(view: TerminalView, label: string, value: string): boolean {
  return view.labels[label] === value;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function basename(part: string): string {
  return part.slice(part.lastIndexOf("/") + 1);
}

/** A `TerminalView` from hc's terminal info (`TerminalView.from_hc`). */
export function viewOf(info: HcTerminal): TerminalView {
  const t = info as Record<string, unknown>;
  const labels: Record<string, string> = { ...(info.labels ?? {}) };
  const where = labels.where || str(t.where) || "";
  const sep = where.indexOf(" / ");
  const space = sep < 0 ? where : where.slice(0, sep);
  const tab = sep < 0 ? "" : where.slice(sep + 3);
  const status = record(t.status);
  const fg = record(t.foreground);
  const argvRaw = (fg.argv || t.argv || []) as unknown;
  const argv = Array.isArray(argvRaw) ? argvRaw.map(String) : [];
  const statusMs = t.status_ms;
  return {
    address: info.address,
    space: space || "?",
    tab: tab || "?",
    app: str(status.app),
    program: argv.length ? basename(argv[0] ?? "") : "",
    state: str(status.state),
    kind: str(status.kind),
    msg: str(status.msg),
    title: str(t.title),
    turn: Math.trunc(Number(t.turn || 0)) || 0,
    statusMs: typeof statusMs === "number" ? statusMs : null,
    cwd: str(fg.cwd) || str(t.cwd) || "",
    labels,
    dangerous: argv.some((part) => DANGEROUS_FLAGS.includes(part)),
    raw: t,
  };
}

/** What a workflow's own router says is next (shepherd DESIGN §4.3). */
export interface NextStep {
  workflow: Workflow;
  root: string | null;
  /** path: `<phase>/<status>`; core: the smart-entry situation. */
  situation: string;
  gate: Gate;
  reason: string;
  /** path: the router skill to invoke (`gsd-path`). */
  skill: string | null;
  /** core: the runtime-formatted command (`/gsd-progress --next`). */
  command: string | null;
  /** Phase identity, for clear-on-phase-change. */
  phase: string | null;
  fingerprint: string | null;
  raw: Record<string, unknown>;
}

export type NextStepInit = Pick<NextStep, "workflow" | "root" | "situation" | "gate" | "reason"> &
  Partial<NextStep>;

export function makeStep(init: NextStepInit): NextStep {
  return { skill: null, command: null, phase: null, fingerprint: null, raw: {}, ...init };
}

/** The text that would be sent to a terminal running `app`. */
export function renderCommand(step: NextStep, app: string | null): string | null {
  if (step.command) return step.command;
  if (step.skill) {
    const prefix = ADAPTERS[app ?? ""]?.prefix ?? "/";
    return `${prefix}${step.skill}`;
  }
  return null;
}

/** The config keys the rules read (shepherd `config.py`). */
export interface GsdConfig {
  /** GSD Core's `gsd-tools.cjs`. */
  gsdTools: string;
  /** The GSD Path skill directory (its `scripts/` holds the default runtime). */
  gsdPathSkill: string;
  /** Per router call. */
  routerTimeoutMs: number;
  /** S2: a sibling that changed this recently is still active. */
  siblingQuietMs: number;
}

export function defaultGsdConfig(home: string = homedir()): GsdConfig {
  return {
    gsdTools: join(home, ".claude", "gsd-core", "bin", "gsd-tools.cjs"),
    gsdPathSkill: join(home, ".claude", "skills", "gsd-path"),
    routerTimeoutMs: 20_000,
    siblingQuietMs: 600_000,
  };
}
