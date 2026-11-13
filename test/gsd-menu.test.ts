// Port of shepherd tests/test_menu.py: Parse, Answer and the answerer cases of DiscussionAreas.
// GoldenPolicy and the policy cases of DiscussionAreas are in gsd-policy.test.ts; GoldenDaemon
// drives the daemon, which is not ported.

import { describe, expect, it } from "vitest";

import {
  answer,
  cursorOf,
  flowOption,
  isMulti,
  isReview,
  parse,
  plan,
  realOptions,
  refusal,
  type Dialog,
  type MenuIo,
} from "../src/gsd/menu.ts";
import { denyReason, isDiscussionMenu } from "../src/gsd/policy.ts";

const REAL_SCREEN = `❯ This is a UI test; do not read or change any files.
────────────────────────────────────────────────────────────────
←  ☐ Pick  ☐ Areas  ✔ Submit  →
Which fruit?
❯ 1. Apple
     A crisp, common fruit.
  2. Banana (Recommended)
     A soft, potassium-rich fruit.
  3. Cherry
     A small stone fruit.
  4. Type something.
────────────────────────────────────────────────────────────────
  5. Chat about this
Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`;

const CHECKPOINT_SCREEN = `──────────────────────────────────────────────────────────────
 ☐ Checkpoint
│ /gsd-progress --next is still hard-stopped: \`.planning/.continue-here.md\` still exists.
│ How should I clear it?
❯ 1. Archive, then continue (Recommended)
     Move it to .planning/notes/tailgate-beta-handoff.md, then route to the next step.
  2. Bypass once with --force
     Leave the file in place, skip all safety gates for this run only.
  3. Resume Tailgate work
     Treat the handoff as live.
  4. Type something.
──────────────────────────────────────────────────────────────
  5. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel
`;

// The side-by-side preview layout (t1k portfoliokit, 2026-11-07): a box to the right of the
// options and an unnumbered "Chat about this" under a rule. Parsed as "no dialog" before the fix.
const PREVIEW_SCREEN = `⏺ 16-17 opens with a blocking-human decision about public API shape, and Wave 3 can't start without it.

──────────────────────────────────────────────────────────────────────────────────────────────────────────────
←  ☐ G-04 param  ☐ Q-18-1  ✔ Submit  →

│ Plan 16-17 (G-04) adds a public ChatPanelView parameter so a mandatory-match 403 offers age verification
│ only to non-children. This becomes permanent API once tagged (additive-only rule). Which shape?

❯ 1. Bool? = nil (Recommended)    ┌──────────────────────────────────────────────────┐
  2. Bool = false                 │ ChatPanelView(                                   │
  3. Live closure                 │   manager:, client:, matchID:, myUserID:,        │
                                  │   theme:, commsMode:, safetyReporter:,           │
                                  │   onAgeGateRequired:,                            │
                                  │   isChildProfile: Bool? = nil   // new, trailing │
                                  │ )                                                │
                                  │                                                  │
                                  │ nil   → plain error (today)                      │
                                  ├─── ✂ ─── 2 lines hidden ─────────────────────────┤
                                  └──────────────────────────────────────────────────┘

                                  Notes: press n to add notes

──────────────────────────────────────────────────────────────────────────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel
`;

interface Question {
  header: string;
  question: string;
  options: string[];
  multi?: boolean;
}

/**
 * Claude Code's AskUserQuestion as the answerer is expected to see it (assumed key semantics:
 * arrows move, Enter picks a single-select option and moves on, Space ticks a multi-select box,
 * Right/Tab go to the next tab, the Submit tab confirms).
 */
class FakeTui {
  readonly qs: Question[];
  /** Single-select options drawn beside a preview box. */
  readonly preview: boolean;
  tab = 0;
  cursor = 0;
  ticked: Set<number>[];
  chosen: (string | null)[];
  closed = false;
  readonly enterToggles: boolean;
  readonly spaceWorks: boolean;
  keysSeen: string[] = [];
  /** What the screen shows above the dialog. */
  readonly above: string;

  constructor(
    questions: Question[],
    opts: { enterToggles?: boolean; spaceWorks?: boolean; preview?: boolean; above?: string } = {},
  ) {
    this.qs = questions;
    this.above = opts.above ?? "";
    this.preview = opts.preview ?? false;
    this.ticked = questions.map(() => new Set<number>());
    this.chosen = questions.map(() => null);
    this.enterToggles = opts.enterToggles ?? false;
    this.spaceWorks = opts.spaceWorks ?? true;
  }

