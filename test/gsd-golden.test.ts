// src/gsd/golden.ts: golden mode acts on the GSD rules' suggestion, against a faked runner,
// file system and acts; nothing runs git, node or hc, and nothing is typed anywhere.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HcTerminal } from "../src/hc.ts";
import { Golden, type GoldenActs } from "../src/gsd/golden.ts";
import type { GsdDeps } from "../src/gsd/io.ts";
import { Caps } from "../src/gsd/next.ts";
import { CORE_MARKER } from "../src/gsd/resolver.ts";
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
    state: async () => "idle",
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
  opts: { caps?: Caps; halted?: () => boolean; d?: GsdDeps; self?: string } = {},
): Golden {
  return new Golden({
    caps: opts.caps ?? new Caps(),
    acts: a,
    halted: opts.halted ?? (() => false),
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
  });
});
