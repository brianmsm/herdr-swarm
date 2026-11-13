/**
 * Golden mode (`--golden`, on top of `--gsd`; shepherd DESIGN §7k, D13): the
 * GSD rules act on their own suggestion, without a turn of the shepherd
 * agent. For a TUI member of this machine in a GSD project:
 *
 * - advance: `/clear` (before every command, D13), then the command, both
 *   through `sendCommand`, which probes the input box and refuses a draft;
 * - a question menu (blocked): `answerMenu`, the golden path of
 *   `menu.ts`, closed-loop;
 * - a prose question at turn end that offers a "(Recommended)" option: the
 *   reply "Go with the recommended option.", only into an empty input box.
 *
 * What it did goes on the suggestion as `handled`, and the watcher's event
 * becomes a note that starts no turn. When it does not act (hold, inbox,
 * triage, a menu it stopped on, a failure), the event reaches the agent as a
 * plain `--gsd` suggestion does, and the agent tells the user (D13a).
 *
 * The safeguards are the policy's: never-auto areas on the question and on
 * each chosen option (the answerer's check), the caps, the sibling guard
 * (S2: another agent session active on the checkout) and the branch pin (S4:
 * the checkout left the branch the member was on when golden mode first saw
 * it). Shepherd's triage veto (an LLM classifier) is not ported: the
 * never-auto words are the only content gate.
 *
 * S2 re-check (#41): a member held by the sibling guard is asked again on its
 * own, once the sibling's quiet window ends (`Activity.quietAt`) or, for a
 * sibling busy now, every `RECHECK_POLL_MS`. The re-check is the full path
 * (`next`): the guards, the caps, the branch pin, Stop. Whatever it finds
 * other than the same hold goes out as a `note` event of the member
 * (`GsdAdvisor.attach`), acted on or not, and the timer ends. A member
 * that is gone or no longer `done`, a new answer for it, `forget` and a
 * closing shepherd end it too; a paused one keeps it and asks after resume.
 *
 * Stop is the killswitch: once the shepherd is paused, stopped or closing,
 * or the watcher gave up waiting (its `AbortSignal`), no further key is
 * pressed. That is checked before each act, between `/clear` and the
 * command, and before every key of a menu.
 */

import { hcGet, hcJson, type HcTerminal } from "../hc.ts";
import {
  answerMenu,
  prompt,
  requireKeysTarget,
  sendCommand,
  whoami,
  type AnswerMenuResult,
  type CommandResult,
} from "../swarm.ts";
import { errorMessage, sleep as realSleep } from "../util.ts";
import { defaultDeps, type GsdDeps } from "./io.ts";
import { Caps, nextFor, type GoldenGuards, type GsdNext } from "./next.ts";
import { isDiscussionMenu, menuQuestion, splitScreen } from "./policy.ts";
import {
  classify,
  GOLDEN_VETO,
  scrub,
  valid,
  type TriageBackend,
  type TriageCase,
  type Verdict,
} from "./triage.ts";
import { cachedRootOf, checkoutBranch, Workspace } from "./space.ts";
import { defaultGsdConfig, viewOf, type GsdConfig, type TerminalView } from "./types.ts";

/** S2 re-check: how often a member held by a busy sibling is asked again. */
export const RECHECK_POLL_MS = 60_000;
/** One re-check, its act included (the bridge's own limit for an answer). */
const RECHECK_TIMEOUT_MS = 180_000;
/** How often a triage wait looks whether golden mode was stopped. */
const STOP_POLL_MS = 250;
/** Past the sibling's quiet time, so it reads as quiet. */
const RECHECK_MARGIN_MS = 1_000;

/**
 * What a re-check found, for the member's `note` event: `handled` when it acted (a note that
 * starts no turn), `next` alone when it did not (the agent is woken, as for a `done` with the
 * same answer), `nextError` when the re-check failed.
 */
export type GoldenNote = (
  terminal: string,
  what: { handled?: string; next?: GsdNext; nextError?: string },
) => void;

/** Run `fn` after `ms`; the answer cancels it. */
export type Timer = (fn: () => void, ms: number) => () => void;

const realTimer: Timer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};

/** How long golden mode waits for a member to settle after `/clear`. */
const CLEAR_SETTLE_MS = 5_000;
const CLEAR_POLL_MS = 250;

