// Port of shepherd tests/test_policy.py, plus the policy-only cases of test_menu.py
// (GoldenPolicy, DiscussionAreas).

import { describe, expect, it } from "vitest";

import {
  ADVANCE,
  ANSWER,
  decide,
  denyReason,
  endsWithQuestion,
  GOLDEN_REPLY_EACH,
  recommendedRound,
  GOLDEN_REPLY,
  HOLD,
  INBOX,
  isDiscussionMenu,
  menuDeny,
  menuOptions,
  menuQuestion,
  REPLY,
  splitScreen,
  TRIAGE,
} from "../src/gsd/policy.ts";
import {
  GATE_APPROVAL,
  GATE_HUMAN,
  GATE_NONE,
  makeStep,
  type Gate,
  type NextStep,
} from "../src/gsd/types.ts";
import { view } from "./gsd-helpers.ts";

function step(
  over: { gate?: Gate; command?: string | null; skill?: string | null; fp?: string } = {},
): NextStep {
  return makeStep({
    workflow: "core",
    root: "/tmp/demo",
    situation: "executing",
    gate: over.gate ?? GATE_NONE,
    reason: "r",
    command: over.command === undefined ? "/gsd-progress --next" : over.command,
    skill: over.skill ?? null,
    fingerprint: over.fp ?? "f1",
  });
}

const CLEAN_SCREEN =
  "⏺ Plan 03 complete. All tests pass.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on\n";
const QUESTION_SCREEN =
  "⏺ Plan 03 complete.\n\nWant me to continue with plan 04?\n\n────────\n❯ \n────────\n";
const MENU_SCREEN = "Which approach?\n❯ 1. Keep the index (Recommended)\n  2. Drop it\n";

describe("decide", () => {
  it("advances on a clean done", () => {
    const d = decide(view(), step(), { screenText: CLEAN_SCREEN });
    expect([d.action, d.command]).toEqual([ADVANCE, "/gsd-progress --next"]);
  });

  it("pause holds", () => {
    expect(decide(view(), step(), { paused: true }).action).toBe(HOLD);
  });

  it("only done is acted on", () => {
    for (const state of ["idle", "working", null]) {
      expect(decide(view({ state }), step()).action, String(state)).toBe(HOLD);
    }
  });

  it("blocked permission and auth go to the inbox", () => {
    for (const kind of ["permission", "auth"]) {
      const d = decide(view({ state: "blocked", kind, msg: "allow?" }), step());
      expect(d.action, kind).toBe(INBOX);
    }
  });

  it("a prod question is never triaged", () => {
    const msg =
      "Migration 443 runs on prod users at the next deploy. Approve it as designed? " +
      "(Approve 443 as designed (Recommended) · Hold)";
    const d = decide(view({ state: "blocked", kind: "question", msg }), step());
    expect([d.action, d.rule]).toEqual([INBOX, "blocked-deny-pattern"]);
  });

  it("a routine question goes to triage", () => {
    const d = decide(
      view({ state: "blocked", kind: "question", msg: "Continue to plan 04?" }),
      step(),
    );
    expect(d.action).toBe(TRIAGE);
  });

  it("an error goes to the inbox", () => {
    expect(decide(view({ state: "error", msg: "boom" }), step()).action).toBe(INBOX);
  });

  it("gates go to the inbox with the command", () => {
    for (const gate of [GATE_HUMAN, GATE_APPROVAL] as const) {
      const d = decide(view(), step({ gate }));
      expect([d.action, d.rule]).toEqual([INBOX, `gate-${gate}`]);
      expect(d.command).toBe("/gsd-progress --next");
    }
  });

  it("detects a stall", () => {
    let h = { recentAdvanceFingerprints: ["f1", "f1"] };
    expect(decide(view(), step({ fp: "f1" }), { history: h }).rule).toBe("stall");
    h = { recentAdvanceFingerprints: ["f0", "f1"] };
    expect(
      decide(view(), step({ fp: "f1" }), { history: h, screenText: CLEAN_SCREEN }).action,
    ).toBe(ADVANCE);
  });

  it("rate limits", () => {
    expect(decide(view(), step(), { history: { advancesLastHourRepo: 6 } }).rule).toBe("rate-repo");
    expect(decide(view(), step(), { history: { advancesLastHourGlobal: 20 } }).rule).toBe(
      "rate-global",
    );
  });

  it("a prose question is triaged", () => {
    for (const screen of [QUESTION_SCREEN, MENU_SCREEN]) {
      expect(decide(view(), step(), { screenText: screen }).rule).toBe("prose-question");
    }
  });

  it("renders the Path skill per agent", () => {
    const s = step({ command: null, skill: "gsd-path" });
    expect(decide(view(), s, { screenText: CLEAN_SCREEN }).command).toBe("/gsd-path");
    expect(decide(view({ app: "codex" }), s, { screenText: CLEAN_SCREEN }).command).toBe(
      "$gsd-path",
    );
  });
});

