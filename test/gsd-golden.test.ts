// src/gsd/golden.ts: golden mode acts on the GSD rules' suggestion, against a faked runner,
// file system and acts; nothing runs git, node or hc, and nothing is typed anywhere.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HcTerminal } from "../src/hc.ts";
import { Golden, RECHECK_POLL_MS, type GoldenActs, type Timer } from "../src/gsd/golden.ts";
import type { GsdDeps } from "../src/gsd/io.ts";
import { Caps } from "../src/gsd/next.ts";
import { CORE_MARKER } from "../src/gsd/resolver.ts";
import type { TriageBackend } from "../src/gsd/triage.ts";
import type { GsdConfig } from "../src/gsd/types.ts";
import { deps, fakeFs, fakeRunner, fixture } from "./gsd-helpers.ts";

const ROOT = "/tmp/demo";
const NOW = 1_800_000_000_000;

const CFG: GsdConfig = {
  gsdTools: "/fake/gsd-core/bin/gsd-tools.cjs",
  gsdPathSkill: "/fake/skills/gsd-path",
  routerTimeoutMs: 1_000,
  siblingQuietMs: 600_000,
};

const CLEAN_SCREEN =
  "⏺ Plan 03 complete. All tests pass.\n\n────────────\n❯ \n────────────\n  ⏵⏵ bypass permissions on\n";
const PROSE_SCREEN =
  "⏺ Plan 03 complete.\n\nHow should I continue?\n1. Run plan 04 now (Recommended)\n2. Stop here\n\nWhich one?\n\n────────────\n❯ \n────────────\n";

/** A GSD Core project at ROOT whose checkout is on `branch.name`; a cwd under /other is another checkout. */
function project(branch = { name: "main" }): GsdDeps {
  const run = fakeRunner((argv) => {
    if (argv[0] === "git" && argv.includes("--show-toplevel")) {
      const cwd = argv[argv.indexOf("-C") + 1] ?? "";
      return { stdout: `${cwd.startsWith("/other") ? "/other" : ROOT}\n` };
    }
    if (argv[0] === "git" && argv.includes("--abbrev-ref")) return { stdout: `${branch.name}\n` };
    if (argv[0] === "git" && argv.at(-1) === "HEAD") return { stdout: "abc123\n" };
    if (argv[0] === "node") return { stdout: JSON.stringify(fixture("core-entry-executing.json")) };
    return new Error(`unexpected ${argv.join(" ")}`);
  });
  return deps({ run, fs: fakeFs([join(ROOT, CORE_MARKER)]) });
}

function member(over: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: "t9",
    cwd: ROOT,
    status: { state: "done", app: "claude-code" },
    labels: {},
    turn: 3,
    ...over,
  };
}

const MENU = member({
  status: {
    state: "blocked",
    app: "claude-code",
    kind: "question",
    msg: "answer: Which fruit? (Apple · Banana (Recommended))",
  },
});

interface Fake extends GoldenActs {
  calls: string[];
  others: HcTerminal[];
  /** What `screen` answers: the member's screen now. */
  now: string;
}

function acts(over: Partial<GoldenActs> = {}): Fake {
  const calls: string[] = [];
  const fake: Fake = {
    calls,
    others: [],
    now: CLEAN_SCREEN,
    command: async (t, text) => {
      calls.push(`command ${t} ${text}`);
      return { started: text !== "/clear" };
    },
    answerMenu: async (t) => {
      calls.push(`answerMenu ${t}`);
      return {
        answered: true,
        picks: [{ question: "Which fruit?", chosen: ["Banana (Recommended)"] }],
      };
    },
    reply: async (t, text) => {
      calls.push(`reply ${t} ${text}`);
    },
    screen: async () => fake.now,
    // `done` at the end of its turn; `idle` once a `/clear` went in.
    state: async () => (calls.some((c) => c.endsWith(" /clear")) ? "idle" : "done"),
    list: async () => fake.others.map((o) => ({ address: o.address, cwd: o.cwd ?? null })),
    get: async (t) => {
      const hit = fake.others.find((o) => o.address === t);
      if (!hit) throw new Error(`no ${t}`);
      return hit;
    },
    ...over,
  };
  return fake;
}