/**
 * Everything golden mode does to a terminal or asks hc about, injected:
 * `src/swarm.ts` and `src/hc.ts` in the bridge (`liveGoldenActs`), fakes in
 * tests.
 */
export interface GoldenActs {
  command(terminal: string, text: string): Promise<Pick<CommandResult, "started">>;
  answerMenu(
    terminal: string,
    shouldStop: () => boolean,
  ): Promise<Pick<AnswerMenuResult, "answered" | "picks" | "reason">>;
  /** Send a line of prose as a message (hc send), to a terminal `keys` may press keys in. */
  reply(terminal: string, text: string): Promise<void>;
  /** The terminal's screen now (no history). */
  screen(terminal: string): Promise<string>;
  /** The terminal's status state now. */
  state(terminal: string): Promise<string | null>;
  /** Every live terminal's address and cwd (`hc ls`). */
  list(): Promise<{ address: string; cwd?: string | null }[]>;
  /** One terminal's full record (`hc get`). */
  get(terminal: string): Promise<HcTerminal>;
}

export interface GoldenOptions {
  caps: Caps;
  acts: GoldenActs;
  /** The shepherd is paused, stopped or closing: suggest, never act, and stop an act under way. */
  halted?: () => boolean;
  /** The shepherd is closing: a re-check due then is dropped, not kept for later. */
  closing?: () => boolean;
  /**
   * `--triage`: classify a menu or a reply before golden mode gives it, and leave one called
   * `prod_or_destructive` or `credentials` to the agent and the user (shepherd's golden veto).
   */
  triage?: TriageBackend;
  /** Tests replace the re-check's timers and its poll. */
  timer?: Timer;
  recheckPollMs?: number;
  /** Terminals that are never siblings: the shepherd's own. */
  self?: string | null;
  cfg?: GsdConfig;
  deps?: GsdDeps;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class Golden {
  private readonly opts: GoldenOptions;
  private readonly deps: GsdDeps;
  private readonly cfg: GsdConfig;
  private readonly rootOf: (cwd: string) => Promise<string | null>;
  /** S4: the branch each member's checkout was on when golden mode first saw it. */
  private readonly pins = new Map<string, string>();
  /** S2: when the sibling the last check found goes quiet; null for one busy now. */
  private readonly quietAt = new Map<string, number | null>();
  /** S2 re-check: one timer per held member, by address; the value cancels it. */
  private readonly timers = new Map<string, () => void>();
  /** S2 re-checks under way, by address: aborted when a new answer for the member comes. */
  private readonly inflight = new Map<string, AbortController>();
  /** Bumped by `cancel`: an answer under way then knows it was replaced. */
  private readonly epochs = new Map<string, number>();
  private notify: GoldenNote | null = null;

  constructor(opts: GoldenOptions) {
    this.opts = opts;
    this.deps = opts.deps ?? defaultDeps();
    this.cfg = opts.cfg ?? defaultGsdConfig(this.deps.home);
    this.rootOf = cachedRootOf(this.deps);
  }

  /** Where a re-check's findings go: the watcher's `note` (`GsdAdvisor.attach`). */
  attach(note: GoldenNote): void {
    this.notify = note;
  }

  /** The member left the shepherd: a later adoption pins its branch afresh, and no re-check is due. */
  forget(terminal: string): void {
    this.pins.delete(terminal);
    this.quietAt.delete(terminal);
    this.cancel(terminal);
  }

  /** The members waiting on a re-check, for tests and the curious. */
  rechecking(): string[] {
    return [...this.timers.keys()];
  }

  /**
   * The suggestion for `info`, acted on when golden mode may: see the header.
   * `signal`, the watcher's, aborts when it stops waiting for the answer.
   */
  async next(
    info: HcTerminal,
    screenText: string | null,
    signal?: AbortSignal,
  ): Promise<GsdNext | null> {
    // A new answer for the member replaces any re-check, due or under way: two acts never
    // type into one terminal at once.
    this.cancel(info.address);
    return this.decideAndAct(info, screenText, signal);
  }

  /** `next` without the cancel: a re-check's own answer must not abort itself. */
  private async decideAndAct(
    info: HcTerminal,
    screenText: string | null,
    signal?: AbortSignal,
  ): Promise<GsdNext | null> {
    const epoch = this.epochs.get(info.address) ?? 0;
    const next = await nextFor(info, {
      screenText,
      caps: this.opts.caps,
      cfg: this.cfg,
      deps: this.deps,
      now: this.now(),
      golden: this.guards(),
    });
    const stopped = (): boolean => this.opts.halted?.() === true || signal?.aborted === true;
    const terminal = info.address;
    // Cancelled meanwhile (the member left, or a newer answer took over): no re-check for this one.
    const current = (this.epochs.get(info.address) ?? 0) === epoch;
    if (next && current && isSiblingHold(next) && this.opts.closing?.() !== true) {
      const quiet = this.quietAt.get(terminal) ?? null;
      this.arm(terminal, quiet === null ? this.poll() : quiet - this.now() + RECHECK_MARGIN_MS);
    }
    if (!next || stopped()) return next;
    try {
      if (next.action === "advance") await this.advance(terminal, next, stopped);
      else if (next.action === "answer") await this.answer(info, next, stopped);
      else if (next.action === "reply") await this.reply(info, next, stopped);
    } catch (err) {
      next.goldenError = errorMessage(err);
    }
    return next;
  }

  private poll(): number {
    return this.opts.recheckPollMs ?? RECHECK_POLL_MS;
  }

  private arm(terminal: string, ms: number): void {
    // The timer only: the re-check that arms the next look must not abort itself.
    this.timers.get(terminal)?.();
    const timer = this.opts.timer ?? realTimer;
    this.timers.set(
      terminal,
      timer(() => void this.recheck(terminal), Math.max(ms, RECHECK_MARGIN_MS)),
    );
  }

  private cancel(terminal: string): void {
    this.epochs.set(terminal, (this.epochs.get(terminal) ?? 0) + 1);
    this.timers.get(terminal)?.();
    this.timers.delete(terminal);
    this.inflight.get(terminal)?.abort();
    this.inflight.delete(terminal);
  }

  /** S2: ask about a held member again, the full path; tell the watcher what changed. */
  private async recheck(terminal: string): Promise<void> {
    this.timers.delete(terminal);
    if (this.opts.closing?.()) return;
    if (this.opts.halted?.()) {
      // Paused or stopped: keep asking, so the hold clears after a resume.
      this.arm(terminal, this.poll());
      return;
    }
    // Aborted by `cancel`: a new answer for the member came while this one ran.
    const mine = new AbortController();
    this.inflight.set(terminal, mine);
    try {
      await this.recheckOnce(terminal, mine.signal);
    } finally {
      if (this.inflight.get(terminal) === mine) this.inflight.delete(terminal);
    }
  }

  private async recheckOnce(terminal: string, cancelled: AbortSignal): Promise<void> {
    let info: HcTerminal;
    try {
      info = { ...(await this.opts.acts.get(terminal)), address: terminal };
    } catch {
      return; // gone
    }
    if (info.status?.state !== "done" || cancelled.aborted) return; // it moved on
    let screen: string | null = null;
    try {
      screen = await this.opts.acts.screen(terminal);
    } catch {
      /* the rules read a missing screen as such */
    }
    if (cancelled.aborted) return;
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(RECHECK_TIMEOUT_MS)]);
    let next: GsdNext | null;
    try {
      next = await this.decideAndAct(info, screen, signal);
    } catch (err) {
      if (!cancelled.aborted) {
        this.notify?.(terminal, {
          nextError: `re-check after a sibling hold failed: ${errorMessage(err)}`,
        });
      }
      return;
    }
    // Replaced by a new answer: that one speaks for the member.
    if (cancelled.aborted) return;
    if (!next || isSiblingHold(next)) return; // still held: the next look is armed
    // Acted: a note. Did not: the answer alone, which wakes the agent as a `done` would.
    this.notify?.(terminal, next.handled ? { handled: next.handled, next } : { next });
  }

  private async advance(terminal: string, next: GsdNext, stopped: () => boolean): Promise<void> {
    if (!next.command) return;
    const sent: string[] = [];
    if (next.clear) {
      await this.opts.acts.command(terminal, next.clear);
      sent.push(next.clear);
      await this.settle(terminal);
      if (stopped()) {
        next.goldenError = `stopped before the command; ${next.clear} was sent`;
        return;
      }
    }
    const r = await this.opts.acts.command(terminal, next.command);
    this.opts.caps.record({
      kind: "sent",
      confirmed: r.started,
      ts: this.now(),
      root: next.root,
      fingerprintBefore: next.fingerprint ?? null,
      phase: next.phase,
    });
    sent.push(next.command);
    if (!r.started) {
      next.goldenError = `sent ${sent.join(", then ")}, but no turn started`;
      return;
    }
    next.handled = `advanced: ${sent.join(", then ")}`;
  }

  /** After `/clear`: the member reports idle (or the wait runs out; `command` checks the state). */
  private async settle(terminal: string): Promise<void> {
    const sleep = this.opts.sleep ?? realSleep;
    for (let waited = 0; waited < CLEAR_SETTLE_MS; waited += CLEAR_POLL_MS) {
      if ((await this.opts.acts.state(terminal)) === "idle") return;
      await sleep(CLEAR_POLL_MS);
    }
  }

  private async answer(info: HcTerminal, next: GsdNext, stopped: () => boolean): Promise<void> {
    const terminal = info.address;
    // D13b: a menu that picks which areas to discuss acts on nothing: no veto to ask for.
    const msg = info.status?.msg ?? null;
    if (!isDiscussionMenu(menuQuestion(msg)) && (await this.vetoed(info, next, null, stopped)))
      return;
    if (stopped()) return;
    const r = await this.opts.acts.answerMenu(terminal, stopped);
    const picks = r.picks
      .filter((p) => p.chosen.length > 0)
      .map((p) => `${p.question} → ${p.chosen.join(", ")}`)
      .join("; ");
    if (r.answered) {
      next.handled = `answered the menu: ${picks || "submitted"}`;
      return;
    }
    // D13a: golden mode will not answer it; the agent tells the user why.
    next.action = "inbox";
    next.rule = "golden-menu-stopped";
    next.reason = `${r.reason ?? "the answerer stopped"}${picks ? ` (answered so far: ${picks})` : ""}`;
  }

  /**
   * The reply goes only into an empty input box, read again now: the `done`
   * screen is as old as the router and the guards. `hc send` would append to
   * a draft, and only slash commands go through `sendCommand`'s probe.
   */
  private async reply(info: HcTerminal, next: GsdNext, stopped: () => boolean): Promise<void> {
    const terminal = info.address;
    if (!next.reply) return;
    const screen = await this.opts.acts.screen(terminal);
    const typed = splitScreen(screen).input;
    if (typed === null || typed) {
      next.goldenError =
        typed === null
          ? "no input box on its screen; nothing sent"
          : `the input box holds text; nothing sent: ${typed}`;
      return;
    }
    if (await this.vetoed(info, next, screen, stopped)) return;
    if (stopped()) return;
    // The router, the guards and the veto took their time: the person may have answered or
    // started typing since. Looked at again, right before the send.
    if ((await this.opts.acts.state(terminal)) !== "done") {
      next.goldenError = "no longer waiting at the end of its turn; nothing sent";
      return;
    }
    const now = splitScreen(await this.opts.acts.screen(terminal)).input;
    if (now === null || now) {
      next.goldenError = "the input box changed while golden mode decided; nothing sent";
      return;
    }
    await this.opts.acts.reply(terminal, next.reply);
    next.handled = `replied: ${next.reply}`;
  }

  /**
   * `--triage`: classify what golden mode is about to answer. The verdict goes on `next.triage`;
   * a vetoing class turns the answer into an inbox item (`golden-veto`). No backend, a failure or
   * an invalid answer vetoes nothing: the never-auto words already ran, as in shepherd.
   */
  private async vetoed(
    info: HcTerminal,
    next: GsdNext,
    screen: string | null,
    stopped: () => boolean,
  ): Promise<boolean> {
    const backend = this.opts.triage;
    if (!backend) return false;
    let text = screen;
    if (text === null) {
      try {
        text = await this.opts.acts.screen(info.address);
      } catch {
        text = "";
      }
    }
    const output = splitScreen(text).output;
    const tail = output
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim())
      .slice(-30)
      .join("\n");
    const msg = info.status?.msg ?? null;
    const c: TriageCase = {
      terminal: info.address,
      repo: next.root.slice(next.root.lastIndexOf("/") + 1) || null,
      workflow: next.workflow,
      situation: next.situation,
      state: info.status?.state ?? null,
      kind: info.status?.kind ?? null,
      question: msg ? scrub(msg) : null,
      screen_tail: scrub(tail),
      next_command: next.command ?? null,
    };
    // Stop, a pause or the watcher giving up ends the wait: the caller types nothing then.
    const gaveUp = new AbortController();
    const watch = setInterval(() => {
      if (stopped()) gaveUp.abort();
    }, STOP_POLL_MS);
    let v: Verdict;
    try {
      v = await classify(c, backend, gaveUp.signal);
    } finally {
      clearInterval(watch);
    }
    next.triage = valid(v)
      ? { class: v.cls, confidence: v.confidence, rationale: v.rationale, backend: v.backend }
      : { error: v.error ?? "no verdict", backend: v.backend };
    if (!valid(v) || !GOLDEN_VETO.has(v.cls)) return false;
    next.action = "inbox";
    next.rule = "golden-veto";
    next.reason = `triage says ${v.cls}: ${v.rationale}`;
    return true;
  }

  private guards(): GoldenGuards {
    return {
      sibling: (view, root) => this.sibling(view, root),
      branchMoved: (view, root) => this.branchMoved(view, root),
    };
  }

  /** S2 over the live terminals on `root`, other than the member and the shepherd. */
  private async sibling(view: TerminalView, root: string): Promise<string | null> {
    const skip = new Set([view.address, this.opts.self ?? ""]);
    const views: TerminalView[] = [view];
    for (const t of await this.opts.acts.list()) {
      if (skip.has(t.address) || !t.cwd || (await this.rootOf(t.cwd)) !== root) continue;
      try {
        views.push(viewOf({ ...(await this.opts.acts.get(t.address)), address: t.address }));
      } catch {
        /* gone since the list */
      }
    }
    const ws = await Workspace.create(views, this.rootOf);
    const hit = ws.activeSibling(view, root, {
      now: this.now(),
      quietMs: this.cfg.siblingQuietMs,
    });
    this.quietAt.set(view.address, hit?.quietAt ?? null);
    return hit?.why ?? null;
  }

  private async branchMoved(view: TerminalView, root: string): Promise<string | null> {
    const branch = await checkoutBranch(root, this.deps);
    if (branch === null) return null;
    const pinned = this.pins.get(view.address);
    if (pinned === undefined) {
      this.pins.set(view.address, branch);
      return null;
    }
    if (branch === pinned) return null;
    // GSD's own branching moves the checkout too: a phase or milestone branch (GSD Core's default
    // templates `gsd/phase-{phase}-{slug}` and `gsd/{milestone}-{slug}`, GSD Path's
    // `gsd-path/M001`), and back to the base branch when it merges. Follow those; stop on any
    // other move, which is someone else switching the checkout.
    if (isGsdBranch(branch) || isGsdBranch(pinned)) {
      this.pins.set(view.address, branch);
      return null;
    }
    return (
      `checkout is on \`${branch}\`, but ${view.address} was on \`${pinned}\` when golden mode ` +
      `first saw it; release it and adopt it again to accept the new branch`
    );
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
}

