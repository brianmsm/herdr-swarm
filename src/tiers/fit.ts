/**
 * The arithmetic behind `data/tiers.json`: one ability score and one
 * relative cost per (model, effort) from benchmark results that each cover
 * a different subset of models, then tiers cut from the ability and shifted
 * by the cost. Pure functions: `sources.ts` feeds them, `build.ts` writes
 * what they return.
 */

/** One benchmark result of one model at one effort, as a source published it. */
export interface Observation {
  /** `modelKey` of the model's name. */
  model: string;
  /** `low`, `high`, `max`, ...; `unknown` when the source does not say (the model's default). */
  effort: string;
  /** Benchmark id, unique across sources. */
  bench: string;
  /** A share in 0..1; a result on any other scale never becomes an Observation. */
  score: number;
  /** US dollars for one task, when the source measured it. */
  cost?: number;
  /** Seconds for one task, when the source measured it. */
  latency?: number;
}

/** `model|effort`: what a tier is given to. */
export function unitKey(model: string, effort: string): string {
  return `${model}|${effort}`;
}

/** The efforts a source may append to a model name. */
export const EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "promax",
  "adaptive",
  "unknown",
]);

/**
 * One spelling for a model across sources: lower case, no vendor prefix
 * (`anthropic/`, `OpenAI: `), `.` and `_` as `-`, no trailing snapshot date.
 * `openai/gpt-6.2-astra`, `GPT-6.2 Astra` and `gpt-6.2-astra-2026-11-17`
 * all give `gpt-6-2-astra`.
 */