function golden(
  a: Fake,
  opts: {
    caps?: Caps;
    halted?: () => boolean;
    closing?: () => boolean;
    timer?: Timer;
    triage?: TriageBackend;
    d?: GsdDeps;
    self?: string;
  } = {},
): Golden {
  return new Golden({
    caps: opts.caps ?? new Caps(),
    acts: a,
    halted: opts.halted ?? (() => false),
    ...(opts.closing ? { closing: opts.closing } : {}),
    ...(opts.timer ? { timer: opts.timer } : {}),
    ...(opts.triage ? { triage: opts.triage } : {}),
    self: opts.self ?? "t1",
    cfg: CFG,
    deps: opts.d ?? project(),
    now: () => NOW,
    sleep: async () => undefined,
  });
}

describe("golden mode", () => {
  it("advances a done member: /clear, then the command, counted for the caps", async () => {
    const a = acts();
    const caps = new Caps();
    const n = await golden(a, { caps }).next(member(), CLEAN_SCREEN);
    expect(a.calls).toEqual(["command t9 /clear", "command t9 /gsd-progress --next"]);
    expect(n).toMatchObject({
      action: "advance",
      clear: "/clear",
      command: "/gsd-progress --next",
      handled: "advanced: /clear, then /gsd-progress --next",
    });
    expect(caps.all()).toMatchObject([{ kind: "sent", confirmed: true, root: ROOT, phase: "04" }]);
  });

  it("says so when the command started no turn, or was refused, and is not a note then", async () => {
    let a = acts({ command: async () => ({ started: false }) });
    let n = await golden(a).next(member(), CLEAN_SCREEN);
    expect(n?.handled).toBeUndefined();
    expect(n?.goldenError).toBe("sent /clear, then /gsd-progress --next, but no turn started");

    a = acts({
      command: async () => {
        throw new Error("t9: its input box holds an unsent draft, nothing sent: hi");
      },
    });
    n = await golden(a).next(member(), CLEAN_SCREEN);
    expect(n).toMatchObject({ action: "advance", goldenError: expect.stringContaining("draft") });
    expect(n?.handled).toBeUndefined();
  });

  it("only suggests while the shepherd is halted (paused, stopped, closing) or the watcher gave up", async () => {
    const a = acts();
    const n = await golden(a, { halted: () => true }).next(member(), CLEAN_SCREEN);
    expect(n).toMatchObject({ action: "advance", command: "/gsd-progress --next" });
    expect(n?.handled).toBeUndefined();
    const gaveUp = new AbortController();
    gaveUp.abort();
    expect((await golden(a).next(member(), CLEAN_SCREEN, gaveUp.signal))?.handled).toBeUndefined();
    expect(a.calls).toEqual([]);
  });

  it("Stop between /clear and the command: the command is never sent", async () => {
    let stopped = false;
    const a = acts({
      command: async (t, text) => {
        a.calls.push(`command ${t} ${text}`);
        stopped = true; // Stop lands while the member clears
        return { started: false };
      },
    });
    const caps = new Caps();
    const n = await golden(a, { caps, halted: () => stopped }).next(member(), CLEAN_SCREEN);
    expect(a.calls).toEqual(["command t9 /clear"]);
    expect(n?.goldenError).toBe("stopped before the command; /clear was sent");
    expect(n?.handled).toBeUndefined();
    expect(caps.all()).toEqual([]);

    // The watcher's timeout trips the same check.
    const timeout = new AbortController();
    const b = acts({
      command: async (t, text) => {
        b.calls.push(`command ${t} ${text}`);
        timeout.abort();
        return { started: false };
      },
    });
    await golden(b).next(member(), CLEAN_SCREEN, timeout.signal);
    expect(b.calls).toEqual(["command t9 /clear"]);
  });

  it("hands the answerer the stop check, live", async () => {
    let stopped = false;
    let seen: (() => boolean) | null = null;
    const a = acts({
      answerMenu: async (_t, shouldStop) => {
        seen = shouldStop;
        return { answered: false, reason: "stopped before pressing down", picks: [] };
      },
    });
    await golden(a, { halted: () => stopped }).next(MENU, null);
    expect(seen!()).toBe(false);
    stopped = true;
    expect(seen!()).toBe(true);
  });

  it("answers a blocked member's question menu", async () => {
    const a = acts();
    const n = await golden(a).next(MENU, null);
    expect(a.calls).toEqual(["answerMenu t9"]);
    expect(n).toMatchObject({
      action: "answer",
      rule: "golden-menu",
      handled: "answered the menu: Which fruit? → Banana (Recommended)",
    });
  });

  it("hands a menu it stopped on to the agent, with what it answered so far (D13a)", async () => {
    const a = acts({
      answerMenu: async () => ({
        answered: false,
        reason: "no single recommended option; the owner decides",
        picks: [
          { question: "Sign-in?", chosen: ["Email (Recommended)"] },
          { question: "Access?", chosen: [] },
        ],
      }),
    });
    const n = await golden(a).next(MENU, null);
    expect(n).toMatchObject({
      action: "inbox",
      rule: "golden-menu-stopped",
      reason:
        "no single recommended option; the owner decides (answered so far: Sign-in? → Email (Recommended))",
    });
    expect(n?.handled).toBeUndefined();
  });

  it("never answers a never-auto question", async () => {
    const a = acts();
    const n = await golden(a).next(
      member({
        status: {
          state: "blocked",
          app: "claude-code",
          kind: "question",
          msg: "answer: Deploy this build to prod now? (Yes (Recommended) · No)",
        },
      }),
      null,
    );
    expect(n).toMatchObject({ action: "inbox", rule: "blocked-deny-pattern" });
    expect(a.calls).toEqual([]);
  });

  it("holds while another agent is active on the checkout (S2), and ignores its own terminal and other checkouts", async () => {
    const a = acts();
    a.others = [
      member({ address: "t1", status: { state: "working", app: "claude-code" } }),
      member({ address: "t5", cwd: "/other/x", status: { state: "working", app: "claude-code" } }),
    ];
    expect((await golden(a).next(member(), CLEAN_SCREEN))?.handled).toBeDefined();

    const b = acts();
    b.others = [member({ address: "t4", status: { state: "working", app: "claude-code" } })];
    const n = await golden(b).next(member(), CLEAN_SCREEN);
    expect(n).toMatchObject({ action: "hold", rule: "sibling-active" });
    expect(n!.reason).toContain("t4");
    expect(b.calls).toEqual([]);
  });

  it("pins the branch it first saw (S4), and pins it afresh after forget", async () => {
    const branch = { name: "main" };
    const a = acts();
    const g = golden(a, { d: project(branch) });
    expect((await g.next(member(), CLEAN_SCREEN))?.action).toBe("advance");
    branch.name = "feature";
    const n = await g.next(member(), CLEAN_SCREEN);
    expect(n).toMatchObject({ action: "inbox", rule: "branch-moved" });
    expect(n!.reason).toContain("was on `main`");
    expect(a.calls).toHaveLength(2);
    // GSD's own branches are followed: onto a phase branch and back to the base one.
    const own = acts();
    const o = golden(own, { d: project(branch) });
    branch.name = "main";
    await o.next(member(), CLEAN_SCREEN);
    branch.name = "gsd/phase-01-hello"; // live: GSD's execute step made it
    expect((await o.next(member(), CLEAN_SCREEN))?.rule).not.toBe("branch-moved");
    branch.name = "main";
    expect((await o.next(member(), CLEAN_SCREEN))?.rule).not.toBe("branch-moved");
    branch.name = "feature";
    g.forget("t9");
    expect((await g.next(member(), CLEAN_SCREEN))?.handled).toBeDefined();
  });

  it("replies to a prose question that offers a recommended option, only into an empty box", async () => {
    const a = acts();
    const n = await golden(a).next(member(), PROSE_SCREEN);
    expect(a.calls).toEqual(["reply t9 Go with the recommended option."]);
    expect(n).toMatchObject({
      action: "reply",
      rule: "golden-prose",
      reply: "Go with the recommended option.",
      handled: "replied: Go with the recommended option.",
    });

    // The box is read again before sending: the done screen is old by then.
    const b = acts();
    b.now = PROSE_SCREEN.replace("❯ ", "❯ wait, no");
    const drafted = await golden(b).next(member(), PROSE_SCREEN);
    expect(drafted?.goldenError).toBe("the input box holds text; nothing sent: wait, no");
    expect(b.calls).toEqual([]);

    // The person answered meanwhile: the member is working, and the reply is not sent into it.
    const c = acts({ state: async () => "working" });
    const answered = await golden(c).next(member(), PROSE_SCREEN);
    expect(answered?.goldenError).toMatch(/no longer waiting/);
    expect(c.calls).toEqual([]);

    // A draft started after the first look at the box (while the veto ran) stops it too.
    const d = acts();
    let looks = 0;
    d.screen = async () => (++looks > 1 ? PROSE_SCREEN.replace("❯ ", "❯ hm") : PROSE_SCREEN);
    const late = await golden(d).next(member(), PROSE_SCREEN);
    expect(late?.goldenError).toMatch(/input box changed/);
    expect(d.calls).toEqual([]);
  });
});