// Modelled on real Claude Code screens captured 2026-11-04 (noren t1z, Didja t28), content
// replaced.
const SEP = "─".repeat(60);
const FOOTER =
  "  ⬆ /gsd-update │ Opus 5.5 │ v1.1 Web Client [██████░░░░] 69% · executing │ demo ░░ 8%\n" +
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent\n" +
  "                                     ✔ Update installed · /restart to apply\n";
const DRAFT_SCREEN = `  5. Pending todos are listed above.\n✻ Cogitated for 46s · done 6:13 PM\n${SEP}\n❯ /gsd-discuss-phase 16.2\n${SEP}\n${FOOTER}`;
const EMPTY_BOX_SCREEN = `  All five plans have summaries.\n✻ Baked for 38s\n${SEP}\n❯ \n${SEP}\n${FOOTER}`;
const QUESTION_BOX_SCREEN = `  Plan 03 is done.\n  Should I start plan 04?\n${SEP}\n❯ \n${SEP}\n${FOOTER}`;

describe("input box", () => {
  it("split finds the draft", () => {
    const { output, input } = splitScreen(DRAFT_SCREEN);
    expect(input).toBe("/gsd-discuss-phase 16.2");
    expect(output).not.toContain("bypass permissions");
  });

  it("a draft blocks the advance", () => {
    const d = decide(view(), step(), { screenText: DRAFT_SCREEN });
    expect([d.action, d.rule]).toEqual([HOLD, "input-not-empty"]);
  });

  it("an empty box advances", () => {
    expect(splitScreen(EMPTY_BOX_SCREEN).input).toBe("");
    expect(decide(view(), step(), { screenText: EMPTY_BOX_SCREEN }).action).toBe(ADVANCE);
  });

  it("the footer does not hide a question", () => {
    expect(decide(view(), step(), { screenText: QUESTION_BOX_SCREEN }).rule).toBe("prose-question");
  });

  it("finds the box under a rule that carries the session's name (claude --name)", () => {
    // Live, Claude Code 2.1.323, `claude --name goldlive`: the name sits in the top rule.
    const named = `${SEP} goldlive ─`;
    expect(splitScreen(`done.\n${named}\n❯ /gsd-progress --next\n${SEP}\n${FOOTER}`)).toEqual({
      output: "done.",
      input: "/gsd-progress --next",
    });
    expect(splitScreen(`done.\n${named}\n❯ \n${SEP}\n${FOOTER}`).input).toBe("");
    // Prose after a rule, or a rule that does not end as one, is no box.
    expect(splitScreen(`${SEP} and then some text\n❯ hi\n${SEP}\n`).input).toBeNull();
  });

  it("an unknown TUI has no input", () => {
    expect(splitScreen("plain output\nno box here\n").input).toBeNull();
  });
});

