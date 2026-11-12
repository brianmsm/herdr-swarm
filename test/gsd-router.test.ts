// Port of shepherd tests/test_router.py, plus route() against a faked runner.

import { describe, expect, it } from "vitest";

import {
  fingerprint,
  normalizeCore,
  normalizePath,
  pathHelperDir,
  route,
} from "../src/gsd/router.ts";
import {
  GATE_APPROVAL,
  GATE_HUMAN,
  GATE_NONE,
  renderCommand,
  type GsdConfig,
} from "../src/gsd/types.ts";
import { deep, deps, fakeFs, fakeRunner, fixture } from "./gsd-helpers.ts";

const ROOT = "/tmp/demo";

const CFG: GsdConfig = {
  gsdTools: "/fake/gsd-core/bin/gsd-tools.cjs",
  gsdPathSkill: "/fake/skills/gsd-path",
  routerTimeoutMs: 1_000,
  siblingQuietMs: 600_000,
};

type Json = Record<string, unknown>;
const pathStatus = () => fixture("path-status-build-active.json");

describe("path normalize", () => {
  it("build active advances via router skill", () => {
    const step = normalizePath(ROOT, pathStatus());
    expect(step.gate).toBe(GATE_NONE);
    expect(step.skill).toBe("gsd-path");
    expect(step.situation).toBe("build/active");
    expect(renderCommand(step, "claude-code")).toBe("/gsd-path");
    expect(renderCommand(step, "codex")).toBe("$gsd-path");
  });

  it("never pastes handoff.next verbatim", () => {
    // handoff.next says "Invoke $gsd-path ..." even on Claude Code hosts.
    const step = normalizePath(ROOT, pathStatus());
    expect(renderCommand(step, "claude-code")).not.toContain("Invoke");
  });

  it("pending answers need the owner", () => {
    const s = deep(pathStatus());
    s.pending_answers = [{ id: "Q1" }];
    expect(normalizePath(ROOT, s).gate).toBe(GATE_HUMAN);
  });

  it("ship and roadmap are owner gates", () => {
    for (const phase of ["ship", "roadmap"]) {
      const s = deep(pathStatus());
      s.route = { action: "run-phase", phase, reason: "x" };
      (s.state as Json).phase = phase;
      expect(normalizePath(ROOT, s).gate, phase).toBe(GATE_APPROVAL);
    }
  });

  it("non run-phase actions need the owner", () => {
    for (const action of ["block", "resume-shipment", "resume-undo", "bind-initial"]) {
      const s = deep(pathStatus());
      s.route = { action, reason: "because" };
      const step = normalizePath(ROOT, s);
      expect(step.gate, action).toBe(GATE_HUMAN);
      expect(step.reason).toContain(action);
    }
  });

  it("fingerprint tracks progress", () => {
    const a = normalizePath(ROOT, pathStatus()).fingerprint;
    const s = deep(pathStatus());
    (s.git as Json).head = "different";
    expect(normalizePath(ROOT, s).fingerprint).not.toBe(a);
    expect(normalizePath(ROOT, deep(pathStatus())).fingerprint).toBe(a);
  });
});

describe("core normalize", () => {
  it("executing uses the recommended command", () => {
    const step = normalizeCore(ROOT, fixture("core-entry-executing.json"), "abc");
    expect(step.gate).toBe(GATE_NONE);
    expect(step.command).toBe("/gsd-progress --next");
    expect(step.phase).toBe("04");
  });

  it("verify-pending is human", () => {
    const step = normalizeCore(ROOT, fixture("core-entry-verify-pending.json"), "abc");
    expect(step.situation).toBe("verify-pending");
    expect(step.gate).toBe(GATE_HUMAN);
  });

  it("complete is approval", () => {
    const e = fixture("core-entry-executing.json");
    e.situation = "complete";
    expect(normalizeCore(ROOT, e).gate).toBe(GATE_APPROVAL);
  });

  it("every other situation is human", () => {
    for (const sit of [
      "no-project",
      "paused",
      "blocked",
      "verify-failed",
      "needs-first-phase",
      "idle-stranded",
      "unknown",
      "something-new",
    ]) {
      const e = fixture("core-entry-executing.json");
      e.situation = sit;
      expect(normalizeCore(ROOT, e).gate, sit).toBe(GATE_HUMAN);
    }
  });

  it("fingerprint includes head", () => {
    const e = fixture("core-entry-executing.json");
    expect(normalizeCore(ROOT, e, "a").fingerprint).not.toBe(
      normalizeCore(ROOT, e, "b").fingerprint,
    );
  });
});