/** Timers the test fires by hand: each is [ms, fire], newest last; a cancelled one is dropped. */
function timers(): Timer & { due: { ms: number; fire: () => void }[] } {
  const due: { ms: number; fire: () => void }[] = [];
  const timer = ((fn: () => void, ms: number) => {
    const entry = { ms, fire: fn };
    due.push(entry);
    return () => {
      const i = due.indexOf(entry);
      if (i >= 0) due.splice(i, 1);
    };
  }) as Timer & { due: typeof due };
  timer.due = due;
  return timer;
}

/** Fire the one timer due, and let the re-check it starts finish. */
async function fire(t: ReturnType<typeof timers>): Promise<void> {
  expect(t.due).toHaveLength(1);
  const entry = t.due.shift()!;
  entry.fire();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe("golden mode, S2 re-check", () => {
  const RECENT = NOW - 120_000; // a sibling that went done two minutes ago: quiet in eight

  function held(over: { busy?: boolean } = {}) {
    const a = acts();
    a.others = [
      member({ address: "t9", status: { state: "done", app: "claude-code" } }),
      over.busy
        ? member({ address: "t4", status: { state: "working", app: "claude-code" } })
        : {
            ...member({ address: "t4", status: { state: "done", app: "claude-code" } }),
            status_ms: RECENT,
          },
    ];
    // list() is the siblings; get() answers for the member too.
    a.list = async () => [{ address: "t4", cwd: ROOT }];
    return a;
  }

  it("asks again when the sibling goes quiet, acts, and says so in a note", async () => {
    const a = held();
    const t = timers();
    const notes: { terminal: string; handled?: string }[] = [];
    const g = golden(a, { timer: t });
    g.attach((terminal, what) => notes.push({ terminal, handled: what.handled }));
    const n = await g.next(member(), CLEAN_SCREEN);
    expect(n).toMatchObject({ action: "hold", rule: "sibling-active" });
    // Due when t4's ten quiet minutes end: eight minutes from now, and a second.
    expect(t.due.map((d) => d.ms)).toEqual([480_000 + 1_000]);
    expect(g.rechecking()).toEqual(["t9"]);

    a.list = async () => []; // t4 has gone quiet (here: gone)
    await fire(t);
    expect(a.calls).toEqual(["command t9 /clear", "command t9 /gsd-progress --next"]);
    expect(notes).toEqual([
      { terminal: "t9", handled: "advanced: /clear, then /gsd-progress --next" },
    ]);
    expect(t.due).toEqual([]);
  });

  it("polls a busy sibling every minute and stays quiet while the hold holds", async () => {
    const a = held({ busy: true });
    const t = timers();
    const notes: unknown[] = [];
    const g = golden(a, { timer: t });
    g.attach((_t, what) => notes.push(what));
    await g.next(member(), CLEAN_SCREEN);
    expect(t.due.map((d) => d.ms)).toEqual([RECHECK_POLL_MS]);
    await fire(t);
    expect(notes).toEqual([]);
    expect(a.calls).toEqual([]);
    expect(t.due.map((d) => d.ms)).toEqual([RECHECK_POLL_MS]);
  });

  it("presses nothing while halted, keeps asking, and drops it when closing", async () => {
    let paused = false;
    let closing = false;
    const a = held({ busy: true });
    const t = timers();
    const g = golden(a, { timer: t, halted: () => paused || closing, closing: () => closing });
    await g.next(member(), CLEAN_SCREEN);
    a.list = async () => []; // the sibling went quiet, but the shepherd is paused
    paused = true;
    await fire(t);
    expect(a.calls).toEqual([]);
    expect(t.due.map((d) => d.ms)).toEqual([RECHECK_POLL_MS]);
    closing = true;
    await fire(t);
    expect(a.calls).toEqual([]);
    expect(t.due).toEqual([]);
  });

  it("ends when the member moved on or is gone, on forget and on a new answer", async () => {
    const t = timers();
    let a = held({ busy: true });
    let g = golden(a, { timer: t });
    await g.next(member(), CLEAN_SCREEN);
    a.others[0] = member({ address: "t9", status: { state: "working", app: "claude-code" } });
    await fire(t);
    expect(t.due).toEqual([]);

    a = held({ busy: true });
    g = golden(a, { timer: t });
    await g.next(member(), CLEAN_SCREEN);
    a.others.shift(); // t9 gone: get() throws
    await fire(t);
    expect(t.due).toEqual([]);

    a = held({ busy: true });
    g = golden(a, { timer: t });
    await g.next(member(), CLEAN_SCREEN);
    g.forget("t9");
    expect(t.due).toEqual([]);

    await g.next(member(), CLEAN_SCREEN);
    expect(t.due).toHaveLength(1);
    a.list = async () => [];
    await g.next(member(), CLEAN_SCREEN); // its own done came first: that answer replaces it
    expect(t.due).toEqual([]);
  });

  it("an answer that is no longer the hold goes out without handled, to wake the agent", async () => {
    const a = held({ busy: true });
    const t = timers();
    const notes: { handled?: string; rule?: string }[] = [];
    const branch = { name: "main" };
    const g = golden(a, { timer: t, d: project(branch) });
    g.attach((_t, what) => notes.push({ handled: what.handled, rule: what.next?.rule }));
    await g.next(member(), CLEAN_SCREEN);
    branch.name = "feature"; // S4 now: the checkout moved
    a.list = async () => [];
    await fire(t);
    expect(a.calls).toEqual([]);
    expect(notes).toEqual([{ handled: undefined, rule: "branch-moved" }]);
    expect(t.due).toEqual([]);
  });

  it("a new answer for the member stops a re-check under way: no more keys, no note", async () => {
    const a = held({ busy: true });
    const t = timers();
    const notes: unknown[] = [];
    // The re-check's /clear hangs until we let it go: a new done arrives meanwhile.
    let letGo: () => void = () => undefined;
    let clearing = false;
    a.command = async (term, text) => {
      a.calls.push(`command ${term} ${text}`);
      if (text === "/clear" && !clearing) {
        clearing = true;
        await new Promise<void>((r) => (letGo = r));
        return { started: false };
      }
      return { started: true };
    };
    const g = golden(a, { timer: t });
    g.attach((_t, what) => notes.push(what));
    await g.next(member(), CLEAN_SCREEN);
    a.list = async () => [];
    const due = t.due.shift()!;
    due.fire();
    for (let i = 0; i < 50 && !clearing; i++) await new Promise((r) => setImmediate(r));
    expect(clearing).toBe(true);
    // The member's own done: its answer replaces the re-check (here it is still mid-/clear).
    const fresh = g.next(member(), CLEAN_SCREEN);
    letGo();
    await fresh;
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    // One /clear from the re-check, then the new answer's own /clear and command; the re-check
    // pressed nothing after its /clear, and said nothing.
    expect(a.calls.filter((c) => c === "command t9 /gsd-progress --next")).toHaveLength(1);
    expect(notes).toEqual([]);
  });
});

describe("golden mode, --triage", () => {
  /** A backend that answers `cls` and records the prompts it got. */
  function triage(cls: string | Error): TriageBackend & { prompts: string[] } {
    const prompts: string[] = [];
    return {
      name: "fake",
      prompts,
      complete: async (prompt) => {
        prompts.push(prompt);
        if (cls instanceof Error) throw cls;
        return {
          raw: JSON.stringify({ class: cls, confidence: 0.9, rationale: "because" }),
          by: "fake",
        };
      },
    };
  }

  it("a vetoed menu goes to the agent and the user, untouched", async () => {
    const a = acts();
    a.now = "Plan 03 adds a column to the users table.\n";
    const t = triage("prod_or_destructive");
    const n = await golden(a, { triage: t }).next(MENU, null);
    expect(a.calls).toEqual([]);
    expect(n).toMatchObject({
      action: "inbox",
      rule: "golden-veto",
      reason: "triage says prod_or_destructive: because",
      triage: { class: "prod_or_destructive", backend: "fake" },
    });
    expect(n?.handled).toBeUndefined();
    // The case it saw: the question and the screen, as shepherd's daemon built it.
    expect(t.prompts[0]).toContain(
      '"question": "answer: Which fruit? (Apple · Banana (Recommended))"',
    );
    expect(t.prompts[0]).toContain("Plan 03 adds a column");
  });

  it("a backend that hangs: the watcher giving up ends the wait, and nothing is pressed", async () => {
    let ended = false;
    const hung: TriageBackend = {
      name: "hung",
      complete: (_prompt, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            ended = true;
            reject(new Error("stopped"));
          });
        }),
    };
    const a = acts();
    const gaveUp = new AbortController();
    setTimeout(() => gaveUp.abort(), 50);
    const n = await golden(a, { triage: hung }).next(MENU, null, gaveUp.signal);
    expect(ended).toBe(true);
    expect(a.calls).toEqual([]);
    expect(n?.handled).toBeUndefined();
  });

  it("another class, a failure, or a discussion-area menu: answered as before", async () => {
    for (const backend of [triage("human_judgment"), triage(new Error("PCC quota"))]) {
      const a = acts();
      const n = await golden(a, { triage: backend }).next(MENU, null);
      expect(a.calls).toEqual(["answerMenu t9"]);
      expect(n?.handled).toBeDefined();
    }
    const failed = await golden(acts(), { triage: triage(new Error("PCC quota")) }).next(
      MENU,
      null,
    );
    expect(failed?.triage).toMatchObject({ error: expect.stringContaining("PCC quota") });

    // D13b: picking which areas to discuss acts on nothing; the backend is not asked.
    const t = triage("credentials");
    const areas = member({
      status: {
        state: "blocked",
        app: "claude-code",
        kind: "question",
        msg: "answer: Which areas do you want to discuss for Phase 2? (Auth · Layout)",
      },
    });
    const a = acts();
    await golden(a, { triage: t }).next(areas, null);
    expect(t.prompts).toEqual([]);
    expect(a.calls).toEqual(["answerMenu t9"]);
  });

  it("a vetoed reply is not sent", async () => {
    const a = acts();
    a.now = PROSE_SCREEN;
    const n = await golden(a, { triage: triage("credentials") }).next(member(), PROSE_SCREEN);
    expect(a.calls).toEqual([]);
    expect(n).toMatchObject({ action: "inbox", rule: "golden-veto" });
  });
});