describe("heuristic", () => {
  it("a numbered summary is not a menu", () => {
    const screen =
      "Where things stand:\n  1. Phase 16 done.\n  2. Todos filed.\n  3. Password rotation pending.\n✻ Cogitated for 46s · done 6:13 PM\n";
    expect(endsWithQuestion(screen)).toBe(false);
  });

  it("a numbered menu after a question", () => {
    const screen =
      "How do you want to proceed?\n  1. Check first.\n  2. Run it now.\n  3. Go back.\n✻ Cogitated for 2m 10s · done\n";
    expect(endsWithQuestion(screen)).toBe(true);
  });

  it("GSD Path's interview round is a question, and golden mode does not reply to it", () => {
    // Live, Claude Code 2.1.323, /gsd-path's define phase. Before: read as no question, so both
    // --gsd and --golden suggested advancing /gsd-path (golden: /clear first) over the round.
    const screen = [
      "  Questions, round 1",
      "",
      '  1. What should this milestone deliver? For example: "a working greet CLI matching the README."',
      "  2. README vs. code ruling (one ruling covers both flagged claims):",
      "     - fix-code (recommended): build the CLI so the README becomes true.",
      "     - fix-doc: change the README to say the CLI is planned, not built.",
      "     - accept-drift: leave the mismatch as it is.",
      "  3. Language:",
      "     - Python 3 (recommended): one file, no dependencies, runs anywhere.",
      "     - Go",
      "     - Node",
      "     - Shell",
      "     - Something else (name it)",
      "",
      "  Reply in this form:",
      "",
      "  1: <goal>",
      "  2: fix-code",
      "  3: python",
      "",
      "✻ Worked for 2m 15s · done 1:30 AM",
      "",
      `${SEP} pathlive ─`,
      "❯ ",
      SEP,
      FOOTER,
    ].join("\n");
    expect(endsWithQuestion(screen)).toBe(true);
    expect(decide(view(), step(), { screenText: screen }).rule).toBe("prose-question");
    expect(decide(view(), step(), { screenText: screen, golden: true }).rule).toBe(
      "prose-question",
    );
    // A lower-case "(recommended)" on a single question is still the golden reply.
    const single = `Plan 03 is done.\nShall I run plan 04 next?\n  1. Run it (recommended)\n  2. Stop\n${SEP}\n❯ \n${SEP}\n${FOOTER}`;
    expect(decide(view(), step(), { screenText: single, golden: true }).rule).toBe("golden-prose");
  });

  it("golden mode answers a round only when every question has a recommendation, all on screen", () => {
    // GSD Path's define rounds 2 and 3, live: one "(recommended)" per template line.
    const box = `${SEP} pathlive ─\n❯ \n${SEP}\n${FOOTER}`;
    const round2 = `⏺ Recorded: goal is a working greet CLI matching the README, ruling fix-code, language Python.

  Questions, round 2

  1. How is it run?
     - python3 greet.py <name> (recommended): one script at the repo root, nothing to install.
     - An installed greet <name> command: needs packaging (pyproject.toml with an entry point).
  2. Exact output:
     - Hello, <name>! (recommended): the conventional greeting.
     - hello <name>: literal wording from the README.
     - Something else (write it out).
  3. Tests and CI:
     - Tests with Python's built-in unittest, no CI (recommended): proves it works with no dependencies, and "throwaway" doesn't justify CI.
     - pytest, no CI
     - unittest plus GitHub Actions CI
     - No tests
  4. Checking an assumption: I'm treating "throwaway" as meaning no packaging, no release and no Python version matrix. If that's wrong and this might grow, tell me now, because it changes what's in
     scope.
     - Confirmed throwaway: keep those three out of scope (recommended).
     - It may grow (say how).

  Reply in this form:

  1: script
  2: Hello, <name>!
  3: unittest, no CI
  4: confirmed throwaway
\n\n✻ Baked for 10s · done 1:33 AM\n\n${box}`;
    const round3 = `⏺ Recorded: run as a script, output Hello, <name>!, unittest with no CI, throwaway confirmed.

  Draft success criteria

  - SC1: python3 greet.py Alice prints exactly Hello, Alice! and a newline to stdout, and exits with code\u00a00.
  - SC2: python3 -m unittest passes from the repo root, using only the standard library.
  - SC3: README.md:3 is now true: the repo contains a greet CLI that prints hello for a name.

  Edge cases (round 3)

  Each item proposes how the script behaves at an edge; the recommended ruling comes first. Rule on each one.
  - E1, no name given: for python3 greet.py:
    - a (recommended): print usage: greet.py <name> to stderr and exit\u00a02. This follows the usual convention for usage errors.
    - b: print Hello, world! and exit\u00a00.
  - E2, empty or whitespace-only name: for python3 greet.py "" or "  ":
    - a (recommended): treat it like no name (E1's behavior).
    - b: print it verbatim, giving Hello, !.
  - E3, several arguments: for python3 greet.py Ada Lovelace:
    - a (recommended): join them with single spaces, giving Hello, Ada Lovelace!.
    - b: usage error and exit\u00a02.
    - c: greet only the first argument.
  - E4, non-ASCII names: for python3 greet.py José or "李雷":
    - a (recommended): print the name exactly as given in UTF-8, with no case change, trimming or normalization.
    - b: something else (say what).
  - SC2 and SC3 take no input, so I'll mark their edges as not applicable.

  Reply in this form:

  E1: a
  E2: a
  E3: a
  E4: a
\n\n✻ Brewed for 17s · done 1:38 AM\n\n${box}`;
    expect(recommendedRound(round2)).not.toBeNull();
    expect(recommendedRound(round3)).not.toBeNull();
    const d = decide(view(), step(), { screenText: round3, golden: true });
    expect([d.action, d.rule, d.command]).toEqual([REPLY, "golden-round", GOLDEN_REPLY_EACH]);
    // Without golden mode it is a question for the user.
    expect(decide(view(), step(), { screenText: round3 }).rule).toBe("prose-question");
    // Round 2 names a never-auto word ("no release"): the deny check reads no negation.
    expect(decide(view(), step(), { screenText: round2, golden: true }).rule).toBe(
      "prose-question",
    );
    // A question with no recommendation (as round 1's goal): 3 marks, 4 template lines.
    const missing = round3.replace(
      "a (recommended): treat it like no name",
      "a: treat it like no name",
    );
    expect(recommendedRound(missing)).toBeNull();
    expect(decide(view(), step(), { screenText: missing, golden: true }).rule).toBe(
      "prose-question",
    );
    // The count is right but one question has two marks and another none.
    const lopsided = missing.replace(
      "b: print Hello, world!",
      "b (recommended): print Hello, world!",
    );
    expect(lopsided.match(/\(recommended\)/gu)).toHaveLength(4);
    expect(recommendedRound(lopsided)).toBeNull();
    // A template key with no question of that name in the message.
    expect(recommendedRound(round3.replace("  E4: a\n", "  E9: a\n"))).toBeNull();
    // The message's start scrolled off: not answered, whatever it counts.
    expect(recommendedRound(round3.replace(/^⏺.*\n/mu, ""))).toBeNull();
    // A never-auto area anywhere in the round stops it.
    const deploy = round3.replace("non-ASCII names", "names to deploy to prod");
    expect(decide(view(), step(), { screenText: deploy, golden: true }).rule).toBe(
      "prose-question",
    );
  });

  it("GSD Path's approval gate waits on the owner, also in golden mode", () => {
    // Live: define's end. Before: read as no question, and golden mode advanced /clear and
    // /gsd-path over it twice until the stall guard held the member.
    const box = `${SEP} pathlive ─\n❯ \n${SEP}\n${FOOTER}`;
    const screen = `⏺ I'm at the define phase: the INTENT draft passes the handoff check, so it's ready for your approval.

  Phase: define/active on gsd-path/M001, an existing repo. The codebase and docs have been inspected, and your earlier interview answers are already in the draft.

  Outcome: This milestone builds the greet CLI that README.md describes, since no code for it exists yet:
  - A dependency-free Python 3 script, greet.py. python3 greet.py Alice prints Hello, Alice! and exits\u00a00.
  - Missing, empty or whitespace-only names print usage: greet.py <name> to stderr and exit\u00a02.
  - Multiple arguments are joined with single spaces.
  - Names are printed exactly as typed, with no case or accent changes.
  - A standard-library unittest suite runs with python3 -m unittest.

  Proposed lane: quick. It's one deliverable in one wave, with no open questions or NEEDS-USER items. The review panel is off.

  Excluded: packaging, CI, releases, third-party dependencies and editing README. Both README items are ruled fix-code: the code changes to match the doc. Integration is direct.

  Review: INTENT.md

  Next: Approve the milestone intent (recommended: all six success criteria have rulings and the check passed), or reply with corrections.

  approve\n\n✻ Worked for 36s · done 1:48 AM\n\n${box}`;
    expect(endsWithQuestion(screen)).toBe(true);
    expect(decide(view(), step(), { screenText: screen }).rule).toBe("prose-question");
    expect(decide(view(), step(), { screenText: screen, golden: true }).rule).toBe(
      "prose-question",
    );
    // Not even with a "(Recommended)" beside it.
    const marked = screen.replace(
      "or reply with corrections.",
      "or reply with corrections. (Recommended)",
    );
    expect(decide(view(), step(), { screenText: marked, golden: true }).rule).toBe(
      "prose-question",
    );
  });

  it("only the agent's last message counts: an answered question above it is not a question", () => {
    // Live, Claude Code 2.1.323: golden mode replied to the question, the member answered, and the
    // question was still on screen above that answer. Before: replied a second time, then woke
    // the agent with a prose-question.
    const asked = [
      "⏺ Should I keep the greeting lowercase?",
      "  1. Keep it lowercase (Recommended)",
      "  2. Capitalize it",
      "✻ Brewed for 1s · done 3:00 AM",
    ];
    const answered = [
      ...asked,
      '❯ <hc from="t4r">Go with the recommended option.</hc>',
      "⏺ Keeping the greeting lowercase. Since that's how it already is, there's nothing to change.",
      "✻ Churned for 2s · done 3:00 AM",
    ];
    const box = `${SEP}\n❯ \n${SEP}\n${FOOTER}`;
    const first = `${asked.join("\n")}\n${box}`;
    const then = `${answered.join("\n")}\n${box}`;
    expect(decide(view(), step(), { screenText: first, golden: true }).rule).toBe("golden-prose");
    expect(endsWithQuestion(then)).toBe(false);
    expect(decide(view(), step(), { screenText: then, golden: true }).action).toBe(ADVANCE);
    // No ⏺ on screen (another agent, a tall message): the whole window, as before.
    expect(endsWithQuestion("Shall I go on?\n✻ done\n")).toBe(true);
    // A tool call after the question is not a new message: the question still counts.
    const tooled = `⏺ Shall I go on?\n\n⏺ Bash(git status)\n  ⎿  clean\n✻ done\n${box}`;
    expect(endsWithQuestion(tooled)).toBe(true);
  });

  it("Claude Code's session survey is not the agent's question", () => {
    // Live, Claude Code 2.1.323, at the end of a /gsd-plan-phase turn. Before: prose-question,
    // and golden mode stopped there.
    const screen = [
      "⏺ Phase 1 is planned.",
      "  /clear then:",
      "  /gsd-execute-phase 1",
      "✻ Crunched for 10m 25s · done 4:10 AM",
      "● How is Claude doing this session? (optional)",
      "  1: Bad    2: Fine   3: Good   0: Dismiss",
      SEP,
      "❯ ",
      SEP,
      FOOTER,
    ].join("\n");
    expect(endsWithQuestion(screen)).toBe(false);
    expect(decide(view(), step(), { screenText: screen, golden: true }).action).toBe(ADVANCE);
  });

  it("a question far above is ignored", () => {
    const screen =
      "Should I?\n" + Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\nDone.\n";
    expect(endsWithQuestion(screen)).toBe(false);
  });
});

