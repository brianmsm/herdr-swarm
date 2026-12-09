import { describe, expect, it } from "vitest";

import { buildEntries } from "../src/tiers/build.ts";
import {
  costShift,
  fitFactor,
  modelKey,
  naturalBreaks,
  splitEffort,
  tierOf,
  type Observation,
  type Table,
} from "../src/tiers/fit.ts";
import { parseCsv, parseEpoch, parseVals } from "../src/tiers/sources.ts";

describe("model names", () => {
  it("gives one key for the spellings the sources use", () => {
    for (const name of [
      "openai/gpt-6.2-astra",
      "GPT-6.2 Astra",
      "gpt-6.2-astra-2026-11-17",
      "OpenAI: GPT-6.2 Astra (High)",
    ])
      expect(modelKey(name)).toBe("gpt-6-2-astra");
    expect(modelKey("meta/muse_spark_1_2")).toBe("muse-spark-1-2");
    expect(modelKey("deepseek-v4-flash-0731")).toBe("deepseek-v4-flash");
  });

  it("splits an effort off an Epoch model version, and only an effort", () => {
    expect(splitEffort("gemini-4-neon_xhigh")).toEqual({ name: "gemini-4-neon", effort: "xhigh" });
    expect(splitEffort("muse_spark_1_2")).toEqual({ name: "muse_spark_1_2", effort: "unknown" });
    expect(splitEffort("Inkling")).toEqual({ name: "Inkling", effort: "unknown" });
  });
});

describe("fitFactor", () => {
  it("orders units that never took the same benchmark", () => {
    // Ten units of rising strength; a covers the weak half, b the strong half,
    // and only two units in the middle took both.
    const table: Table = new Map();
    for (let i = 0; i < 10; i++) {
      const row = new Map<string, number>();
      if (i <= 5) row.set("a", i);
      if (i >= 4) row.set("b", i * 2 + 7);
      row.set("c", i + (i % 2 ? 0.2 : -0.2));
      table.set(`u${i}`, row);
    }
    const fit = fitFactor(table, { minUnits: 3, minBenches: 2, scaled: true });
    const order = [...fit.score].sort((x, y) => x[1] - y[1]).map(([unit]) => unit);
    expect(order).toEqual(Array.from({ length: 10 }, (_, i) => `u${i}`));
  });

  it("keeps the unit of an unscaled table: a tenfold cost is 1 apart", () => {
    const table: Table = new Map();
    for (let i = 0; i < 6; i++)
      table.set(
        `u${i}`,
        new Map([
          ["a", i],
          ["b", i + 2],
        ]),
      );
    const fit = fitFactor(table, { minUnits: 3, minBenches: 2, scaled: false });
    expect((fit.score.get("u5") ?? 0) - (fit.score.get("u4") ?? 0)).toBeCloseTo(1, 6);
  });

  it("leaves out a benchmark with too few units and a unit with too few benchmarks", () => {
    const table: Table = new Map([
      [
        "u0",
        new Map([
          ["a", 1],
          ["b", 1],
        ]),
      ],
      [
        "u1",
        new Map([
          ["a", 2],
          ["b", 2],
        ]),
      ],
      [
        "u2",
        new Map([
          ["a", 3],
          ["b", 3],
          ["rare", 9],
        ]),
      ],
      ["u3", new Map([["a", 4]])],
    ]);
    const fit = fitFactor(table, { minUnits: 2, minBenches: 2, scaled: true });
    expect([...fit.score.keys()]).toEqual(["u0", "u1", "u2"]);
    expect(fit.loading.has("rare")).toBe(false);
  });
});

