/**
 * Answer Claude Code's AskUserQuestion dialogs on the golden path (shepherd
 * DESIGN §7k, D13), ported from shepherd's `menu.py`.
 *
 * The golden path: choose the **recommended** option of every single-select
 * question, select **every** area a multi-select question offers ("be
 * liberal with the discussion"), then submit.
 *
 * GSD's discuss workflow asks its own flow questions with fixed labels and
 * no recommendation ("More questions" / "Next area", "Explore more gray
 * areas" / "I'm ready for context", "Accept all" … "Discuss deeper"): the
 * golden path takes the option that moves on (`flowOption`). "Accept all"
 * is more than a move: it records the answers the agent proposed, so those
 * are checked first (`proposalsRefusal`).
 *
 * The dialog is only ever read as screen text, and the answerer is
 * closed-loop: after every key it re-reads the screen and checks that the
 * key did what was expected (the cursor moved, a box was ticked, the
 * question changed). Anything unexpected stops it and leaves the dialog as it
 * is; it never presses Esc (that would cancel the agent's question) and never
 * types into "Type something".
 *
 * Screen shapes (captured 2026-11-07, Claude Code 2.1.319):
 *
 *     ←  ☐ Pick  ☐ Areas  ✔ Submit  →          tab bar (several questions in one dialog)
 *     Which fruit?
 *     ❯ 1. Apple
 *          A crisp, common fruit.               option descriptions are indented, unnumbered
 *       2. Banana (Recommended)
 *       3. Cherry
 *       4. Type something.                     free-text entry: never chosen
 *     ──────
 *       5. Chat about this                     never chosen
 *     Enter to select · Tab/Arrow keys to navigate · Esc to cancel
 *
 *     ☐ Checkpoint                              header of a single-question dialog
 *     │ How should I clear it?                  question text may carry a quote bar
 *
 *     ←  ☒ Pick  ☒ Areas  ✔ Submit  →          the Submit tab: no footer line
 *     Review your answers
 *      ● Which fruit?
 *        → Banana (Recommended)
 *     Ready to submit your answers?
 *     ❯ 1. Submit answers
 *       2. Cancel
 *
 * Pure apart from the injected `MenuIo` and sleep.
 */

import { head, pyRepr, pyStr, splitlines } from "./py.ts";

const FOOTER = /Esc to cancel/iu;
const TABS = /^\s*←\s+(.*?)\s*→\s*$/u;
const HEADER = /^\s*[☐☒✔✓■□]\s+\S/u;
const OPTION = /^\s*(❯)?\s*(\d+)\.\s+(.*?)\s*$/du;
const BOX = /^(\[(?<a>[ xX✔✓✗*•])\]|(?<b>[☐☒◯◉●○◻◼✔✓]))\s*/u;
const CHECKED_MARKS = new Set([..."xX✔✓✗*•☒◉●◼"]);
const SPECIAL = /^(type something\.?|chat about this|other|something else)$/iu;
const RECOMMENDED = /\(recommended\)/iu;
const SUBMIT = /^submit( answers)?$/iu;
const RULE = /^\s*[─━═]{8,}\s*$/u;
const PREVIEW_EDGE = /\s{2,}┌/u;

export interface Option {
  number: number;
  /** The label without the checkbox. */
  text: string;
  cursor: boolean;
  /** Null when the option has no checkbox (single select). */
  checked: boolean | null;
  description: string;
}

export interface Dialog {
  question: string;
  options: Option[];
  tabs: string[];
  footer: string;
  /** The screen's text above the dialog. */
  above: string;
}

/** "Type something.", "Chat about this" and the like: never chosen. */
export function isSpecial(o: Option): boolean {
  return SPECIAL.test(o.text.trim());
}

export function isRecommended(o: Option): boolean {
  return RECOMMENDED.test(o.text);
}