// test_menu.py GoldenPolicy, without its actuator case (wants_clear is not ported).
describe("golden policy", () => {
  const goldenStep = () =>
    makeStep({
      workflow: "core",
      root: "/r",
      situation: "executing",
      gate: GATE_NONE,
      reason: "r",
      command: "/gsd-progress --next",
      phase: "2",
      fingerprint: "fp",
    });
  const blocked = (msg: string) => view({ state: "blocked", kind: "question", msg });

  it("a menu is answered on the golden path", () => {
    const d = decide(
      blocked("answer: How should I clear it? (Archive (Recommended) · Bypass once with --force)"),
      goldenStep(),
      { golden: true },
    );
    expect([d.action, d.rule]).toEqual([ANSWER, "golden-menu"]);
  });

  it("off the golden path nothing changes", () => {
    const d = decide(blocked("answer: Which fruit? (Apple · Banana (Recommended))"), goldenStep());
    expect(d.action).toBe(TRIAGE);
  });

  it("a never-auto question still goes to the inbox", () => {
    const d = decide(
      blocked("answer: Run the prod migration now? (Yes (Recommended) · No)"),
      goldenStep(),
      { golden: true },
    );
    expect(d.rule).toBe("blocked-deny-pattern");
  });

  it("a sibling and a moved branch hold answers", () => {
    const msg = "answer: Which fruit? (Apple · Banana (Recommended))";
    expect(decide(blocked(msg), goldenStep(), { golden: true, sibling: "t2 busy" }).rule).toBe(
      "sibling-active",
    );
    expect(decide(blocked(msg), goldenStep(), { golden: true, branchMoved: "moved" }).rule).toBe(
      "branch-moved",
    );
  });

  it("prose with a recommended option gets the reply", () => {
    const sep = "─".repeat(40);
    const screen = `Continue to plan 04? (Yes (Recommended) / Stop)\n${sep}\n❯ \n${sep}\n`;
    const d = decide(view(), goldenStep(), { screenText: screen, golden: true });
    expect([d.action, d.command]).toEqual([REPLY, GOLDEN_REPLY]);
    const plain = `Which database should we use?\n${sep}\n❯ \n${sep}\n`;
    expect(decide(view(), goldenStep(), { screenText: plain, golden: true }).action).toBe(TRIAGE);
  });

  it("the never-auto words count wherever they sit in the last message", () => {
    const sep = "─".repeat(40);
    const options = Array.from({ length: 9 }, (_, i) => `${i + 1}. Option ${i + 1}\n`).join("\n");
    const screen =
      `⏺ How should I handle the production database?\n\n${options}\n` +
      `10. Leave it (Recommended)\n\nWhich one?\n${sep}\n❯ \n${sep}\n`;
    expect(decide(view(), goldenStep(), { screenText: screen, golden: true }).action).toBe(TRIAGE);
    const calm = screen.replace("the production database", "the fixtures");
    expect(decide(view(), goldenStep(), { screenText: calm, golden: true }).action).toBe(REPLY);
  });

  it("a short message that opens with a parenthesis is the agent's message, not a tool call", () => {
    const sep = "─".repeat(40);
    // The question was answered; the agent's next message must not send golden mode back to it.
    const screen =
      `⏺ Continue to plan 04? (Yes (Recommended) / Stop)\n\n❯ Go with the recommended option.\n\n` +
      `⏺ Done (3 files changed).\n${sep}\n❯ \n${sep}\n`;
    expect(decide(view(), goldenStep(), { screenText: screen, golden: true }).action).toBe(ADVANCE);
    const tool = screen.replace("⏺ Done (3 files changed).", "⏺ Bash(git status)\n  ⎿ clean");
    expect(decide(view(), goldenStep(), { screenText: tool, golden: true }).action).toBe(ADVANCE);
  });

  it("a screen that could not be read is no clean screen in golden mode", () => {
    const d = decide(view(), goldenStep(), { screenText: null, golden: true });
    expect([d.action, d.rule]).toEqual([TRIAGE, "no-screen"]);
    expect(decide(view(), goldenStep(), { screenText: null }).action).toBe(ADVANCE);
  });

  it("msg helpers", () => {
    const msg = "answer: Which fruit? (Apple · Banana (Recommended) · Cherry)";
    expect(menuQuestion(msg)).toBe("Which fruit?");
    expect(menuOptions(msg)).toEqual(["Apple", "Banana (Recommended)", "Cherry"]);
  });
});