export function modelKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/^[^/:]*[/:]\s*/, "")
    .replace(/\(.*?\)/g, "")
    .trim()
    .replace(/[._\s]+/g, "-")
    .replace(/-(20\d\d-?\d\d-?\d\d|\d{4})$/, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Epoch's `Model version` (`gemini-4-neon_xhigh`) as a model name and an effort. */
export function splitEffort(version: string): { name: string; effort: string } {
  const at = version.lastIndexOf("_");
  const effort = at < 0 ? "" : version.slice(at + 1).toLowerCase();
  return EFFORTS.has(effort)
    ? { name: version.slice(0, at), effort }
    : { name: version, effort: "unknown" };
}

/** Log-odds of a share, clipped so a perfect or a zero score stays finite. */
export function logit(share: number): number {
  const p = Math.min(Math.max(share, 0.01), 0.99);
  return Math.log(p / (1 - p));
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const deviation = (xs: number[]): number => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** unit → bench → value. */
export type Table = Map<string, Map<string, number>>;

export interface FitOptions {
  /** A benchmark with fewer units is left out. */
  minUnits: number;
  /** A unit with fewer of the remaining benchmarks is left out. */
  minBenches: number;
  /**
   * true: each benchmark is standardised and gets its own loading on the
   * factor, and the factor has mean 0 and deviation 1 (ability). false:
   * every loading is 1 and values keep their unit, so the factor is an
   * average offset from each benchmark's mean (log cost).
   */
  scaled: boolean;
}

export interface Fit {
  /** unit → factor. */
  score: Map<string, number>;
  /** bench → how strongly it follows the factor; 1 throughout when not scaled. */
  loading: Map<string, number>;
  /** unit → bench → what the factor does not explain of that result. */
  residual: Table;
}

/**
 * One factor under a table with holes: `value[unit][bench] ≈ loading[bench]
 * × score[unit] + offset[bench]`, by alternating least squares over the
 * cells that exist. This is what lets a model tested on SWE-bench only be
 * compared with one tested on Terminal-Bench only: both are placed by the
 * models that took both.
 */
export function fitFactor(table: Table, opts: FitOptions): Fit {
  const count = new Map<string, number>();
  for (const row of table.values())
    for (const bench of row.keys()) count.set(bench, (count.get(bench) ?? 0) + 1);
  const cells: Table = new Map();
  for (const [unit, row] of table) {
    const kept = new Map([...row].filter(([bench]) => (count.get(bench) ?? 0) >= opts.minUnits));
    if (kept.size >= opts.minBenches) cells.set(unit, kept);
  }
  const benches = new Map<string, Array<[string, number]>>();
  for (const [unit, row] of cells)
    for (const [bench, value] of row) {
      const list = benches.get(bench) ?? [];
      list.push([unit, value]);
      benches.set(bench, list);
    }
  // Every benchmark on one scale first, so none dominates by its spread.
  for (const [bench, list] of benches) {
    const values = list.map(([, v]) => v);
    const m = mean(values);
    const d = opts.scaled ? deviation(values) || 1 : 1;
    for (const item of list) {
      item[1] = (item[1] - m) / d;
      cells.get(item[0])?.set(bench, item[1]);
    }
  }
  const score = new Map<string, number>();
  for (const [unit, row] of cells) score.set(unit, mean([...row.values()]));
  const loading = new Map<string, number>();
  const offset = new Map<string, number>();
  for (const bench of benches.keys()) {
    loading.set(bench, 1);
    offset.set(bench, 0);
  }
  for (let round = 0; round < 200; round++) {
    for (const [bench, list] of benches) {
      const xs = list.map(([unit]) => score.get(unit) ?? 0);
      const ys = list.map(([, v]) => v);
      const mx = mean(xs);
      const my = mean(ys);
      let slope = 1;
      if (opts.scaled) {
        const spread = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
        const cross = xs.reduce((a, x, i) => a + (x - mx) * ((ys[i] ?? 0) - my), 0);
        // A benchmark that runs against the factor is noise here, not a reversed scale.
        if (spread > 1e-9) slope = Math.max(cross / spread, 0.05);
      }
      loading.set(bench, slope);
      offset.set(bench, my - slope * mx);
    }
    for (const [unit, row] of cells) {
      let top = 0;
      let bottom = 0;
      for (const [bench, value] of row) {
        const a = loading.get(bench) ?? 1;
        top += a * (value - (offset.get(bench) ?? 0));
        bottom += a * a;
      }
      score.set(unit, top / bottom);
    }
    const all = [...score.values()];
    const m = mean(all);
    const d = opts.scaled ? deviation(all) || 1 : 1;
    for (const [unit, value] of score) score.set(unit, (value - m) / d);
  }
  const residual: Table = new Map();
  for (const [unit, row] of cells) {
    const out = new Map<string, number>();
    for (const [bench, value] of row)
      out.set(
        bench,
        value - (loading.get(bench) ?? 1) * (score.get(unit) ?? 0) - (offset.get(bench) ?? 0),
      );
    residual.set(unit, out);
  }
  return { score, loading, residual };
}

/**
 * Natural breaks (Jenks): the `k - 1` cuts of `values` that leave the least
 * variance inside the groups. Returns the lowest value of every group but
 * the last, highest group first, and the share of variance the groups
 * explain.
 */
export function naturalBreaks(
  values: number[],
  k: number,
): { bounds: number[]; explained: number } {
  const v = [...values].sort((a, b) => b - a);
  const n = v.length;
  if (k < 2 || n <= k) return { bounds: v.slice(0, Math.max(0, Math.min(k, n) - 1)), explained: 1 };
  const sum = [0];
  const squares = [0];
  for (const x of v) {
    sum.push((sum.at(-1) ?? 0) + x);
    squares.push((squares.at(-1) ?? 0) + x * x);
  }
  const within = (i: number, j: number): number => {
    const s = (sum[j] ?? 0) - (sum[i] ?? 0);
    return (squares[j] ?? 0) - (squares[i] ?? 0) - (s * s) / (j - i);
  };
  const best: number[][] = Array.from({ length: k + 1 }, () =>
    new Array<number>(n + 1).fill(Infinity),
  );
  const from: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(n + 1).fill(0));
  (best[0] as number[])[0] = 0;
  for (let groups = 1; groups <= k; groups++) {
    const row = best[groups] as number[];
    const before = best[groups - 1] as number[];
    for (let j = groups; j <= n; j++)
      for (let i = groups - 1; i < j; i++) {
        const total = (before[i] ?? Infinity) + within(i, j);
        if (total < (row[j] ?? Infinity)) {
          row[j] = total;
          (from[groups] as number[])[j] = i;
        }
      }
  }
  const starts: number[] = [];
  for (let groups = k, j = n; groups > 0; groups--) {
    j = (from[groups] as number[])[j] ?? 0;
    starts.push(j);
  }
  const cuts = starts.sort((a, b) => a - b).slice(1);
  return {
    bounds: cuts.map((i) => v[i - 1] ?? 0),
    explained: 1 - ((best[k] as number[])[n] ?? 0) / within(0, n),
  };
}

/** 1 for a value at or above the first bound, one more for each bound it is under. */
export function tierOf(value: number, bounds: number[]): number {
  return 1 + bounds.filter((bound) => value < bound).length;
}

/**
 * The ability a cost buys or loses. `logCost` is log10 of the cost against
 * the median, `width` the ability one tier spans, `perTenfold` the tiers a
 * tenfold difference is worth: at 0.5, a unit at a tenth of the median cost
 * counts as half a tier better than it tests.
 */
export function costShift(logCost: number, width: number, perTenfold: number): number {
  return -perTenfold * width * logCost;
}