  private opts(): string[] {
    if (this.tab === this.qs.length) return ["Submit answers", "Cancel"];
    const q = this.qs[this.tab]!;
    if (this.preview) return q.options;
    return [...q.options, "Type something.", "Chat about this"];
  }

  render(): string {
    if (this.closed) return `⏺ You picked things.\n${"─".repeat(40)}\n❯ \n${"─".repeat(40)}\n`;
    const out = [...(this.above ? this.above.split("\n") : []), "─".repeat(40)];
    // A Submit tab (several questions, or any multi-select) comes with a tab bar.
    const multiQ = this.qs.length > 1 || this.qs.some((q) => q.multi);
    if (multiQ) out.push(`←  ${this.qs.map((q) => `☐ ${q.header}`).join("  ")}  ✔ Submit  →`);
    else out.push(` ☐ ${this.qs[0]!.header}`);
    const q = this.tab < this.qs.length ? this.qs[this.tab]! : null;
    out.push(q ? q.question : "Review your answers");
    this.opts().forEach((text, i) => {
      const mark = i === this.cursor ? "❯" : " ";
      let box = "";
      if (q?.multi && i < q.options.length) box = this.ticked[this.tab]!.has(i) ? "[✔] " : "[ ] ";
      let line = `${mark} ${i + 1}. ${box}${text}`;
      if (this.preview && q) {
        line = line.padEnd(34) + (i === 0 ? "┌────────────┐" : `│ preview ${i}  │`);
      }
      out.push(line);
    });
    if (this.preview && q) {
      out.push(
        " ".repeat(34) + "│ 1. fake    │",
        " ".repeat(34) + "└────────────┘",
        "",
        " ".repeat(34) + "Notes: press n",
        "─".repeat(40),
        "  Chat about this",
        "",
      );
    }
    // The real Submit tab has no footer line.
    if (q) out.push("Enter to select · Tab/Arrow keys to navigate · Esc to cancel");
    return `${out.join("\n")}\n`;
  }

  key(k: string): void {
    this.keysSeen.push(k);
    const opts = this.opts();
    const q = this.tab < this.qs.length ? this.qs[this.tab]! : null;
    if (k === "down") this.cursor = Math.min(this.cursor + 1, opts.length - 1);
    else if (k === "up") this.cursor = Math.max(this.cursor - 1, 0);
    else if (k === "right" || k === "tab") {
      this.tab = Math.min(this.tab + 1, this.qs.length);
      this.cursor = 0;
    } else if (k === "space") {
      if (this.spaceWorks && q?.multi && this.cursor < q.options.length) this.flip();
    } else if (k === "enter") {
      if (!q) {
        if (opts[this.cursor] === "Submit answers") this.closed = true;
        return;
      }
      if (q.multi) {
        if (this.enterToggles && this.cursor < q.options.length) this.flip();
        return;
      }
      this.chosen[this.tab] = q.options[this.cursor] ?? null;
      if (this.qs.length === 1) this.closed = true;
      else {
        this.tab += 1;
        this.cursor = 0;
      }
    } else if (k === "esc") {
      throw new Error("the answerer must never press Esc");
    }
  }

  private flip(): void {
    const set = this.ticked[this.tab]!;
    if (set.has(this.cursor)) set.delete(this.cursor);
    else set.add(this.cursor);
  }

  io(): MenuIo {
    return {
      screen: async () => this.render(),
      press: async (k) => {
        this.key(k);
        return this.render();
      },
      state: async () => (this.closed ? "working" : "blocked"),
    };
  }
}

const instant = { sleep: async () => undefined };

const FRUIT: Question = {
  header: "Pick",
  question: "Which fruit?",
  options: ["Apple", "Banana (Recommended)", "Cherry"],
};
const AREAS: Question = {
  header: "Areas",
  question: "Which areas do you want to discuss?",
  multi: true,
  options: ["Layout", "Colors", "Fonts", "Spacing"],
};

const REVIEW_SCREEN = `────────────────────────────────────────────────────────────────
←  ☒ Pick  ☒ Areas  ✔ Submit  →
Review your answers
 ● Which fruit?
   → Banana (Recommended)
 ● Which areas do you want to discuss?
   → Layout, Colors, Fonts, Spacing
Ready to submit your answers?
❯ 1. Submit answers
  2. Cancel

`;