/**
 * GSD's discuss flow menus (`workflows/discuss-phase/modes/default.md`,
 * `references/autonomous-smart-discuss.md`): the option that moves on, and
 * one that must sit beside it. The model words the question itself, so only
 * the labels are matched, both of them, whole.
 */
const FLOW_MENUS: { go: RegExp; beside: RegExp; accepts?: true }[] = [
  { go: /^next area$/iu, beside: /^more questions$/iu },
  { go: /^i['’]?m ready for context$/iu, beside: /^explore more gray areas$/iu },
  // Live (Claude Code 2.1.323): four options at most, so "Discuss deeper" gives way to "Change QN".
  { go: /^accept all$/iu, beside: /^(?:discuss deeper|change q\d+)$/iu, accepts: true },
];

/** The head row of smart discuss's table of proposed answers: `# | Question | ✅ Recommended | …`. */
const PROPOSALS_HEAD = /\bquestion\b.*\brecommended\b/iu;
/** A line of a table, as markdown or drawn with box characters. */
const TABLE_ROW = /^\s*[|│├└].*[|│┤┘]\s*$/u;

/** An option's label without "(Recommended)" and closing punctuation. */
function label(o: Option): string {
  return o.text
    .replace(RECOMMENDED, "")
    .replace(/[.!]+\s*$/u, "")
    .trim();
}

/**
 * On one of GSD's discuss flow menus, the option that moves on ("Next area",
 * "I'm ready for context", "Accept all"); null on any other dialog. It is
 * chosen with no recommendation and without the deny check on the question
 * or the option: the first two decide nothing about the work, and every
 * question of the area they leave was checked when it was asked. "Accept
 * all" does decide: see `proposalsRefusal`.
 */
export function flowOption(d: Dialog): Option | null {
  return flowMenu(d)?.option ?? null;
}

function flowMenu(d: Dialog): { option: Option; accepts: boolean } | null {
  if (isMulti(d)) return null;
  const real = realOptions(d);
  for (const f of FLOW_MENUS) {
    const go = real.filter((o) => f.go.test(label(o)));
    const option = go[0];
    if (go.length === 1 && option && real.some((o) => f.beside.test(label(o)))) {
      return { option, accepts: f.accepts === true };
    }
  }
  return null;
}

/**
 * Why "Accept all" must not be chosen on this screen, or null (also for
 * any other dialog). The option records every answer the agent proposed for
 * the area, and no menu asked them one by one, so no check has seen them.
 * Where they stand differs: `references/autonomous-smart-discuss.md` has a
 * table above the dialog; live, the agent put them into the question and
 * the option's description and drew no table. So `deny` must pass the
 * question, the option with its description, and a table when one is on
 * the screen, which must then be there from its head row down. Otherwise
 * the owner decides.
 */
export function proposalsRefusal(d: Dialog, deny: (text: string) => string | null): string | null {
  const menu = flowMenu(d);
  if (!menu?.accepts) return null;
  const said = deny(`${d.question} ${menu.option.text} ${menu.option.description}`);
  if (said) return `Accept all: a proposed answer touches a never-auto area (${said})`;
  const lines = d.above.split("\n");
  let head = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROPOSALS_HEAD.test(lines[i] ?? "")) {
      head = i;
      break;
    }
  }
  if (head < 0) {
    // Rows with no head row: the table's top has scrolled off, and what it said is unknown.
    const last = lines.filter((line) => line.trim() !== "" && !/^\s*[─━]+\s*$/u.test(line)).pop();
    return last !== undefined && TABLE_ROW.test(last)
      ? "Accept all: the table of proposed answers is not on the screen in full; the owner decides"
      : null;
  }
  const why = deny(lines.slice(head + 1).join("\n"));
  return why ? `Accept all: a proposed answer touches a never-auto area (${why})` : null;
}

/** The options that can be chosen. */
export function realOptions(d: Dialog): Option[] {
  return d.options.filter((o) => !isSpecial(o));
}

