// Port of shepherd tests/test_space.py: WorkspaceModel, ActiveSibling and Rules. DaemonWiring,
// OptInChecks and ObserverRearm drive the daemon and the CLI, which are not ported.

import { describe, expect, it } from "vitest";

import { decide, HOLD, INBOX, questionExcerpt } from "../src/gsd/policy.ts";
import {
  BRANCH_LABEL,
  branchMoved,
  cachedRootOf,
  checkoutBranch,
  isHermes,
  spaceKey,
  Workspace,
} from "../src/gsd/space.ts";
import {
  GATE_HUMAN,
  GATE_NONE,
  makeStep,
  viewOf,
  type Gate,
  type TerminalView,
} from "../src/gsd/types.ts";
import { deps, fakeRunner, view } from "./gsd-helpers.ts";

const OPTED = { shepherd: "auto" };
const HERMES_ARGV = [
  "/Users/x/.hermes/hermes-agent/venv/bin/python",
  "/Users/x/.hermes/hermes-agent/hermes",
  "--profile",
  "default",
];

const msAgo = (seconds: number) => Math.trunc(Date.now() - seconds * 1000);

function term(
  address: string,
  o: {
    spaceName?: string;
    tab?: string;
    cwd?: string;
    state?: string | null;
    turn?: number;
    ago?: number;
    labels?: Record<string, string>;
    app?: string | null;
    argv?: string[];
    kind?: string | null;
    msg?: string | null;
  } = {},
): TerminalView {
  const spaceName = o.spaceName ?? "kit";
  const cwd = o.cwd ?? "/r";
  return view({
    address,
    space: spaceName,
    tab: o.tab ?? "orient",
    cwd,
    state: o.state === undefined ? "done" : o.state,
    turn: o.turn ?? 1,
    statusMs: msAgo(o.ago ?? 86400),
    labels: { "herdr.space": `sp-${spaceName}`, ...(o.labels ?? {}) },
    app: o.app === undefined ? "claude-code" : o.app,
    kind: o.kind ?? null,
    msg: o.msg ?? null,
    raw: { foreground: { argv: o.argv ?? ["claude"], cwd } },
  });
}

const wsOf = (...views: TerminalView[]) => new Workspace(views, (cwd) => cwd);

function step(gate: Gate = GATE_NONE) {
  return makeStep({
    workflow: "core",
    root: "/r",
    situation: "executing",
    gate,
    reason: "Phase 2 of 4",
    command: "/gsd-progress --next",
    phase: "2",
    fingerprint: "fp",
  });
}

describe("workspace model", () => {
  it("detects Hermes from argv", () => {
    expect(isHermes(term("t1", { app: null, state: null, argv: HERMES_ARGV }))).toBe(true);
    expect(isHermes(term("t2"))).toBe(false);
    expect(isHermes(term("t3", { argv: ["claude", "--resume", "hermes-notes"] }))).toBe(false);
  });

  it("groups by checkout and by space", () => {
    const a = term("t1", { tab: "orient" });
    const b = term("t2", { tab: "shell" });
    const c = term("t3", { spaceName: "other", cwd: "/elsewhere" });
    const ws = wsOf(a, b, c);
    expect(ws.onCheckout("/r", "t1").map((m) => m.address)).toEqual(["t2"]);
    expect(
      ws
        .inSpace(a)
        .map((m) => m.address)
        .sort(),
    ).toEqual(["t1", "t2"]);
    expect(new Set(ws.spaces().keys())).toEqual(new Set(["sp-kit", "sp-other"]));
  });

  it("the space key prefers herdr's id", () => {
    const v1 = term("t1", { spaceName: "dup" });
    const v2 = term("t2", { spaceName: "dup", labels: { "herdr.space": "sp-second" } });
    expect(spaceKey(v1)).not.toBe(spaceKey(v2));
  });

  it("watched spaces", () => {
    const ws = wsOf(term("t1", { labels: OPTED }), term("t2"), term("t3", { spaceName: "other" }));
    expect(ws.watchedSpaceKeys("shepherd", "auto")).toEqual(new Set(["sp-kit"]));
  });
});

describe("active sibling", () => {
  it("a working or blocked sibling is active now", () => {
    const me = term("t1", { labels: OPTED });
    for (const state of ["working", "blocked"]) {
      const act = wsOf(me, term("t2", { state, ago: 99999 })).activeSibling(me, "/r");
      expect(act).not.toBeNull();
      expect(act?.quietAt).toBeNull();
      expect(act?.why).toContain(state);
    }
  });

  it("a recent change is active until quiet", () => {
    const me = term("t1", { labels: OPTED });
    const now = Date.now();
    const act = wsOf(me, term("t2", { state: "done", ago: 120 })).activeSibling(me, "/r", {
      now,
      quietMs: 600_000,
    });
    expect(act).not.toBeNull();
    expect(Math.abs((act?.quietAt ?? 0) - (now + 480_000))).toBeLessThanOrEqual(2_000);
  });

  it("quiet siblings and other checkouts do not count", () => {
    const me = term("t1", { labels: OPTED });
    const ws = wsOf(
      me,
      term("t2", { state: "idle", ago: 3600 }),
      term("t3", { state: "working", cwd: "/r-wt" }),
      term("t4", { state: "working", app: null }), // plain shell
    );
    expect(ws.activeSibling(me, "/r", { quietMs: 600_000 })).toBeNull();
  });

  it("Hermes never counts as active", () => {
    const me = term("t1", { labels: OPTED });
    const h = term("t2", { app: null, state: null, argv: HERMES_ARGV, ago: 1 });
    expect(wsOf(me, h).activeSibling(me, "/r")).toBeNull();
    expect(wsOf(me, h).member("t2")?.driver).toBe(true);
  });
});