// test_menu.py DiscussionAreas, the policy cases (the answerer's are step 2).
describe("discussion areas (D13b)", () => {
  it("detects discuss-phase area menus", () => {
    const yes = [
      "Which areas do you want to discuss for Phase 10 (Shared Identity & Allowlist Gate)?",
      "Which areas do you want to discuss?",
      "What gray areas should we discuss for the prod cutover phase?",
      "Which topics do you want to discuss before planning?",
    ];
    const no = [
      "Beyond signature, iss, aud and exp, which tokens should be rejected outright?",
      "Deploy to production now?",
      "Which area should the migration touch first?",
      "Which fruit?",
    ];
    for (const q of yes) {
      expect(isDiscussionMenu(q), q).toBe(true);
      expect(menuDeny(q.replace("Phase 10", "the prod token phase")), q).toBeNull();
    }
    for (const q of no) expect(isDiscussionMenu(q), q).toBe(false);
    expect(menuDeny("Deploy to production now?")).toBe("Deploy");
  });

  it("the policy answers an area menu naming prod", () => {
    const st = makeStep({
      workflow: "core",
      root: "/r",
      situation: "discussing",
      gate: GATE_NONE,
      reason: "r",
      command: "/gsd-progress --next",
      phase: "10",
      fingerprint: "fp",
    });
    const msg =
      "answer: Which areas do you want to discuss for Phase 14 (prod cutover)? (Token trust rules · Rollback)";
    const d = decide(view({ state: "blocked", kind: "question", msg }), st, { golden: true });
    expect([d.action, d.rule]).toEqual([ANSWER, "golden-menu"]);
  });
});

