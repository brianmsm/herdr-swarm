// src/gsd/next.ts: the suggestion a --gsd shepherd's done event carries, against a faked
// runner and file system; nothing runs git, node or python3.

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HcTerminal } from "../src/hc.ts";
import { HOUR_MS, type SendRecord } from "../src/gsd/history.ts";
import type { GsdDeps } from "../src/gsd/io.ts";
import { Caps, CAP_RULES, nextFor, wantsClear } from "../src/gsd/next.ts";
import { CORE_MARKER, PATH_MARKER } from "../src/gsd/resolver.ts";
import { GATE_NONE, makeStep, type GsdConfig, type Workflow } from "../src/gsd/types.ts";
import { deps, fakeFs, fakeRunner, fixture, view } from "./gsd-helpers.ts";

const ROOT = "/tmp/demo";
const NOW = 1_800_000_000_000;

const CFG: GsdConfig = {
  gsdTools: "/fake/gsd-core/bin/gsd-tools.cjs",
  gsdPathSkill: "/fake/skills/gsd-path",
  routerTimeoutMs: 1_000,
  siblingQuietMs: 600_000,
};

const CLEAN_SCREEN =
  "⏺ Plan 03 complete. All tests pass.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on\n";
const QUESTION_SCREEN =
  "⏺ Plan 03 complete.\n\nWant me to continue with plan 04?\n\n────────\n❯ \n────────\n";

/** A done Claude Code terminal working in `cwd`. */
function terminal(over: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: "t9",
    cwd: ROOT,
    status: { state: "done", app: "claude-code" },
    labels: {},
    turn: 3,
    ...over,
  };
}

/**
 * Deps for a repo at ROOT with `workflow`'s marker: git answers the toplevel and
 * HEAD, `node` (GSD Core) the entry, `python3` (GSD Path) the status.
 */
function project(
  workflow: Workflow,
  entry: Record<string, unknown> = fixture("core-entry-executing.json"),
  status: Record<string, unknown> = fixture("path-status-build-active.json"),
): GsdDeps {
  const files =
    workflow === "core"
      ? [join(ROOT, CORE_MARKER)]
      : workflow === "path"
        ? [join(ROOT, PATH_MARKER), join(CFG.gsdPathSkill, "scripts", "pipeline_state.py")]
        : [];
  const run = fakeRunner((argv) => {
    if (argv[0] === "git" && argv.includes("--show-toplevel")) return { stdout: `${ROOT}\n` };
    if (argv[0] === "git" && argv.at(-1) === "HEAD") return { stdout: "abc123\n" };
    if (argv[0] === "node") return { stdout: JSON.stringify(entry) };
    if (argv[0] === "python3") return { stdout: JSON.stringify(status) };
    return new Error(`unexpected ${argv.join(" ")}`);
  });
  return deps({ run, fs: fakeFs(files) });
}

function sent(over: Partial<SendRecord> = {}): SendRecord {
  return {
    kind: "sent",
    confirmed: true,
    ts: NOW - 60_000,
    root: ROOT,
    fingerprintBefore: "f",
    phase: "04",
    ...over,
  };
}

async function next(
  d: GsdDeps,
  caps = new Caps(),
  info: HcTerminal = terminal(),
  screenText: string | null = CLEAN_SCREEN,
) {
  return nextFor(info, { screenText, caps, cfg: CFG, deps: d, now: NOW });
}

