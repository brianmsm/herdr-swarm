/**
 * Per-repo action history from the record of past sends: the input of the
 * stall guard, the rate limits and clear-on-phase-change.
 */

import type { History } from "./policy.ts";

export const HOUR_MS = 3_600_000;

/** One logged action; only confirmed `sent` records count. */
export interface SendRecord {
  kind?: string;
  confirmed?: boolean;
  /** Epoch ms. */
  ts?: number;
  root?: string | null;
  /** The step's fingerprint before the send. */
  fingerprintBefore?: string | null;
  phase?: string | null;
}

export interface RepoMemory {
  history: History;
  /** Phase of the last confirmed send for this root. */
  lastPhase: string | null;
  sendsForRoot: number;
}

export interface ForRootOptions {
  /** Epoch ms; defaults to `Date.now()`. */
  now?: number;
  /** How many fingerprints to keep, newest last. */
  keep?: number;
}

/** Scan the records for confirmed sends. O(records). */
export function forRoot(
  records: Iterable<SendRecord>,
  root: string | null,
  opts: ForRootOptions = {},
): RepoMemory {
  const now = opts.now || Date.now();
  const keep = opts.keep ?? 5;
  const fps: (string | null)[] = [];
  let repoHour = 0;
  let globalHour = 0;
  let lastPhase: string | null = null;
  let count = 0;
  for (const rec of records) {
    if (rec.kind !== "sent" || !rec.confirmed) continue;
    const recent = now - Number(rec.ts ?? 0) <= HOUR_MS;
    globalHour += Number(recent);
    if (root && rec.root === root) {
      count += 1;
      repoHour += Number(recent);
      fps.push(rec.fingerprintBefore ?? null);
      lastPhase = rec.phase ?? null;
    }
  }
  return {
    history: {
      recentAdvanceFingerprints: fps.slice(-keep),
      advancesLastHourRepo: repoHour,
      advancesLastHourGlobal: globalHour,
    },
    lastPhase,
    sendsForRoot: count,
  };
}