describe("dispatch", () => {
  it("non-GSD is human, not an error", async () => {
    const step = await route(null, "none", CFG, deps());
    expect(step.workflow).toBe("none");
    expect(step.gate).toBe(GATE_HUMAN);
  });
});

// Not in the Python suite: fingerprints match shepherd's `_fp` byte for byte (values computed
// with shepherd's router on the same fixtures), and route() through the injected runner.
describe("parity with the Python fingerprints", () => {
  it("matches shepherd's router on the fixtures", () => {
    expect(normalizePath(ROOT, pathStatus()).fingerprint).toBe("dd1dcb64c6ddbc80");
    expect(normalizeCore(ROOT, fixture("core-entry-executing.json"), "abc").fingerprint).toBe(
      "e13d2c5a7550f85c",
    );
    expect(normalizeCore(ROOT, fixture("core-entry-verify-pending.json")).fingerprint).toBe(
      "cae9ac83f91dc61e",
    );
    expect(fingerprint("error", "boom é")).toBe("950359df1d005314");
  });
});

describe("route through the runner", () => {
  it("core: smart-entry, then HEAD for the fingerprint", async () => {
    const run = fakeRunner((argv) => {
      if (argv[0] === "node")
        return { stdout: JSON.stringify(fixture("core-entry-executing.json")) };
      if (argv.join(" ") === `git -C ${ROOT} rev-parse HEAD`) return { stdout: "abc\n" };
      return new Error(`unexpected: ${argv.join(" ")}`);
    });
    const step = await route(ROOT, "core", CFG, deps({ run }));
    expect(step.command).toBe("/gsd-progress --next");
    expect(step.fingerprint).toBe("e13d2c5a7550f85c");
    expect(run.calls.map((c) => c.argv)).toEqual([
      ["node", CFG.gsdTools, "smart-entry", "--json", "--cwd", ROOT],
      ["git", "-C", ROOT, "rev-parse", "HEAD"],
    ]);
    expect(run.calls[0]?.opts).toEqual({ cwd: ROOT, timeoutMs: 1_000 });
  });

  it("path: the skill's default runtime, or the scripts/ fallback", async () => {
    const run = fakeRunner(() => ({ stdout: JSON.stringify(pathStatus()) }));
    const fs = fakeFs([`${CFG.gsdPathSkill}/scripts/pipeline_state.py`]);
    const step = await route(ROOT, "path", CFG, deps({ run, fs }));
    expect(step.skill).toBe("gsd-path");
    expect(run.calls[0]?.argv).toEqual([
      "python3",
      "-B",
      `${CFG.gsdPathSkill}/scripts/pipeline_state.py`,
      "status",
      "--repo",
      ROOT,
    ]);
    const run2 = fakeRunner(() => ({ stdout: JSON.stringify(pathStatus()) }));
    await route(ROOT, "path", CFG, deps({ run: run2 }));
    expect(run2.calls[0]?.argv[2]).toBe(`${CFG.gsdPathSkill}/scripts/scripts/pipeline_state.py`);
  });

  it("path: a declared runtime is chosen by the repo's selector, a legacy one by its folder", async () => {
    const run = fakeRunner(() => ({ stdout: "noise\n/opt/runtime\n" }));
    const fs = fakeFs([`${ROOT}/.gsd-path/runtime.json`]);
    expect(await pathHelperDir(ROOT, CFG, deps({ run, fs }))).toBe("/opt/runtime");
    expect(run.calls[0]?.argv).toEqual([
      "python3",
      "-B",
      `${ROOT}/.gsd-path/status_runtime.py`,
      "--repo",
      ROOT,
      "--runtime-path",
    ]);
    const legacy = fakeFs([], [`${ROOT}/.gsd-path/runtime`]);
    expect(await pathHelperDir(ROOT, CFG, deps({ fs: legacy }))).toBe(`${ROOT}/.gsd-path/runtime`);
  });

  it("a router failure is a human item with the error", async () => {
    const run = fakeRunner(() => ({ code: 2, stderr: "  boom  \n" }));
    const step = await route(ROOT, "core", CFG, deps({ run }));
    expect(step.situation).toBe("router-error");
    expect(step.gate).toBe(GATE_HUMAN);
    expect(step.reason).toBe("router failed: exit 2: boom");
    expect(step.fingerprint).toBe(fingerprint("error", "exit 2: boom"));
    const failed = fakeRunner(() => ({ code: 1 }));
    const fs = fakeFs([`${ROOT}/.gsd-path/runtime.json`]);
    const p = await route(ROOT, "path", CFG, deps({ run: failed, fs }));
    expect(p.reason).toBe("router failed: runtime selection failed: ");
  });
});
