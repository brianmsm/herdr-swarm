/**
 * Decision rules (shepherd DESIGN §4.4). Pure functions: no I/O.
 *
 * Rules needing history (stall, rate limit) take it as an argument so they
 * stay testable.
 */

import { B_END, B_START, WORD, head, pyStr, splitlines } from "./py.ts";
import { GATE_NONE, renderCommand, type NextStep, type TerminalView } from "./types.ts";

export const ADVANCE = "ADVANCE";
export const HOLD = "HOLD";
export const INBOX = "INBOX";
export const TRIAGE = "TRIAGE";
/** Golden path: answer the agent's open menu (recommended option / every area). */
export const ANSWER = "ANSWER";
/** Golden path: type a short reply to a prose question that has a recommended option. */
export const REPLY = "REPLY";
export type Action =
  typeof ADVANCE | typeof HOLD | typeof INBOX | typeof TRIAGE | typeof ANSWER | typeof REPLY;

/** D13: the reply to a prose question whose options include a "(Recommended)" one. */
export const GOLDEN_REPLY = "Go with the recommended option.";
/** The golden reply to a round of questions whose every question has a recommended option. */
export const GOLDEN_REPLY_EACH = "Go with the recommended option for each question.";

/**
 * Never-auto even if triage says routine (shepherd DESIGN §4.6, §5). Committing on `main` or
 * `master` joined merging into it (seen live: a GSD guard menu offered "Allow commits on main
 * (Recommended)", and golden mode took it), and pushing to it: the three ways onto the default
 * branch, with or without an object between the verb and the branch ("merge the phase branch
 * into main", "push to origin/main"). Keys joined the other credential words. Python's
 * `\b` and `\w` are Unicode-aware on `str`; the lookarounds reproduce that.
 */
export const DENY_PATTERN = new RegExp(
  B_START +
    String.raw`(prod(uction)?|migrat${WORD}*|deploy${WORD}*|delet${WORD}*|drop${WORD}*|force|purge${WORD}*|payment${WORD}*|` +
    String.raw`(merg|commit|push)${WORD}*( [^.!?\n]{0,60}?)? (on|to|into) (the |origin/)?(main|master)|ship${WORD}*|release${WORD}*|irreversib${WORD}*|cannot be undone|rollback|` +
    String.raw`secret${WORD}*|credential${WORD}*|password${WORD}*|token${WORD}*|api[ _-]?keys?|(ssh|private|access) keys?)` +
    B_END,
  "iu",
);

const RECOMMENDED_OPTION = /\(recommended\)/iu;
const RECOMMENDED_OPTIONS = new RegExp(RECOMMENDED_OPTION, "giu");

// Screen chrome to drop before looking for a trailing question.
// Claude Code's own session survey ("● How is Claude doing this session? (optional)" and its
// "1: Bad  2: Fine  3: Good  0: Dismiss") is chrome too: it is not the agent asking.
const CHROME =
  /^[\s─━═│┃╭╮╰╯┊⏵❯>·•\-_=]*$|^\s*(⏵⏵|✻|\? for shortcuts|esc to|ctrl\+|● how is claude doing|1: bad\b)/iu;