describe("nextFor", () => {
  it("is null outside a GSD project", async () => {
    expect(await next(project("none"))).toBeNull();
    // Not in git and no marker up to the home directory.
    const loose = deps({ run: fakeRunner(() => ({ code: 128 })), fs: fakeFs() });
    expect(await next(loose, new Caps(), terminal({ cwd: "/home/u/scratch" }))).toBeNull();
    expect(await next(loose, new Caps(), terminal({ cwd: "" }))).toBeNull();
  });

  it("is null for a terminal that is not done or runs an agent the rules do not know", async () => {
    const d = deps(); // runs nothing: any call fails the test
    for (const status of [
      { state: "working", app: "claude-code" },
      { state: "blocked", app: "claude-code", kind: "question" },
      { state: "done", app: "probe" },
      { state: "done", app: "constructor" },
      { state: "done" },
      null,
    ]) {
      expect(await next(d, new Caps(), terminal({ status })), JSON.stringify(status)).toBeNull();
    }
  });

  it("suggests the GSD Core command on a clean done", async () => {
    const d = project("core");
    const n = await next(d);
    expect(n).toMatchObject({
      workflow: "core",
      root: ROOT,
      phase: "04",
      situation: "executing",
      action: "advance",
      rule: "advance",
      reason: "Phase 4 of 7 · 0% · executing",
      command: "/gsd-progress --next",
    });
    expect(n!.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    // No send recorded yet: no baseline, no clear.
    expect(n!.clear).toBeUndefined();
    // The routers ran in the root, under the configured timeout.
    const calls = (d.run as ReturnType<typeof fakeRunner>).calls;
    expect(calls.map((c) => c.argv[0])).toEqual(["git", "node", "git"]);
    expect(calls[1]!.argv).toEqual(["node", CFG.gsdTools, "smart-entry", "--json", "--cwd", ROOT]);
  });

  it("suggests the GSD Path router skill with the agent's prefix", async () => {
    const n = await next(project("path"));
    expect(n).toMatchObject({ workflow: "path", phase: "build", action: "advance" });
    expect(n!.command).toBe("/gsd-path");
    const codex = await next(
      project("path"),
      new Caps(),
      terminal({ status: { state: "done", app: "codex" } }),
    );
    expect(codex!.command).toBe("$gsd-path");
  });

  it("sends a gate to the person, with the command it would take", async () => {
    const n = await next(project("core", fixture("core-entry-verify-pending.json")));
    expect(n).toMatchObject({
      action: "inbox",
      rule: "gate-human",
      command: "/gsd-progress --next",
    });
    expect(n!.clear).toBeUndefined();
  });

  it("triages a turn that ended with a question, and carries a typed input on an advance", async () => {
    const asked = await next(project("core"), new Caps(), terminal(), QUESTION_SCREEN);
    expect(asked).toMatchObject({ action: "triage", rule: "prose-question" });
    expect(asked!.command).toBeUndefined();
    // Claude Code's input box, between two rules of at least ten.
    const rule = "─".repeat(20);
    const typed = `⏺ Plan 03 complete.\n\n${rule}\n❯ half a thought\n${rule}\n`;
    const typedNext = await next(project("core"), new Caps(), terminal(), typed);
    expect(typedNext).toMatchObject({
      action: "advance",
      command: "/gsd-progress --next",
      input: "half a thought",
    });
    // Without a screen nothing is read from it.
    expect(await next(project("core"), new Caps(), terminal(), null)).toMatchObject({
      action: "advance",
    });
  });

  it("stalls after two advances that left the fingerprint as it was", async () => {
    const fp = (await next(project("core")))!.fingerprint!;
    const caps = new Caps();
    caps.record(sent({ fingerprintBefore: fp }), NOW);
    expect(await next(project("core"), caps)).toMatchObject({ action: "advance" });
    caps.record(sent({ fingerprintBefore: fp }), NOW);
    const n = await next(project("core"), caps);
    expect(n).toMatchObject({ action: "inbox", rule: "stall" });
    expect(n!.command).toBeUndefined();
    expect(n!.clear).toBeUndefined();
    expect(CAP_RULES.has(n!.rule)).toBe(true);
  });

  it("holds at 6 advances an hour for the repo and 20 overall", async () => {
    const caps = new Caps();
    for (let i = 0; i < 5; i++) caps.record(sent({ fingerprintBefore: `f${i}` }), NOW);
    expect(await next(project("core"), caps)).toMatchObject({ action: "advance" });
    caps.record(sent({ fingerprintBefore: "f5" }), NOW);
    const repo = await next(project("core"), caps);
    expect(repo).toMatchObject({ action: "hold", rule: "rate-repo" });
    expect(repo!.command).toBeUndefined();

    const global = new Caps();
    for (let i = 0; i < 20; i++) {
      global.record(sent({ root: `/tmp/other-${i % 4}`, fingerprintBefore: `g${i}` }), NOW);
    }
    expect(await next(project("core"), global)).toMatchObject({
      action: "hold",
      rule: "rate-global",
    });
    // An hour later the limits are clear again.
    expect(
      await nextFor(terminal(), {
        screenText: CLEAN_SCREEN,
        caps: global,
        cfg: CFG,
        deps: project("core"),
        now: NOW + HOUR_MS,
      }),
    ).toMatchObject({ action: "advance" });
  });

  it("clears on a GSD Core phase change once there is a baseline", async () => {
    const caps = new Caps();
    caps.record(sent({ phase: "03" }), NOW);
    expect(await next(project("core"), caps)).toMatchObject({
      action: "advance",
      clear: "/clear",
    });
    const codex = await next(
      project("core"),
      caps,
      terminal({ status: { state: "done", app: "codex" } }),
    );
    expect(codex!.clear).toBe("/new");

    const same = new Caps();
    same.record(sent({ phase: "04" }), NOW);
    expect((await next(project("core"), same))!.clear).toBeUndefined();
    // Only an advance clears.
    const gate = await next(project("core", fixture("core-entry-verify-pending.json")), caps);
    expect(gate!.clear).toBeUndefined();
  });

  it("clears GSD Path by the terminal's shepherd.path_clear arm", async () => {
    const caps = new Caps();
    caps.record(sent({ phase: "plan" }), NOW);
    const arm = async (value?: string) =>
      (await next(
        project("path"),
        caps,
        terminal({ labels: value === undefined ? {} : { "shepherd.path_clear": value } }),
      ))!.clear;
    expect(await arm()).toBeUndefined();
    expect(await arm("A")).toBeUndefined();
    expect(await arm("b")).toBe("/clear");
    expect(await arm("C")).toBe("/clear");

    const samePhase = new Caps();
    samePhase.record(sent({ phase: "build" }), NOW);
    const b = await next(
      project("path"),
      samePhase,
      terminal({ labels: { "shepherd.path_clear": "B" } }),
    );
    expect(b!.clear).toBeUndefined();
  });

  it("reads a router failure as a gate", async () => {
    const d = project("core");
    const failing: GsdDeps = {
      ...d,
      run: async (argv, opts) =>
        argv[0] === "node" ? { code: 1, stdout: "", stderr: "boom" } : d.run(argv, opts),
    };
    const n = await next(failing);
    expect(n).toMatchObject({ action: "inbox", rule: "gate-human", situation: "router-error" });
    expect(n!.reason).toContain("boom");
  });
});

describe("wantsClear", () => {
  const step = (workflow: "core" | "path", phase: string | null) =>
    makeStep({ workflow, root: ROOT, situation: "s", gate: GATE_NONE, reason: "", phase });

  it("never clears without a baseline", () => {
    expect(wantsClear(step("core", "2"), view(), null, 3)).toBe(false);
    expect(wantsClear(step("core", "2"), view(), "1", 0)).toBe(false);
  });

  it("golden mode clears before every command", () => {
    expect(wantsClear(step("core", "1"), view(), null, 0, true)).toBe(true);
  });

  it("core clears on a phase change", () => {
    expect(wantsClear(step("core", "2"), view(), "1", 1)).toBe(true);
    expect(wantsClear(step("core", "1"), view(), "1", 1)).toBe(false);
  });

  it("path follows the arm: A never, B on a phase change, C always", () => {
    const labelled = (arm: string) => view({ labels: { "shepherd.path_clear": arm } });
    expect(wantsClear(step("path", "2"), view(), "1", 1)).toBe(false);
    expect(wantsClear(step("path", "2"), labelled("A"), "1", 1)).toBe(false);
    expect(wantsClear(step("path", "2"), labelled("B"), "1", 1)).toBe(true);
    expect(wantsClear(step("path", "1"), labelled("B"), "1", 1)).toBe(false);
    expect(wantsClear(step("path", "1"), labelled("c"), "1", 1)).toBe(true);
    expect(wantsClear(step("path", "1"), labelled("z"), "1", 1)).toBe(false);
  });
});

describe("Caps", () => {
  it("counts only confirmed sends", () => {
    const caps = new Caps();
    caps.record(sent({ fingerprintBefore: "a", phase: "1" }), NOW);
    caps.record(sent({ confirmed: false, fingerprintBefore: "b" }), NOW);
    caps.record(sent({ kind: "act_inbox", fingerprintBefore: "c" }), NOW);
    caps.record(sent({ root: "/other", fingerprintBefore: "z" }), NOW);
    const mem = caps.memory(ROOT, NOW);
    expect(mem.history).toEqual({
      recentAdvanceFingerprints: ["a"],
      advancesLastHourRepo: 1,
      advancesLastHourGlobal: 2,
    });
    expect(mem.lastPhase).toBe("1");
    expect(mem.sendsForRoot).toBe(1);
  });

  it("drops what is older than an hour except the newest few of each root", () => {
    const caps = new Caps();
    const old = NOW - 2 * HOUR_MS;
    for (let i = 0; i < 7; i++) caps.record(sent({ ts: old + i, fingerprintBefore: `o${i}` }), old);
    caps.record(sent({ root: "/other", ts: old, fingerprintBefore: "x" }), old);
    expect(caps.all()).toHaveLength(8);

    const mem = caps.memory(ROOT, NOW);
    // The stall guard and the clear baseline still see the root; the rate limits see nothing.
    expect(mem.history.recentAdvanceFingerprints).toEqual(["o2", "o3", "o4", "o5", "o6"]);
    expect(mem.history.advancesLastHourRepo).toBe(0);
    expect(mem.history.advancesLastHourGlobal).toBe(0);
    expect(mem.sendsForRoot).toBe(5);
    expect(caps.all().map((r) => r.fingerprintBefore)).toEqual(["o2", "o3", "o4", "o5", "o6", "x"]);

    // Recent records are all kept, however many.
    for (let i = 0; i < 9; i++) caps.record(sent({ ts: NOW, fingerprintBefore: `n${i}` }), NOW);
    expect(caps.all().filter((r) => r.root === ROOT)).toHaveLength(9);
    expect(caps.memory(ROOT, NOW).history.advancesLastHourRepo).toBe(9);
  });

  it("keeps copies, not the caller's records", () => {
    const caps = new Caps();
    const rec = sent();
    caps.record(rec, NOW);
    rec.root = "/elsewhere";
    expect(caps.all()[0]!.root).toBe(ROOT);
  });
});