function parsed(screen: string): Dialog {
  const d = parse(screen);
  expect(d).not.toBeNull();
  return d!;
}

describe("parse", () => {
  it("the real review screen, without a footer", () => {
    const d = parsed(REVIEW_SCREEN);
    expect(isReview(d)).toBe(true);
    expect(cursorOf(d)?.text).toBe("Submit answers");
    expect(plan(d)).toBe("submit the collected answers");
  });

  it("an option called Submit is the review only under a tab bar", () => {
    const single = REVIEW_SCREEN.split("\n")
      .filter((l) => !l.includes("✔ Submit"))
      .join("\n");
    const d = parse(single);
    if (d !== null) expect(isReview(d)).toBe(false);
  });

  it("numbered output without a dialog is not a menu", () => {
    const sep = "─".repeat(40);
    expect(parse(`Plan:\n1. Build\n2. Test\n${sep}\n❯ \n${sep}\n`)).toBeNull();
  });

  it("the real two-question screen", () => {
    const d = parsed(REAL_SCREEN);
    expect(d.question).toBe("Which fruit?");
    expect(d.tabs).toEqual(["☐ Pick", "☐ Areas", "✔ Submit"]);
    expect(realOptions(d).map((o) => o.text)).toEqual(["Apple", "Banana (Recommended)", "Cherry"]);
    expect(cursorOf(d)?.number).toBe(1);
    expect(isMulti(d)).toBe(false);
    expect(d.options[1]?.description).toBe("A soft, potassium-rich fruit.");
    expect(plan(d)).toBe("choose 2. Banana (Recommended)");
  });

  it("the real checkpoint screen", () => {
    const d = parsed(CHECKPOINT_SCREEN);
    expect(d.question).toContain("How should I clear it?");
    expect(realOptions(d).map((o) => o.number)).toEqual([1, 2, 3]);
    expect(plan(d)).toBe("choose 1. Archive, then continue (Recommended)");
  });

  it("the real preview layout", () => {
    const d = parsed(PREVIEW_SCREEN);
    expect(d.question.startsWith("Plan 16-17 (G-04)"), d.question).toBe(true);
    expect(d.question.endsWith("Which shape?"), d.question).toBe(true);
    expect(d.tabs).toEqual(["☐ G-04 param", "☐ Q-18-1", "✔ Submit"]);
    expect(d.options.map((o) => o.text)).toEqual([
      "Bool? = nil (Recommended)",
      "Bool = false",
      "Live closure",
    ]);
    expect(d.options.map((o) => o.description)).toEqual(["", "", ""]);
    expect(cursorOf(d)?.number).toBe(1);
    expect(isMulti(d)).toBe(false);
    expect(plan(d)).toBe("choose 1. Bool? = nil (Recommended)");
  });

  it("a rule over plain text still ends the search", () => {
    const screen = `Options:\n❯ 1. Alpha (Recommended)\n  2. Beta\n${"─".repeat(40)}\n  some unrelated text\n\nEsc to cancel\n`;
    expect(parse(screen)).toBeNull();
  });

  it("no dialog", () => {
    const sep = "─".repeat(40);
    expect(parse(`⏺ done\n${sep}\n❯ \n${sep}\n`)).toBeNull();
  });

  it("multi-select boxes", () => {
    const tui = new FakeTui([AREAS]);
    tui.ticked[0] = new Set([1]);
    const d = parsed(tui.render());
    expect(isMulti(d)).toBe(true);
    expect(realOptions(d).map((o) => [o.text, o.checked])).toEqual([
      ["Layout", false],
      ["Colors", true],
      ["Fonts", false],
      ["Spacing", false],
    ]);
  });
});