// Not in the Python suite: Python's `\b` and `\w` are Unicode-aware, so a never-auto word glued
// to a non-ASCII letter is not a word, and one inside a non-ASCII word is not matched either.
describe("deny pattern word boundaries", () => {
  it("committing on main or master is never-auto, as merging into it and pushing to it are", () => {
    for (const text of [
      "Allow commits on main (Recommended)",
      "Commit directly to master?",
      "committing into main",
      "Merge the phase branch? It merges into master.",
      "merged directly to main",
      "Push to main now?",
      "pushing directly to master",
      // With an object between the verb and the branch, and the branch by its other names.
      "Merge the phase branch into main (Recommended)",
      "Push it to main",
      "Commit to the main branch",
      "Push to origin/main",
      // Keys are credentials too.
      "Use the existing API key (Recommended)",
      "Add your SSH key",
      "Paste the access key",
    ]) {
      expect(denyReason(text), text).not.toBeNull();
    }
    expect(denyReason("Commit the plan on the phase branch")).toBeNull();
    expect(denyReason("the main commit message")).toBeNull();
    expect(denyReason("Push the phase branch to origin?")).toBeNull();
    expect(denyReason("merge main into the phase branch")).toBeNull();
  });

  it("follows Python's Unicode word rules", () => {
    expect(denyReason("prodé")).toBeNull();
    expect(denyReason("éprod")).toBeNull();
    expect(denyReason("deployé now")).toBe("deployé");
    expect(denyReason("go to prod.")).toBe("prod");
    expect(denyReason("MERGE INTO MAIN")).toBe("MERGE INTO MAIN");
    expect(denyReason("productive")).toBeNull();
  });
});