describe("tiers", () => {
  it("cuts at the gaps", () => {
    const { bounds, explained } = naturalBreaks([9, 1, 5.1, 8.8, 5, 1.2, 9.1], 3);
    expect(bounds).toEqual([8.8, 5]);
    expect(explained).toBeGreaterThan(0.99);
    expect([9, 8.8, 8.7, 5, 4.9, 0].map((v) => tierOf(v, bounds))).toEqual([1, 1, 2, 2, 3, 3]);
  });

  it("counts a tenth of the cost as half a tier", () => {
    expect(costShift(-1, 0.8, 0.5)).toBeCloseTo(0.4);
    expect(costShift(1, 0.8, 0.5)).toBeCloseTo(-0.4);
  });

  it("moves a cheap unit up a tier and a dear one down", () => {
    const observations: Observation[] = [];
    const released = new Map<string, string>();
    const names = new Map<string, string>();
    // Three clusters of strength; within each, cost is flat but for two units.
    for (let i = 0; i < 30; i++) {
      const model = `m${i}`;
      const strength = [0.85, 0.55, 0.2][Math.floor(i / 10)] ?? 0;
      released.set(model, "2026-06-01");
      names.set(model, model.toUpperCase());
      for (let b = 0; b < 5; b++) {
        // m10 is the best of the middle cluster, m9 the worst of the top one.
        const score = strength + (i === 10 ? 0.06 : i === 9 ? -0.06 : (i % 10) * 0.002) + b * 0.01;
        const cost = i === 10 ? 0.01 : i === 9 ? 100 : 1;
        observations.push({ model, effort: "high", bench: `b${b}`, score, cost: cost * (b + 1) });
      }
    }
    released.set("old", "2024-01-01");
    for (let b = 0; b < 5; b++)
      observations.push({ model: "old", effort: "high", bench: `b${b}`, score: 0.5 });
    const { entries } = buildEntries(observations, released, names, {
      since: "2026-01-01",
      tiers: 3,
      perTenfold: 0.5,
    });
    const of = (model: string) => entries.find((e) => e.model === model);
    expect(entries).toHaveLength(30);
    expect(of("old")).toBeUndefined();
    expect(of("m10")).toMatchObject({ abilityTier: 2, tier: 1, name: "M10", cost: 0.01 });
    expect(of("m9")).toMatchObject({ abilityTier: 1, tier: 2 });
    expect(of("m15")).toMatchObject({ abilityTier: 2, tier: 2, cost: 1, benchmarks: 5 });
  });
});

describe("sources", () => {
  it("reads quoted CSV fields", () => {
    expect(parseCsv('a,b\r\n"x, ""y""","line\nbreak"\n\n1,2\n')).toEqual([
      { a: 'x, "y"', b: "line\nbreak" },
      { a: "1", b: "2" },
    ]);
  });

  it("takes the best row of a model and effort from an Epoch file, with its cost", () => {
    const csv = [
      "Model version,Agent,Accuracy mean,Release date,Cost per task",
      "gpt-6.2-astra_max,Codex,0.61,2026-11-17,4.5",
      "gpt-6.2-astra_max,Other,0.70,2026-11-17,9",
      "gpt-6.2-astra_low,Codex,0.40,2026-11-17,",
      ",Codex,0.9,2026-11-17,1",
    ].join("\n");
    const loaded = parseEpoch("epoch:t", csv);
    expect(loaded.observations).toEqual([
      { model: "gpt-6-2-astra", effort: "max", bench: "epoch:t", score: 0.7, cost: 9 },
      { model: "gpt-6-2-astra", effort: "low", bench: "epoch:t", score: 0.4 },
    ]);
    expect(loaded.released.get("gpt-6-2-astra")).toBe("2026-11-17");
  });

  it("reads percentages as shares and skips a file that is neither", () => {
    expect(
      parseEpoch("p", "Model version,Score\na_high,55\nb_high,90").observations[0]?.score,
    ).toBe(0.55);
    expect(parseEpoch("elo", "Model version,Score\na_high,1510\nb_high,1320").observations).toEqual(
      [],
    );
    expect(parseEpoch("none", "Model version,Minutes\na_high,5").observations).toEqual([]);
  });

  it("reads the results out of a Vals page's island props", () => {
    const tag = (n: unknown): unknown =>
      Array.isArray(n)
        ? [1, n.map(tag)]
        : n && typeof n === "object"
          ? [0, Object.fromEntries(Object.entries(n).map(([k, v]) => [k, tag(v)]))]
          : [0, n];
    const props = (
      tag({
        title: "accuracy table",
        tasks: {
          overall: {
            "openai/gpt-6.2-sol": {
              accuracy: 60.5,
              cost_per_test: 1.1,
              latency: 1400,
              reasoning_effort: "Max",
            },
            "anthropic/claude-opus-5-5": {
              accuracy: 65,
              cost_per_test: null,
              compute_effort: "0.99",
            },
            "x/broken": { latency: 3 },
          },
        },
      }) as [number, unknown]
    )[1];
    const html = `<astro-island props="{&quot;a&quot;:[0,1]}"></astro-island><astro-island props="${JSON.stringify(
      props,
    ).replace(/"/g, "&quot;")}"></astro-island>`;
    expect(parseVals("tb", html).observations).toEqual([
      {
        model: "gpt-6-2-sol",
        effort: "max",
        bench: "vals:tb",
        score: 0.605,
        cost: 1.1,
        latency: 1400,
      },
      { model: "claude-opus-5-5", effort: "unknown", bench: "vals:tb", score: 0.65 },
    ]);
    expect(parseVals("tb", "<p>no table</p>").observations).toEqual([]);
  });
});
