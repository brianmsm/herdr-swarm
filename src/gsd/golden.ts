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
import { sleep as realSleep } from "../util.ts";
import { defaultDeps, type GsdDeps } from "./io.ts";
import { Caps, nextFor, type GoldenGuards, type GsdNext } from "./next.ts";
import { splitScreen } from "./policy.ts";
import { cachedRootOf, checkoutBranch, Workspace } from "./space.ts";
import { defaultGsdConfig, viewOf, type GsdConfig, type TerminalView } from "./types.ts";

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

  constructor(opts: GoldenOptions) {
    this.opts = opts;
    this.deps = opts.deps ?? defaultDeps();
    this.cfg = opts.cfg ?? defaultGsdConfig(this.deps.home);
    this.rootOf = cachedRootOf(this.deps);
  }

  /** The member left the shepherd: a later adoption pins its branch afresh. */
  forget(terminal: string): void {
    this.pins.delete(terminal);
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
    const next = await nextFor(info, {
      screenText,
      caps: this.opts.caps,
      cfg: this.cfg,
      deps: this.deps,
      now: this.now(),
      golden: this.guards(),
    });
    const stopped = (): boolean => this.opts.halted?.() === true || signal?.aborted === true;
    if (!next || stopped()) return next;
    const terminal = info.address;
    try {
      if (next.action === "advance") await this.advance(terminal, next, stopped);
      else if (next.action === "answer") await this.answer(terminal, next, stopped);
      else if (next.action === "reply") await this.reply(terminal, next, stopped);
    } catch (err) {
      next.goldenError = err instanceof Error ? err.message : String(err);
    }
    return next;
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

  private async answer(terminal: string, next: GsdNext, stopped: () => boolean): Promise<void> {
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
  private async reply(terminal: string, next: GsdNext, stopped: () => boolean): Promise<void> {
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
    if (stopped()) return;
    await this.opts.acts.reply(terminal, next.reply);
    next.handled = `replied: ${next.reply}`;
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
    return (
      `checkout is on \`${branch}\`, but ${view.address} was on \`${pinned}\` when golden mode ` +
      `first saw it; release it and adopt it again to accept the new branch`
    );
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }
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
