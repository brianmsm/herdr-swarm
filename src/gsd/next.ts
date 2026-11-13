/**
 * What the GSD rules would do next for a member that just ended a turn: the
 * suggestion a `--gsd` shepherd's `done` event carries (#19 step 1). It
 * runs the resolver, the router and the policy, with the stall guard and the
 * rate limits fed from `Caps`, the confirmed advances this shepherd saw.
 * Nothing here types into a terminal: the shepherd agent reads the
 * suggestion and decides, or, with `--golden`, `golden.ts` acts on it.
 */

import type { HcTerminal } from "../hc.ts";
import { forRoot, HOUR_MS, type RepoMemory, type SendRecord } from "./history.ts";
import { defaultDeps, type GsdDeps } from "./io.ts";
import {
  ADVANCE,
  ANSWER,
  decide,
  HOLD,
  INBOX,
  REPLY,
  splitScreen,
  TRIAGE,
  type Action,
} from "./policy.ts";
import { resolve } from "./resolver.ts";
import { route } from "./router.ts";
import {
  ADAPTERS,
  defaultGsdConfig,
  viewOf,
  type GsdConfig,
  type NextStep,
  type TerminalView,
  type Workflow,
} from "./types.ts";

/** `answer` and `reply` come only with `--golden` (`NextOptions.golden`). */
export type NextAction = "advance" | "hold" | "inbox" | "triage" | "answer" | "reply";

/** `Event.next` in docs/bridge-protocol.md. */
export interface GsdNext {
  workflow: Exclude<Workflow, "none">;
  root: string;
  phase: string | null;
  situation: string;
  /** The policy's action, lowercased. */
  action: NextAction;
  rule: string;
  reason: string;
  /** What to type: the router's command (advance, and a gate's command). */
  command?: string;
  /** advance only: the agent's fresh-session command, to send before `command`. */
  clear?: string;
  /**
   * advance only: what the member's input box holds. It is Claude Code's
   * suggested next prompt or the person's unsent draft; plain text cannot
   * tell them apart, so the `command` tool probes it before it types.
   */
  input?: string;
  /** The router's state fingerprint, for the stall guard. */
  fingerprint?: string;
  /** reply only (`--golden`, a prose question offering a recommended option): the text to send. */
  reply?: string;
  /**
   * `--golden`: what golden mode did about it without the shepherd agent
   * (advanced, answered the menu, replied). The event is a note then.
   */
  handled?: string;
  /** `--golden`: it tried and failed; nothing more was typed, and the agent decides. */
  goldenError?: string;
  /** `--golden --triage`: the verdict on what golden mode was about to answer, or why there is none. */
  triage?:
    | { class: string; confidence: number; rationale: string; backend: string }
    | { error: string; backend: string };
}

/** The rules whose answer holds a member until the person acts: the caps. */
export const CAP_RULES: ReadonlySet<string> = new Set(["stall", "rate-repo", "rate-global"]);

/** Per root, this many of the newest records outlive the hour: the stall guard and the clear baseline read them. */
const KEEP_PER_ROOT = 5;

const ACTIONS: Partial<Record<Action, NextAction>> = {
  [ADVANCE]: "advance",
  [HOLD]: "hold",
  [INBOX]: "inbox",
  [TRIAGE]: "triage",
  [ANSWER]: "answer",
  [REPLY]: "reply",
};

/**
 * The confirmed advances one shepherd saw, in memory: the input of the stall
 * guard (two advances that left the fingerprint as it was) and of the rate
 * limits (per repo and overall, per hour). "Overall" is this shepherd's
 * members only; nothing is shared between shepherds or kept across a restart.
 */
export class Caps {
  private records: SendRecord[] = [];

  /** A confirmed send, as `history.SendRecord`; only `kind: "sent"`, `confirmed: true` count. */
  record(rec: SendRecord, now: number = Date.now()): void {
    this.records.push({ ...rec });
    this.prune(now);
  }

  /** The history of `root` as the policy reads it. */
  memory(root: string | null, now: number = Date.now()): RepoMemory {
    this.prune(now);
    return forRoot(this.records, root, { now, keep: KEEP_PER_ROOT });
  }

  /** The records kept, oldest first. */
  all(): SendRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  /** Drop records older than an hour, except the newest few of each root. */
  private prune(now: number): void {
    const seen = new Map<string | null, number>();
    const kept: SendRecord[] = [];
    for (let i = this.records.length - 1; i >= 0; i--) {
      const rec = this.records[i]!;
      const root = rec.root ?? null;
      const n = seen.get(root) ?? 0;
      seen.set(root, n + 1);
      if (now - Number(rec.ts ?? 0) <= HOUR_MS || n < KEEP_PER_ROOT) kept.push(rec);
    }
    this.records = kept.reverse();
  }
}

