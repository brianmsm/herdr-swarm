// Port of shepherd tests/test_state.py HistoryTests: the records are passed in, there is no
// ledger file.

import { describe, expect, it } from "vitest";

import { forRoot, HOUR_MS, type SendRecord } from "../src/gsd/history.ts";
import { decide } from "../src/gsd/policy.ts";
import { GATE_NONE, makeStep } from "../src/gsd/types.ts";
import { view } from "./gsd-helpers.ts";

describe("history", () => {
  it("counts only confirmed sends", () => {
    const now = Date.now();
    const lg: SendRecord[] = [
      { kind: "sent", ts: now, root: "/r", confirmed: true, fingerprintBefore: "a", phase: "1" },
      { kind: "sent", ts: now, root: "/r", confirmed: true, fingerprintBefore: "b", phase: "2" },
      {
        kind: "act_inbox",
        ts: now,
        root: "/r",
        confirmed: false,
        fingerprintBefore: "c",
        phase: "3",
      },
      {
        kind: "sent",
        ts: now,
        root: "/other",
        confirmed: true,
        fingerprintBefore: "z",
        phase: "9",
      },
    ];
    const mem = forRoot(lg, "/r", { now: now + 1_000 });
    expect(mem.history.recentAdvanceFingerprints).toEqual(["a", "b"]);
    expect(mem.lastPhase).toBe("2");
    expect(mem.sendsForRoot).toBe(2);
    expect(mem.history.advancesLastHourRepo).toBe(2);
    expect(mem.history.advancesLastHourGlobal).toBe(3);
    expect(forRoot(lg, "/r", { now: now + 2 * HOUR_MS }).history.advancesLastHourRepo).toBe(0);
  });

  it("a stall from real records", () => {
    const lg: SendRecord[] = Array.from({ length: 2 }, () => ({
      kind: "sent",
      ts: Date.now(),
      root: "/r",
      confirmed: true,
      fingerprintBefore: "same",
      phase: "1",
    }));
    const mem = forRoot(lg, "/r");
    const st = makeStep({
      workflow: "core",
      root: "/r",
      situation: "executing",
      gate: GATE_NONE,
      reason: "",
      command: "/x",
      fingerprint: "same",
    });
    expect(decide(view(), st, { history: mem.history }).rule).toBe("stall");
  });

  // Not in the Python suite: only the newest `keep` fingerprints are kept.
  it("keeps the newest fingerprints", () => {
    const lg: SendRecord[] = ["1", "2", "3", "4", "5", "6", "7"].map((f) => ({
      kind: "sent",
      ts: 0,
      root: "/r",
      confirmed: true,
      fingerprintBefore: f,
    }));
    const mem = forRoot(lg, "/r", { now: 10 * HOUR_MS });
    expect(mem.history.recentAdvanceFingerprints).toEqual(["3", "4", "5", "6", "7"]);
    expect(mem.history.advancesLastHourRepo).toBe(0);
    expect(forRoot(lg, "/r", { keep: 2 }).history.recentAdvanceFingerprints).toEqual(["6", "7"]);
  });
});