// A question line, or an explicit recommended-option marker (any case: GSD Path writes
// "(recommended)"). A numbered list alone is NOT a menu: agents end summaries with numbered
// lists all the time (M3 false-positive fix).
const QUESTION_TAIL = /\?[\s*_`"')\]]*(\([^)]*\))?\s*$|\(recommended\)/imu;
// A round of questions that wants one composed reply: GSD Path's interview ("Questions, round
// 1" ... "Reply in this form:" and a template). Its questions may end in ":" or run on past
// the "?", and one may have no recommendation, so it is a question but never a golden reply.
const REPLY_FORM =
  /^\s*(reply in this form|reply with|answer in this form)\b|^\s*questions, round \d+/imu;
// A gate that waits on the owner's own word: GSD Path ends one with "Next: Approve the milestone
// intent (...), or reply with corrections." and the command to send back ("approve"). A
// question for the user, and never a golden reply: an approval is the owner's.
const OWNER_TURN = /^\s*next:[^\n]*\b(approve|approval|reply with|ruling|confirm)/imu;
const REPLY_FORM_LINE = /^\s*(reply in this form|reply with|answer in this form)\b/iu;
/** A line of a reply template: one per question, `1: script`, `E2: a`. */
const TEMPLATE_LINE = /^\s*[\w.-]{1,12}:\s*\S/u;

/**
 * The agent's whole message holding a reply form, when the screen shows all of it (from its
 * `⏺` line down to the template) and every question in it has a recommended option: as many
 * "(recommended)" marks as template lines, and one under each question's own head. Null otherwise: a message cut off at the top, a
 * question with no recommendation (GSD Path's "What should this milestone deliver?"), or a
 * template that is not one line per question.
 */
export function recommendedRound(screenText: string): string | null {
  const lines = splitlines(splitScreen(screenText).output);
  let form = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (REPLY_FORM_LINE.test(lines[i] ?? "")) {
      form = i;
      break;
    }
  }
  if (form < 0) return null;
  let start = -1;
  for (let i = form - 1; i >= 0; i--) {
    if ((lines[i] ?? "").trimStart().startsWith("⏺")) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const template: string[] = [];
  for (const line of lines.slice(form + 1)) {
    if (!line.trim()) continue;
    if (CHROME.test(line)) break;
    if (!TEMPLATE_LINE.test(line)) return null;
    template.push(line);
  }
  if (template.length === 0) return null;
  const body = lines.slice(start, form);
  const message = body.join("\n");
  const marks = (text: string): number => text.match(RECOMMENDED_OPTIONS)?.length ?? 0;
  if (marks(message) !== template.length) return null;
  // A count alone passes two marks on one question and none on another: each question, found
  // by its template key (`3. Tests`, `- E2, empty name`), must hold a mark of its own.
  const heads: number[] = [];
  for (const line of template) {
    const key = /^\s*([\w.-]{1,12}):/u.exec(line)?.[1] ?? "";
    const head = new RegExp(`^\\s*(?:[-*•]\\s*)?${escapeRegExp(key)}\\s*[.,:)]`, "iu");
    const from = (heads.at(-1) ?? -1) + 1;
    const at = body.findIndex((ln, i) => i >= from && head.test(ln));
    if (at < 0) return null;
    heads.push(at);
  }
  for (let i = 0; i < heads.length; i++) {
    if (marks(body.slice(heads[i], heads[i + 1]).join("\n")) === 0) return null;
  }
  return message;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** What the policy needs to know about past actions for one repo. */
export interface History {
  /** Newest last. */
  recentAdvanceFingerprints: (string | null)[];
  advancesLastHourRepo: number;
  advancesLastHourGlobal: number;
}

export interface Limits {
  perRepoPerHour: number;
  globalPerHour: number;
  stallAfter: number;
}

export const DEFAULT_LIMITS: Limits = { perRepoPerHour: 6, globalPerHour: 20, stallAfter: 2 };

export function emptyHistory(): History {
  return { recentAdvanceFingerprints: [], advancesLastHourRepo: 0, advancesLastHourGlobal: 0 };
}

export interface Decision {
  action: Action;
  rule: string;
  reason: string;
  command: string | null;
}

function decision(action: Action, rule: string, reason: string, command: string | null = null) {
  return { action, rule, reason, command } satisfies Decision;
}

/**
 * A rule of Claude Code's input box. A session started with `--name` (the
 * `claude-tui` template's `swarm-worker`) has its name drawn into the rule
 * above the box, near the right end: `──────── swarm-worker ─`.
 */
const SEPARATOR = /^\s*[─━]{10,}(?:\s+\S(?:.*\S)?\s+[─━]+)?\s*$/u;
const PROMPT = /^\s*[❯>]\s?(.*)$/u;

export interface SplitScreen {
  /** The output above the input box. */
  output: string;
  /** The input box's text; null when no input box is recognized (unknown TUI). */
  input: string | null;
}

/**
 * Split an agent TUI screen into the output above the input box and the
 * input box's text.
 *
 * Claude Code draws: output / ─── / ❯ <input> / ─── / status footer. The
 * input is null when no input box is recognized: callers then treat the
 * whole screen as output.
 */
export function splitScreen(screenText: string): SplitScreen {
  const lines = splitlines(screenText);
  for (let i = lines.length - 1; i > 0; i--) {
    const m = PROMPT.exec(lines[i] ?? "");
    if (m && SEPARATOR.test(lines[i - 1] ?? "")) {
      // The input may wrap onto more lines before the closing separator.
      const extra: string[] = [];
      for (const next of lines.slice(i + 1)) {
        if (SEPARATOR.test(next)) break;
        extra.push(next.trim());
      }
      const input = [(m[1] ?? "").trim(), ...extra].join(" ").trim();
      return { output: lines.slice(0, i - 1).join("\n"), input };
    }
  }
  return { output: screenText, input: null };
}

/**
 * `⏺ Bash(ls)`, `⏺ Update Todos (3)`, `⏺ server - tool (MCP)(...)`: a name, then `(`. A name
 * of several words, or one set off from its `(`, counts only when the line ends with the `)`:
 * "⏺ Done (3 files changed)." and "⏺ Phase 2 (auth) is planned." are the agent talking.
 */
const TOOL_CALL = /^⏺\s+(?:[\w:.-]+\(|[\w:.-]+(?: [\w:.-]+){0,4} ?\(.*\)\s*$)/u;

/**
 * The user's own message as Claude Code shows it above the agent's answer. Not a menu's
 * cursor line (`❯ 1. Keep the index`), which is part of the question.
 */
const USER_LINE = /^❯ (?!\d+[.)] )\S/u;

/**
 * The output above the input box from the agent's last message on: Claude Code starts each
 * message with `⏺`, and a question the agent asked before the user's answer, still on screen
 * above it, is not the question now: nothing above the user's own line is read. A tool call's
 * `⏺` line does not start a message. The whole
 * output when no `⏺` message is on screen (another agent,
 * or a message taller than the screen).
 */
export function lastMessageLines(screenText: string): string[] {
  const lines = splitlines(splitScreen(screenText).output);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trimStart();
    // A tool call starts with `⏺` too (`⏺ Bash(ls)`): it is not the message. A question asked
    // before a last tool call stays in what is read.
    if (line.startsWith("⏺") && !TOOL_CALL.test(line)) return lines.slice(i);
    // What the user sent (`❯ text` in the transcript): whatever is above it was answered.
    if (USER_LINE.test(line)) return lines.slice(i + 1);
  }
  return lines;
}

/**
 * Heuristic: does the last assistant output end in a question or a menu?
 *
 * Only the agent's last message above the input box is considered (the footer and status
 * line are not output). Conservative: a false positive only routes to triage.
 */
export function endsWithQuestion(screenText: string, window = 12): boolean {
  const lines = lastMessageLines(screenText).map((ln) => ln.trimEnd());
  const meaningful = lines.filter((ln) => ln.trim() && !CHROME.test(ln));
  const tail = meaningful.slice(-window).join("\n");
  return QUESTION_TAIL.test(tail) || REPLY_FORM.test(tail) || OWNER_TURN.test(tail);
}

/** The last question-looking line of the output, for an inbox item a person can act on. */
export function questionExcerpt(screenText: string, limit = 200): string | null {
  const { output } = splitScreen(screenText);
  const lines = splitlines(output).map((ln) =>
    ln
      .trim()
      .replace(/^[│⏺❯☐ ]+/u, "")
      .trim(),
  );
  const tail = lines.filter((ln) => ln && !CHROME.test(ln)).slice(-20);
  // The question itself reads better than the option it recommends.
  for (const marker of ["?", "(Recommended)"]) {
    for (let i = tail.length - 1; i >= 0; i--) {
      const ln = tail[i] ?? "";
      if (ln.includes(marker)) return head(ln, limit);
    }
  }
  return null;
}

/** The never-auto word in `text`, if any. */
export function denyReason(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = DENY_PATTERN.exec(text);
  return m ? m[0] : null;
}

// D13b: discuss-phase's "Which areas do you want to discuss for Phase N (...)?" chooses topics to
// talk through, not actions. Ticking every area is the golden path even when an area names a
// never-auto subject ("Token trust rules"); the questions asked *inside* the discussion keep the
// deny check.
const DISCUSSION_MENU = new RegExp(
  String.raw`${B_START}(which|what)${B_END}[^?]*${B_START}(areas?|topics?)${B_END}[^?]*${B_START}discuss`,
  "iu",
);

/** A menu that picks which areas to discuss (owner ruling 2026-11-08: exempt from the deny check). */
export function isDiscussionMenu(question: string | null | undefined): boolean {
  return DISCUSSION_MENU.test(question || "");
}

/** The never-auto word in a menu's question; none for a discussion-area menu. */
export function menuDeny(question: string | null | undefined): string | null {
  return isDiscussionMenu(question) ? null : denyReason(question);
}

const MSG_OPTIONS = /\s*\((?:[^()]|\([^()]*\))*\)\s*$/u;

/** herdr's blocked-question message is `answer: <question> (<opt> · <opt> · …)`: the question. */
export function menuQuestion(msg: string | null | undefined): string {
  let text = (msg || "").trim();
  if (text.toLowerCase().startsWith("answer:")) text = text.slice("answer:".length).trim();
  return text.replace(MSG_OPTIONS, "").trim();
}

export function menuOptions(msg: string | null | undefined): string[] {
  const m = MSG_OPTIONS.exec((msg || "").trim());
  if (!m) return [];
  const inner = m[0].trim().slice(1, -1);
  return inner
    .split(" · ")
    .map((o) => o.trim())
    .filter((o) => o);
}

export interface DecideOptions {
  paused?: boolean;
  screenText?: string | null;
  history?: Partial<History> | null;
  limits?: Partial<Limits> | null;
  /** Only the live actuator may probe a non-empty input box. */
  actuatorProbes?: boolean;
  /** S4: why the checkout left the pinned branch (`branchMoved`), if it did. */
  branchMoved?: string | null;
  /** S2: why another session on the checkout counts as active, if one does. */
  sibling?: string | null;
  /** D13: the golden path is on for this terminal. */
  golden?: boolean;
}

/**
 * Decide what the shepherd would do for a terminal that just ended a turn.
 *
 * Opt-in (rule 1) is applied by the caller, so a dry run can show what
 * *would* happen for terminals that are not opted in yet.
 */
export function decide(view: TerminalView, step: NextStep, opts: DecideOptions = {}): Decision {
  const history: History = { ...emptyHistory(), ...(opts.history ?? {}) };
  const limits: Limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const { paused = false, screenText = null, actuatorProbes = false, golden = false } = opts;
  const branchMoved = opts.branchMoved ?? null;
  const sibling = opts.sibling ?? null;

  if (paused) return decision(HOLD, "pause", "shepherd is paused");

  if (view.state === "blocked") {
    if (view.kind === "permission" || view.kind === "auth") {
      return decision(INBOX, "blocked-permission", `blocked on ${view.kind}: ${view.msg || ""}`);
    }
    if (view.kind === "question" && golden) {
      // D13 golden path: answer the menu. Only the question is checked here; the answerer checks
      // each option it picks, so a dangerous option the agent merely lists doesn't block a safe
      // recommended one.
      const why = menuDeny(menuQuestion(view.msg));
      if (why) {
        return decision(
          INBOX,
          "blocked-deny-pattern",
          `question touches a never-auto area (${why}): ${pyStr(view.msg)}`,
        );
      }
      if (branchMoved) return decision(INBOX, "branch-moved", branchMoved);
      if (sibling) return decision(HOLD, "sibling-active", sibling);
      return decision(ANSWER, "golden-menu", `golden path: ${head(menuQuestion(view.msg), 160)}`);
    }
    if (view.kind === "question") {
      if (view.msg && DENY_PATTERN.test(view.msg)) {
        return decision(
          INBOX,
          "blocked-deny-pattern",
          `question touches a never-auto area: ${view.msg}`,
        );
      }
      return decision(TRIAGE, "blocked-question", view.msg || "blocked on a question");
    }
    return decision(INBOX, "blocked-other", `blocked: ${view.msg || "no message"}`);
  }

  if (view.state === "error") {
    return decision(INBOX, "error", `agent reported error: ${view.msg || ""}`);
  }

  if (view.state !== "done") {
    return decision(
      HOLD,
      "not-done",
      `state is ${pyStr(view.state)}; only unattended \`done\` turns are acted on`,
    );
  }

  // S4: the checkout is no longer on the branch it was opted in on. Whatever GSD state the
  // shepherd reads now belongs to someone else's branch; the owner re-opts in to accept the new
  // one.
  if (branchMoved) return decision(INBOX, "branch-moved", branchMoved);

  if (step.gate !== GATE_NONE) {
    return decision(INBOX, `gate-${step.gate}`, step.reason, renderCommand(step, view.app));
  }

  const fps = history.recentAdvanceFingerprints;
  if (
    fps.length >= limits.stallAfter &&
    fps.slice(-limits.stallAfter).every((f) => f === step.fingerprint)
  ) {
    return decision(INBOX, "stall", `last ${limits.stallAfter} advances left the state unchanged`);
  }

  if (history.advancesLastHourRepo >= limits.perRepoPerHour) {
    return decision(
      HOLD,
      "rate-repo",
      `${history.advancesLastHourRepo} advances this hour for this repo`,
    );
  }
  if (history.advancesLastHourGlobal >= limits.globalPerHour) {
    return decision(
      HOLD,
      "rate-global",
      `${history.advancesLastHourGlobal} advances this hour overall`,
    );
  }

  // A question comes first: it needs triage whatever the input box holds (the actuator deals
  // with the box if a reply is ever sent).
  // Golden mode acts on what it reads here: a screen that could not be read may end in a
  // question, and an advance would clear it away.
  if (golden && screenText === null) {
    return decision(TRIAGE, "no-screen", "the member's screen could not be read");
  }
  if (screenText !== null && endsWithQuestion(screenText)) {
    const message = lastMessageLines(screenText);
    const tail = message.slice(-15).join("\n");
    // The never-auto words and the owner's turn are looked for in the whole last message: a
    // question's subject can sit above fifteen lines of options.
    const whole = message.join("\n");
    if (golden && !OWNER_TURN.test(whole)) {
      const excerpt = questionExcerpt(screenText) || "";
      if (REPLY_FORM.test(tail)) {
        // A round of questions: answered only when every question has a recommended option and
        // the whole round is on screen (`recommendedRound`), and none touches a never-auto area.
        const round = recommendedRound(screenText);
        if (round !== null && !denyReason(round)) {
          if (sibling) return decision(HOLD, "sibling-active", sibling);
          return decision(
            REPLY,
            "golden-round",
            "golden path: every question of the round has a recommended option",
            GOLDEN_REPLY_EACH,
          );
        }
      } else if (RECOMMENDED_OPTION.test(tail) && !denyReason(whole)) {
        if (sibling) return decision(HOLD, "sibling-active", sibling);
        return decision(REPLY, "golden-prose", `golden path: ${head(excerpt, 160)}`, GOLDEN_REPLY);
      }
    }
    return decision(TRIAGE, "prose-question", "turn ended with a question or menu on screen");
  }

  // S2: another agent session on the same checkout is busy (or was, moments ago). Sending now
  // would put two agents on one working tree; wait until it has been quiet for the window.
  if (sibling) return decision(HOLD, "sibling-active", sibling);

  if (screenText !== null && !actuatorProbes) {
    const typed = splitScreen(screenText).input;
    if (typed) {
      // Owner draft or the agent's suggested next prompt: plain text cannot tell them apart, and
      // a send would append to it. Only the live actuator may probe (type one key) to find out;
      // everyone else holds.
      return decision(HOLD, "input-not-empty", `input box already holds: ${head(typed, 80)}`);
    }
  }

  const command = renderCommand(step, view.app);
  if (!command) return decision(INBOX, "no-command", "router gave no command");
  return decision(ADVANCE, "advance", step.reason, command);
}