export function isMulti(d: Dialog): boolean {
  return realOptions(d).some((o) => o.checked !== null);
}

/** The final Submit tab: confirm the collected answers. */
export function isReview(d: Dialog): boolean {
  return d.options.some((o) => SUBMIT.test(o.text.trim()));
}

export function cursorOf(d: Dialog): Option | null {
  return d.options.find((o) => o.cursor) ?? null;
}

/** What has to change for a key to have done something. */
export function signature(d: Dialog): string {
  return JSON.stringify([d.question, d.options.map((o) => [o.text, o.cursor, o.checked])]);
}

function onlySpecials(lines: string[]): boolean {
  const texts = lines.map((x) => x.trim()).filter((x) => x);
  return texts.length > 0 && texts.every((t) => SPECIAL.test(t));
}

/** `text[:n]` in code points, as Python slices. */
function cut(text: string, n: number): string {
  return Array.from(text).slice(0, n).join("");
}

/**
 * The preview layout draws a box to the right of the options
 * (`❯ 1. Bool? = nil (Recommended)    ┌────┐`). Cut every line from the first
 * option down to the footer at the box's left edge, so the box's contents
 * don't leak into option labels or descriptions.
 */
function stripPreview(lines: string[], foot: number): string[] {
  let first: number | null = null;
  let col = 0;
  for (let i = foot - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    const m = OPTION.exec(line);
    if (m) {
      const from = m.indices?.[3]?.[0] ?? 0;
      const e = PREVIEW_EDGE.exec(line.slice(from));
      if (e && m[2] === "1") {
        const end = from + e.index + e[0].length;
        first = i;
        col = Array.from(line.slice(0, end)).length - 1;
        break;
      }
    } else if (TABS.test(line)) {
      break;
    }
  }
  if (first === null) return lines;
  return [
    ...lines.slice(0, first),
    ...lines.slice(first, foot).map((x) => cut(x, col).trimEnd()),
    ...lines.slice(foot),
  ];
}

/** The AskUserQuestion dialog at the bottom of the screen, or null when there isn't one. */
export function parse(screen: string): Dialog | null {
  let lines = splitlines(screen);
  while (lines.length && !(lines[lines.length - 1] ?? "").trim()) lines.pop();
  let foot: number | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FOOTER.test(lines[i] ?? "")) {
      foot = i;
      break;
    }
  }
  if (foot === null) {
    // The Submit tab ("Review your answers … ❯ 1. Submit answers  2. Cancel") has no footer:
    // accept a dialog that hangs off a tab bar ending in Submit and runs to the bottom of the
    // screen.
    let bar: number | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (TABS.test(lines[i] ?? "")) {
        bar = i;
        break;
      }
    }
    if (bar === null || !(lines[bar] ?? "").includes("Submit")) return null;
    foot = lines.length;
  }
  lines = stripPreview(lines, foot);
  let start: number | null = null;
  let tabs: string[] = [];
  for (let i = foot - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    const m = TABS.exec(line);
    if (m) {
      start = i;
      tabs = (m[1] ?? "")
        .split(/\s{2,}/u)
        .map((t) => t.trim())
        .filter((t) => t);
      break;
    }
    if (HEADER.test(line) && !OPTION.test(line)) {
      start = i;
      break;
    }
    // A rule with no options under it ends the search, unless all that's under it is the
    // dialog's own trailer (the preview layout's unnumbered "Chat about this" line).
    const below = lines.slice(i + 1, foot);
    if (RULE.test(line) && i > 0 && !below.some((x) => OPTION.test(x)) && !onlySpecials(below)) {
      break;
    }
  }
  if (start === null) return null;
  let questionLines: string[] = [];
  const options: Option[] = [];
  for (const raw of lines.slice(start + 1, foot)) {
    if (RULE.test(raw)) continue;
    const m = OPTION.exec(raw);
    if (m) {
      let text = m[3] ?? "";
      let checked: boolean | null = null;
      const b = BOX.exec(text);
      if (b) {
        const mark = b.groups?.a !== undefined ? b.groups.a : (b.groups?.b ?? "");
        checked = CHECKED_MARKS.has(mark);
        text = text.slice(b[0].length);
      }
      options.push({
        number: Number(m[2]),
        text: text.trim(),
        cursor: Boolean(m[1]),
        checked,
        description: "",
      });
      continue;
    }
    const stripped = raw.trim().replace(/^│+/u, "").trim();
    if (!stripped || (options.length && SPECIAL.test(stripped))) continue;
    const last = options[options.length - 1];
    if (last) last.description = `${last.description} ${stripped}`.trim();
    else questionLines.push(stripped);
  }
  if (!options.length) return null;
  const startLine = lines[start] ?? "";
  if (HEADER.test(startLine) && !tabs.length) {
    questionLines = questionLines.length ? questionLines : [startLine.trim()];
  }
  return {
    question: questionLines.join(" ").trim(),
    options,
    tabs,
    footer: foot < lines.length ? (lines[foot] ?? "").trim() : "",
    above: lines.slice(0, start).join("\n"),
  };
}