/**
 * Whether an advance should start a fresh session first (shepherd
 * `actuator.wants_clear`). Golden mode clears before every command. Otherwise
 * never without a baseline (no send recorded for the root, or no phase); GSD
 * Core clears on a phase change (D2); GSD Path follows the terminal's
 * `shepherd.path_clear` arm (D3): A never (the default), B on a phase change,
 * C always.
 */
export function wantsClear(
  step: NextStep,
  view: TerminalView,
  lastPhase: string | null,
  sendsForRoot: number,
  golden = false,
): boolean {
  if (golden) return true;
  if (sendsForRoot === 0 || lastPhase === null) return false;
  if (step.workflow === "core") return step.phase !== lastPhase;
  if (step.workflow === "path") {
    const arm = (view.labels["shepherd.path_clear"] ?? "A").toUpperCase();
    if (arm === "B") return step.phase !== lastPhase;
    if (arm === "C") return true;
  }
  return false;
}

/**
 * `--golden`: the guards golden mode adds to the policy (shepherd DESIGN
 * §7k), worked out for the member's checkout once the rules know it.
 */
export interface GoldenGuards {
  /** S2: why another agent session on `root` counts as active, or null. */
  sibling(view: TerminalView, root: string): Promise<string | null>;
  /** S4: why the checkout left the branch the member was pinned to, or null. */
  branchMoved(view: TerminalView, root: string): Promise<string | null>;
}

export interface NextOptions {
  /** The member's screen as the `done` event read it; null when it could not be read. */
  screenText: string | null;
  caps: Caps;
  cfg?: GsdConfig;
  deps?: GsdDeps;
  now?: number;
  /**
   * `--golden`: decide on the golden path (D13), with these guards. A
   * blocked member on a question menu then gets a suggestion too: `answer`.
   */
  golden?: GoldenGuards;
}

/**
 * The GSD rules' suggestion for a terminal: null unless it is `done` (or,
 * with `golden`, blocked on a question menu), runs an agent the rules know
 * (`ADAPTERS`) and works in a GSD project. The sibling guard (S2) and the
 * branch pin (S4) are applied with `golden` only. An advance with text in the
 * input box carries it as `input` instead of holding (see `GsdNext.input`).
 */
export async function nextFor(info: HcTerminal, opts: NextOptions): Promise<GsdNext | null> {
  const view = viewOf(info);
  const app = view.app;
  const asked =
    view.state === "done" ||
    (opts.golden !== undefined && view.state === "blocked" && view.kind === "question");
  if (!asked || app === null || !Object.hasOwn(ADAPTERS, app)) return null;
  const deps = opts.deps ?? defaultDeps();
  const { root, workflow } = await resolve(view.cwd, deps);
  if (root === null || workflow === "none") return null;
  const step = await route(root, workflow, opts.cfg ?? defaultGsdConfig(deps.home), deps);
  const mem = opts.caps.memory(root, opts.now ?? Date.now());
  // The input box: shepherd's live actuator probes it (one key) to tell a
  // suggested prompt from a draft, and only it may (`actuatorProbes`).
  // Nothing here types, so the probe is the `command` tool's: the decision
  // skips the input-not-empty hold and the box goes out as `input`.
  const golden = opts.golden;
  const d = decide(view, step, {
    screenText: opts.screenText,
    history: mem.history,
    actuatorProbes: true,
    ...(golden
      ? {
          golden: true,
          sibling: await golden.sibling(view, root),
          branchMoved: await golden.branchMoved(view, root),
        }
      : {}),
  });
  const next: GsdNext = {
    workflow,
    root,
    phase: step.phase,
    situation: step.situation,
    action: ACTIONS[d.action] ?? "hold",
    rule: d.rule,
    reason: d.reason,
  };
  if (d.action === REPLY) {
    if (d.command) next.reply = d.command;
  } else if (d.command) next.command = d.command;
  if (
    d.action === ADVANCE &&
    wantsClear(step, view, mem.lastPhase, mem.sendsForRoot, golden !== undefined)
  ) {
    next.clear = ADAPTERS[app]!.fresh;
  }
  if (d.action === ADVANCE && opts.screenText !== null) {
    const typed = splitScreen(opts.screenText).input;
    if (typed) next.input = typed;
  }
  if (step.fingerprint) next.fingerprint = step.fingerprint;
  return next;
}