describe("answer", () => {
  it("the recommended option, then every area, then submit", async () => {
    const tui = new FakeTui([FRUIT, AREAS]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.closed).toBe(true);
    expect(tui.chosen[0]).toBe("Banana (Recommended)");
    expect(tui.ticked[1]).toEqual(new Set([0, 1, 2, 3]));
    expect(res.answers.map((a) => a.chosen)).toEqual([
      ["Banana (Recommended)"],
      ["Layout", "Colors", "Fonts", "Spacing"],
    ]);
    expect(tui.keysSeen).not.toContain("esc");
  });

  it("a single question submits on Enter", async () => {
    const tui = new FakeTui([
      {
        header: "Checkpoint",
        question: "How should I clear it?",
        options: ["Archive (Recommended)", "Bypass once with --force", "Resume"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.chosen[0]).toBe("Archive (Recommended)");
  });

  it("falls back to Enter when Space does not tick", async () => {
    const tui = new FakeTui([AREAS], { enterToggles: true, spaceWorks: false });
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.ticked[0]).toEqual(new Set([0, 1, 2, 3]));
  });

  it("no recommended option stops untouched", async () => {
    const tui = new FakeTui([
      { header: "Pick", question: "Which fruit?", options: ["Apple", "Cherry"] },
    ]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("owner decides");
    expect(tui.keysSeen).toEqual([]);
  });

  it("a never-auto question stops", async () => {
    const tui = new FakeTui([
      {
        header: "Deploy",
        question: "Deploy to production now?",
        options: ["Yes (Recommended)", "No"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("never-auto");
    expect(tui.keysSeen).toEqual([]);
  });

  it("a never-auto recommended option stops", async () => {
    const tui = new FakeTui([
      {
        header: "Next",
        question: "What next?",
        options: ["Force push the branch (Recommended)", "Open a PR"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok).toBe(false);
    expect(tui.keysSeen).toEqual([]);
  });

  it("a dangerous option that is not chosen does not block", async () => {
    const tui = new FakeTui([
      {
        header: "Checkpoint",
        question: "How should I clear it?",
        options: ["Archive (Recommended)", "Bypass once with --force"],
      },
    ]);
    expect((await answer(tui.io(), denyReason, instant)).ok).toBe(true);
  });

  it("the preview layout end to end", async () => {
    const tui = new FakeTui(
      [
        {
          header: "Shape",
          question: "Which shape?",
          options: ["Live closure", "Bool? = nil (Recommended)", "Bool = false"],
        },
        FRUIT,
      ],
      { preview: true },
    );
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.chosen).toEqual(["Bool? = nil (Recommended)", "Banana (Recommended)"]);
    expect(res.answers.map((a) => a.chosen)).toEqual([
      ["Bool? = nil (Recommended)"],
      ["Banana (Recommended)"],
    ]);
  });

  it("a stuck cursor stops", async () => {
    const tui = new FakeTui([
      {
        header: "Pick",
        question: "Which fruit?",
        options: ["Apple", "Cherry", "Banana (Recommended)"],
      },
    ]);
    const io = tui.io();
    // Keys do nothing.
    io.press = async (k) => {
      tui.keysSeen.push(k);
      return tui.render();
    };
    const res = await answer(io, denyReason, instant);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("could not reach");
    expect(tui.keysSeen).not.toContain("enter");
  });
});

const CADENCE_AREAS: Question = {
  header: "Areas",
  multi: true,
  question: "Which areas do you want to discuss for Phase 10 (Shared Identity & Allowlist Gate)?",
  options: [
    "Token trust rules",
    "Denial response & audit",
    "Allowlist lifecycle",
    "Gate placement & 'zero edits'",
  ],
};

describe("discussion areas (D13b): the answerer", () => {
  const exempt = { ...instant, exempt: isDiscussionMenu };

  it("the cadence area menu ticks every area", async () => {
    // cadence t2w, 2026-11-08: stopped on "Token trust rules" before the exemption.
    let tui = new FakeTui([CADENCE_AREAS]);
    expect((await answer(tui.io(), denyReason, instant)).ok).toBe(false);
    tui = new FakeTui([CADENCE_AREAS]);
    const res = await answer(tui.io(), denyReason, exempt);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.ticked[0]).toEqual(new Set([0, 1, 2, 3]));
    expect(tui.closed).toBe(true);
  });

  it("the exemption needs a multi-select", async () => {
    const tui = new FakeTui([
      {
        header: "First",
        question: "Which area do you want to discuss first?",
        options: ["Prod cutover (Recommended)", "Gate placement"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, exempt);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("never-auto");
    expect(tui.keysSeen).toEqual([]);
  });

  it("the next question keeps the deny check", async () => {
    const tui = new FakeTui([
      CADENCE_AREAS,
      {
        header: "Tokens",
        question: "Which tokens should be rejected?",
        options: ["Unverified email (Recommended)", "None"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, exempt);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("tokens");
    expect(res.answers[0]?.chosen).toEqual(CADENCE_AREAS.options);
  });
});

// GSD discuss's flow menus (#27), captured live on Claude Code 2.1.323, 2026-11-12, in a
// throwaway GSD Core project (/gsd-discuss-phase 3 and 2). Rules shortened to 64 columns,
// trailing blanks dropped; nothing else changed.
const NEXT_AREA_SCREEN = `────────────────────────────────────────────────────────────────
 ☐ Runtime

│ More questions about Runtime & invocation, or move on? (Remaining: Languages & greetings, Output format & casing, Bad-input contract)

❯ 1. Next area
     Move on to Languages & greetings.
  2. More questions
     For example: --help/--version text, or updating the PROJECT.md wording.
  3. Type something.
────────────────────────────────────────────────────────────────
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
────────────────────────────────────────────────────────────────
`;

const READY_SCREEN = `────────────────────────────────────────────────────────────────
 ☐ Done

│ We've covered the Phase 1 gate, the hello.txt guard, PROJECT.md wording and content. Is anything still unclear?

❯ 1. I'm ready for context
     Write 02-CONTEXT.md and the discussion log, then commit.
  2. Explore more gray areas
     Find more decisions to discuss before writing context.
  3. Type something.
────────────────────────────────────────────────────────────────
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
────────────────────────────────────────────────────────────────
`;

describe("GSD discuss flow menus (#27)", () => {
  it("the live screens: the option that moves on, no refusal", () => {
    const next = parsed(NEXT_AREA_SCREEN);
    expect(flowOption(next)?.text).toBe("Next area");
    expect(plan(next)).toBe("choose 1. Next area (GSD's discuss flow: move on)");
    expect(refusal(next, denyReason, isDiscussionMenu)).toBeNull();
    const ready = parsed(READY_SCREEN);
    expect(flowOption(ready)?.text).toBe("I'm ready for context");
    expect(refusal(ready, denyReason, isDiscussionMenu)).toBeNull();
  });

  it("an ordinary menu with no recommendation is still refused", () => {
    const d = parsed(NEXT_AREA_SCREEN.replace("2. More questions", "2. Something else entirely"));
    expect(flowOption(d)).toBeNull();
    expect(refusal(d, denyReason)).toBe("no single recommended option; the owner decides");
  });

  it("chooses Next area, then I'm ready for context, and never the option that loops", async () => {
    for (const [options, want] of [
      [["More questions", "Next area"], "Next area"],
      [["Explore more gray areas", "I’m ready for context"], "I’m ready for context"],
      // A recommendation does not keep the discussion going.
      [["More questions (Recommended)", "Next area"], "Next area"],
    ] as const) {
      const tui = new FakeTui([
        { header: "Area", question: "More questions, or move on?", options: [...options] },
      ]);
      const res = await answer(tui.io(), denyReason, instant);
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(tui.chosen[0]).toBe(want);
      expect(tui.closed).toBe(true);
    }
  });

  it("a flow question as one tab of several, then Submit", async () => {
    // The live run of #26: "… or move on" → Next area, then "Submit answers"; the agent pressed
    // Enter twice by hand because answer_menu had stopped on the flow question.
    const tui = new FakeTui([
      FRUIT,
      {
        header: "Location",
        question: "More questions about location, or move on?",
        options: ["More questions", "Next area"],
      },
    ]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.chosen).toEqual(["Banana (Recommended)", "Next area"]);
    expect(tui.closed).toBe(true);
  });

  it("the question naming a never-auto area does not stop the move on; its questions did", async () => {
    const flow: Question = {
      header: "Deploy",
      question: "More questions about Deploy pipeline, or move on? (Remaining: Layout)",
      options: ["Next area", "More questions"],
    };
    const tui = new FakeTui([flow]);
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.chosen[0]).toBe("Next area");
    const ask = new FakeTui([
      {
        header: "Deploy",
        question: "Which deploy target?",
        options: ["Fly (Recommended)", "Render"],
      },
    ]);
    expect((await answer(ask.io(), denyReason, instant)).detail).toContain("never-auto");
  });

  const ACCEPT: Question = {
    header: "Area 1/3",
    question: "Accept these answers for Layout?",
    options: ["Accept all", "Change Q1", "Change Q2", "Discuss deeper"],
  };
  const table = (rows: string[]): string =>
    [
      "⏺ Layout",
      "| # | Question | ✅ Recommended | Alternative(s) |",
      "|---|---|---|---|",
      ...rows,
    ].join("\n");

  it("accepts all proposed answers when their table is on the screen and clean", async () => {
    const above = table(["| 1 | Grid or list? | Grid — denser | List |"]);
    const tui = new FakeTui([ACCEPT], { above });
    expect(refusal(parse(tui.render())!, denyReason)).toBeNull();
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(tui.chosen[0]).toBe("Accept all");
  });

  it("leaves Accept all to the owner when a proposed answer touches a never-auto area", async () => {
    const above = table([
      "| 1 | Grid or list? | Grid — denser | List |",
      "| 2 | Where does it ship? | Deploy to production on merge | Staging first |",
    ]);
    const tui = new FakeTui([ACCEPT], { above });
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("a proposed answer touches a never-auto area");
    expect(tui.keysSeen).toEqual([]);
    expect(refusal(parse(tui.render())!, denyReason)).toContain("never-auto");
  });

  it("leaves Accept all to the owner when the table's head row is not on the screen", async () => {
    // Scrolled off: only the last row is left, and what the rows above said is unknown.
    const tui = new FakeTui([ACCEPT], { above: "| 4 | Dark mode? | Yes — cheap | No |" });
    const res = await answer(tui.io(), denyReason, instant);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain("not on the screen in full");
    expect(tui.keysSeen).toEqual([]);
  });

  // Claude Code 2.1.323, `/gsd-autonomous --only 3` (#39): no table and no "Discuss deeper";
  // the proposals are in the question and in the option's description.
  const LIVE_ACCEPT = `⏺ I've set up the greeting table: four languages (en, es, fr, de). · summary
────────────────────────────────
 ☐ Area 2/4

│ Accept these answers for Greeting Content & Languages? (en/es/fr/de, "Hello, Ada!" template, --lang/-l ISO codes case-insensitive, default en)

❯ 1. Accept all
     en/es/fr/de, '{Hello}, {name}!', --lang/-l ISO 639-1, default en
  2. Change Q1
     Which languages
  3. Change Q2
     Greeting template
  4. Change Q4
     Default language
  5. Type something.
────────────────────────────────
  6. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
──────────────────────────────── goldlive ─
`;

  it("the live smart-discuss menu: Accept all beside Change QN, proposals in the question", () => {
    const d = parsed(LIVE_ACCEPT);
    expect(flowOption(d)?.text).toBe("Accept all");
    expect(refusal(d, denyReason)).toBeNull();
    expect(plan(d)).toContain("Accept all");
  });

  it("the live menu goes to the owner when the question or the description names a never-auto area", () => {
    const inQuestion = parsed(LIVE_ACCEPT.replace("default en)", "deploy to production on merge)"));
    expect(refusal(inQuestion, denyReason)).toContain(
      "a proposed answer touches a never-auto area",
    );
    const inDescription = parsed(
      LIVE_ACCEPT.replace("ISO 639-1, default en", "run the migration on prod"),
    );
    expect(refusal(inDescription, denyReason)).toContain("never-auto");
  });

  it("an earlier area's words above the table do not count against this one", async () => {
    const above = [
      "⏺ Recorded: deploy to production stays manual.",
      table(["| 1 | Grid? | Grid | List |"]),
    ].join("\n");
    const tui = new FakeTui([ACCEPT], { above });
    expect((await answer(tui.io(), denyReason, instant)).ok).toBe(true);
  });

  it("needs both labels, and a single select", () => {
    const only = parsed(
      READY_SCREEN.replace("2. Explore more gray areas", "2. Rewrite the roadmap"),
    );
    expect(flowOption(only)).toBeNull();
    const multi = parsed(
      READY_SCREEN.replace("1. I'm", "1. [ ] I'm").replace("2. Explore", "2. [ ] Explore"),
    );
    expect(isMulti(multi)).toBe(true);
    expect(flowOption(multi)).toBeNull();
  });
});

describe("shouldStop", () => {
  it("stops before the next key and leaves the dialog as it is", async () => {
    const tui = new FakeTui([FRUIT, AREAS]);
    let keys = 0;
    const res = await answer(tui.io(), denyReason, {
      ...instant,
      // Stop (the shepherd's killswitch) lands after the third key.
      shouldStop: () => keys++ >= 3,
    });
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/^stopped before pressing /);
    expect(tui.keysSeen).toHaveLength(3);
    expect(tui.closed).toBe(false);
  });
});