// ------------------------------------------------------------------------------------------- answer

export interface Answer {
  question: string;
  chosen: string[];
}

export interface Result {
  ok: boolean;
  detail: string;
  /** Every key pressed and every check that failed, in order. */
  steps: string[];
  answers: Answer[];
}

/** Screen and keyboard access (hc in production; fakes in tests). */
export interface MenuIo {
  /** The terminal's screen now. */
  screen(): Promise<string>;
  /** Press one hc key name; resolves with the screen after it. */
  press(key: string): Promise<string>;
  /** The agent's status state: blocked | working | done | ... */
  state(): Promise<string | null>;
}

export type Sleep = (ms: number) => Promise<void>;

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

interface Loop {
  io: MenuIo;
  sleep: Sleep;
}

const WAIT_TRIES = 8;
const WAIT_PAUSE_MS = 250;
const SUBMIT_PAUSE_MS = 500;

/**
 * Re-read until the dialog differs from `before` (or is gone), and return the
 * new dialog. The screen `press` gave is the first look; the rest are a pause
 * and a read each.
 */
async function waitChange(lp: Loop, before: string, first: string): Promise<Dialog | null> {
  let d: Dialog | null = null;
  for (let i = 0; i < WAIT_TRIES; i++) {
    if (i > 0) await lp.sleep(WAIT_PAUSE_MS);
    d = parse(i === 0 ? first : await lp.io.screen());
    if (d === null || signature(d) !== before) return d;
  }
  return d;
}

/** Arrow keys until the cursor is on `target`, verifying every step. */
async function moveTo(
  lp: Loop,
  start: Dialog,
  target: Option,
  trace: string[],
): Promise<Dialog | null> {
  let d = start;
  const limit = start.options.length + 2;
  for (let n = 0; n < limit; n++) {
    const cur = cursorOf(d);
    if (cur === null) {
      trace.push("no-cursor");
      return null;
    }
    if (cur.number === target.number) return d;
    const key = cur.number < target.number ? "down" : "up";
    const after = await lp.io.press(key);
    trace.push(key);
    const nd = await waitChange(lp, signature(d), after);
    const moved = nd === null ? null : cursorOf(nd);
    if (
      nd === null ||
      nd.question !== d.question ||
      moved === null ||
      moved.number === cur.number
    ) {
      trace.push("cursor-did-not-move");
      return null;
    }
    d = nd;
  }
  return null;
}

/** Tick a multi-select option. Space first (a toggle can't submit); Enter if Space did nothing. */
async function toggle(lp: Loop, start: Dialog, target: Option, trace: string[]): Promise<boolean> {
  let d = start;
  for (const key of ["space", "enter"]) {
    const after = await lp.io.press(key);
    trace.push(`${key}:${target.number}`);
    const nd = await waitChange(lp, signature(d), after);
    if (nd === null || nd.question !== d.question) {
      trace.push(`${key}-left-question`);
      return false;
    }
    const now = nd.options.find((o) => o.number === target.number);
    if (now?.checked) return true;
    d = nd;
  }
  return false;
}