/** A branch GSD names itself (its default templates); a custom template stays under S4. */
export function isGsdBranch(branch: string): boolean {
  return branch.startsWith("gsd/") || branch.startsWith("gsd-path/");
}

function isSiblingHold(next: GsdNext): boolean {
  return next.action === "hold" && next.rule === "sibling-active";
}

/**
 * The acts of a shepherd bridge: through `src/swarm.ts` as the bridge's own
 * terminal, so `command` and `answerMenu` keep their scope checks (members
 * only, never a terminal the Python shepherd drives).
 */
export function liveGoldenActs(): GoldenActs {
  return {
    command: (terminal, text) => sendCommand(terminal, text),
    answerMenu: (terminal, shouldStop) => answerMenu(terminal, { shouldStop }),
    // The target check `command` and `answer_menu` make: a member, never a terminal another
    // supervisor drives.
    reply: async (terminal, text) => {
      await requireKeysTarget(terminal, whoami(), "golden reply");
      await prompt(terminal, text);
    },
    screen: async (terminal) =>
      (await hcJson<{ text?: string }>(["read", terminal, "--json", "--lines", "0"])).text ?? "",
    state: async (terminal) => (await hcGet(terminal)).status?.state ?? null,
    list: async () =>
      (await hcJson<{ terminals?: { address: string; cwd?: string | null }[] }>(["ls", "--json"]))
        .terminals ?? [],
    get: (terminal) => hcGet(terminal),
  };
}