describe("rules", () => {
  it("a sibling holds the advance", () => {
    const d = decide(view(), step(), { sibling: "t2 is working on this checkout" });
    expect([d.action, d.rule]).toEqual([HOLD, "sibling-active"]);
  });

  it("a question is still triaged with a sibling", () => {
    const sep = "─".repeat(40);
    const screen = `Continue to plan 04?\n${sep}\n❯ \n${sep}\n`;
    const d = decide(view(), step(), { screenText: screen, sibling: "busy" });
    expect(d.rule).toBe("prose-question");
  });

  it("a moved branch goes to the inbox before gates", () => {
    const d = decide(view(), step(GATE_HUMAN), { branchMoved: "moved" });
    expect([d.action, d.rule]).toEqual([INBOX, "branch-moved"]);
  });

  it("branch pin", () => {
    const pinned = view({ labels: { ...OPTED, [BRANCH_LABEL]: "main" } });
    expect(branchMoved(pinned, "main")).toBeNull();
    expect(branchMoved(pinned, null)).toBeNull();
    expect(branchMoved(view({ labels: OPTED }), "feat/x")).toBeNull(); // opted in before pins
    expect(branchMoved(pinned, "feat/x")).toContain("feat/x");
  });

  it("question excerpt", () => {
    const sep = "─".repeat(40);
    const screen = `⏺ Done with plan 3.\n│ How should I clear it?\n❯ 1. Archive (Recommended)\n${sep}\n❯ \n${sep}\n`;
    expect(questionExcerpt(screen)).toBe("How should I clear it?");
    const menu = `Pick one:\n❯ 1. Archive (Recommended)\n  2. Resume\n${sep}\n❯ \n${sep}\n`;
    expect(questionExcerpt(menu)).toBe("1. Archive (Recommended)");
    expect(questionExcerpt("all done.\n")).toBeNull();
  });
});

// Not in the Python suite: the I/O edges of space.ts and the hc adapter.
describe("checkout and view adapters", () => {
  it("checkoutBranch asks git, and is null when git fails", async () => {
    const run = fakeRunner(() => ({ stdout: "feat/x\n" }));
    expect(await checkoutBranch("/r", deps({ run }))).toBe("feat/x");
    expect(run.calls[0]?.argv).toEqual(["git", "-C", "/r", "rev-parse", "--abbrev-ref", "HEAD"]);
    expect(await checkoutBranch("/r", deps({ run: fakeRunner(() => ({ code: 128 })) }))).toBeNull();
    expect(await checkoutBranch("/r", deps({ run: fakeRunner(() => new Error("x")) }))).toBeNull();
  });

  it("Workspace.create resolves each cwd once", async () => {
    const seen: string[] = [];
    const ws = await Workspace.create(
      [term("t1"), term("t2"), term("t3", { cwd: "/o" })],
      (cwd) => {
        seen.push(cwd);
        return `${cwd}-root`;
      },
    );
    expect(seen).toEqual(["/r", "/o"]);
    expect(ws.member("t3")?.root).toBe("/o-root");
  });

  it("viewOf reads hc's terminal info as TerminalView.from_hc does", () => {
    const v = viewOf({
      address: "t5",
      labels: { where: "kit / orient", "herdr.space": "sp-kit" },
      status: { state: "done", app: "claude-code", kind: null as unknown as string, msg: "ok" },
      foreground: { argv: ["/usr/bin/claude", "--yolo"], cwd: "/r/sub" },
      argv: ["ignored"],
      cwd: "/ignored",
      turn: 4,
      status_ms: 1234,
      title: "Plan",
    });
    expect(v).toMatchObject({
      address: "t5",
      space: "kit",
      tab: "orient",
      app: "claude-code",
      program: "claude",
      state: "done",
      kind: null,
      msg: "ok",
      title: "Plan",
      turn: 4,
      statusMs: 1234,
      cwd: "/r/sub",
      dangerous: true,
    });
    const bare = viewOf({ address: "t6", argv: ["bash"], cwd: "/x", status: null });
    expect(bare).toMatchObject({
      space: "?",
      tab: "?",
      app: null,
      state: null,
      program: "bash",
      cwd: "/x",
      turn: 0,
      statusMs: null,
      dangerous: false,
    });
  });
});

describe("cachedRootOf", () => {
  it("remembers a checkout, and asks again where there was none or the lookup failed", async () => {
    const answers: Record<string, (string | null | Error)[]> = {
      "/repo": ["/repo"],
      "/plain": [null, "/plain"],
      "/broken": [new Error("git is not there"), "/broken"],
    };
    const asked: string[] = [];
    const rootOf = cachedRootOf(deps(), (cwd) => {
      asked.push(cwd);
      const next = answers[cwd]!.shift();
      if (next === undefined) throw new Error(`asked again for ${cwd}`);
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    });
    expect(await rootOf("/repo")).toBe("/repo");
    expect(await rootOf("/repo")).toBe("/repo");
    expect(await rootOf("/plain")).toBeNull();
    expect(await rootOf("/plain")).toBe("/plain"); // after `git init`
    await expect(rootOf("/broken")).rejects.toThrow("git is not there");
    expect(await rootOf("/broken")).toBe("/broken");
    expect(asked).toEqual(["/repo", "/plain", "/plain", "/broken", "/broken"]);
  });
});