/** Leave a finished multi-select question for the next tab (or Submit). */
async function nextTab(lp: Loop, d: Dialog, trace: string[]): Promise<boolean> {
  for (const key of ["right", "tab"]) {
    const after = await lp.io.press(key);
    trace.push(key);
    const nd = await waitChange(lp, signature(d), after);
    if (nd === null || nd.question !== d.question || isReview(nd)) return true;
  }
  // Some layouts put a Next/Submit entry after the options: Enter on it.
  return false;
}

export interface AnswerOptions {
  maxSteps?: number;
  /**
   * A multi-select question whose options are topics to discuss, not actions
   * (D13b): every area is ticked without the deny check.
   */
  exempt?: (question: string) => boolean;
  sleep?: Sleep;
  /**
   * Asked before every key: true stops the answerer there (the shepherd was
   * stopped, paused or is closing), with the dialog as it is.
   */
  shouldStop?: () => boolean;
}

/** `shouldStop` said so before a key. */
class Halted extends Error {}

/**
 * Walk the dialog on the golden path. `deny(text)` returns a reason when
 * text must not be auto-answered (never-auto areas); it is applied to each
 * question and to each option chosen.
 */
export async function answer(
  io: MenuIo,
  deny: (text: string) => string | null,
  opts: AnswerOptions = {},
): Promise<Result> {
  const maxSteps = opts.maxSteps ?? 60;
  const exempt = opts.exempt ?? (() => false);
  const stop = opts.shouldStop;
  if (stop) {
    const inner = io;
    io = {
      ...inner,
      press: async (key) => {
        if (stop()) throw new Halted(`stopped before pressing ${key}`);
        return inner.press(key);
      },
    };
  }
  const lp: Loop = { io, sleep: opts.sleep ?? realSleep };
  const trace: string[] = [];
  const answers: Answer[] = [];
  const result = (ok: boolean, detail: string): Result => ({
    ok,
    detail,
    steps: trace,
    answers,
  });
  let current: Answer | null = null;
  let submitted = false;
  let exemptNow = false;
  try {
    for (let step = 0; step < maxSteps; step++) {
      const d = parse(await io.screen());
      if (d === null) {
        const state = await io.state();
        if (submitted || state !== "blocked") {
          return result(true, `dialog closed (agent ${pyStr(state)})`);
        }
        return result(false, "no recognizable dialog on screen");
      }

      if (isReview(d)) {
        const target = d.options.find((o) => SUBMIT.test(o.text.trim()));
        const nd = target ? await moveTo(lp, d, target, trace) : null;
        if (nd === null) return result(false, "could not reach Submit");
        await io.press("enter");
        trace.push("enter:submit");
        submitted = true;
        await lp.sleep(SUBMIT_PAUSE_MS);
        continue;
      }

      if (current === null || current.question !== d.question) {
        exemptNow = (isMulti(d) && exempt(d.question)) || flowOption(d) !== null;
        const why = exemptNow ? null : deny(d.question);
        if (why) {
          return result(
            false,
            `question touches a never-auto area (${why}): ${head(d.question, 120)}`,
          );
        }
        const proposals = proposalsRefusal(d, deny);
        if (proposals) return result(false, proposals);
        current = { question: d.question, chosen: [] };
        answers.push(current);
      }

      if (isMulti(d)) {
        const pending = realOptions(d).filter((o) => !o.checked);
        const target = pending[0];
        if (target) {
          const why = exemptNow ? null : deny(`${target.text} ${target.description}`);
          if (why) {
            return result(false, `option touches a never-auto area (${why}): ${target.text}`);
          }
          const nd = await moveTo(lp, d, target, trace);
          if (nd === null) return result(false, `could not reach option ${pyRepr(target.text)}`);
          if (!(await toggle(lp, nd, target, trace))) {
            return result(false, `could not tick ${pyRepr(target.text)}`);
          }
          current.chosen.push(target.text);
          continue;
        }
        // Everything ticked: move on to the next question / the Submit tab.
        if (!(await nextTab(lp, d, trace))) {
          return result(false, "all areas ticked but could not move to the next step");
        }
        continue;
      }

      const flow = flowOption(d);
      const recommended = realOptions(d).filter(isRecommended);
      const target = flow ?? recommended[0];
      if (!target || (!flow && recommended.length !== 1)) {
        return result(
          false,
          recommended.length === 0
            ? "no single recommended option; the owner decides"
            : "more than one option is marked recommended",
        );
      }
      const why = flow ? null : deny(`${target.text} ${target.description}`);
      if (why) {
        return result(
          false,
          `recommended option touches a never-auto area (${why}): ${target.text}`,
        );
      }
      const nd = await moveTo(lp, d, target, trace);
      if (nd === null) return result(false, `could not reach ${pyRepr(target.text)}`);
      const pressed = await io.press("enter");
      trace.push(`enter:${target.number}`);
      current.chosen.push(target.text);
      const after = await waitChange(lp, signature(nd), pressed);
      if (after !== null && after.question === nd.question && signature(after) === signature(nd)) {
        return result(false, `Enter on ${pyRepr(target.text)} changed nothing`);
      }
      // A single-question dialog submits on Enter.
      if (after === null && !d.tabs.length) submitted = true;
    }
  } catch (err) {
    if (err instanceof Halted) return result(false, err.message);
    throw err;
  }
  return result(false, `gave up after ${maxSteps} steps`);
}

/** Human-readable intent for one dialog screen (dry runs, the app). */
export function plan(d: Dialog): string {
  if (isReview(d)) return "submit the collected answers";
  if (isMulti(d)) {
    const names = realOptions(d)
      .map((o) => o.text)
      .join(", ");
    return `tick every area (${names}) and continue`;
  }
  const flow = flowOption(d);
  if (flow) return `choose ${flow.number}. ${flow.text} (GSD's discuss flow: move on)`;
  const rec = realOptions(d).filter(isRecommended);
  const only = rec[0];
  if (rec.length === 1 && only) return `choose ${only.number}. ${only.text}`;
  return "no single recommended option: leave it to the owner";
}

/**
 * Why `answer` would stop on this screen before pressing a key, or null: the
 * checks it makes on the question and on the options it would choose here.
 * Not in shepherd's `menu.py`; it lets a dry run say what a real run refuses.
 */
export function refusal(
  d: Dialog,
  deny: (text: string) => string | null,
  exempt: (question: string) => boolean = () => false,
): string | null {
  if (isReview(d)) return null;
  if (flowOption(d)) return proposalsRefusal(d, deny);
  const exemptNow = isMulti(d) && exempt(d.question);
  const why = exemptNow ? null : deny(d.question);
  if (why) return `question touches a never-auto area (${why}): ${head(d.question, 120)}`;
  if (isMulti(d)) {
    if (exemptNow) return null;
    for (const o of realOptions(d).filter((x) => !x.checked)) {
      const bad = deny(`${o.text} ${o.description}`);
      if (bad) return `option touches a never-auto area (${bad}): ${o.text}`;
    }
    return null;
  }
  const recommended = realOptions(d).filter(isRecommended);
  const target = recommended[0];
  if (recommended.length !== 1 || !target) {
    return recommended.length === 0
      ? "no single recommended option; the owner decides"
      : "more than one option is marked recommended";
  }
  const bad = deny(`${target.text} ${target.description}`);
  return bad ? `recommended option touches a never-auto area (${bad}): ${target.text}` : null;
}
