/**
 * The benchmark sources behind `data/tiers.json`: where each is fetched
 * from and how its files become `Observation`s. A source is kept whole in
 * the cache directory, so a build can run again without the network
 * (`--offline`) and a parser can be tested on a saved file.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { EFFORTS, modelKey, splitEffort, type Observation } from "./fit.ts";

export interface SourceInfo {
  name: string;
  url: string;
  license: string;
}

export const SOURCES = {
  epoch: {
    name: "Epoch AI Benchmarking Hub",
    url: "https://epoch.ai/data/benchmark_data.zip",
    license: "CC BY 4.0",
  },
  vals: {
    name: "Vals AI",
    url: "https://www.vals.ai/benchmarks",
    license: "CC BY 4.0",
  },
} satisfies Record<string, SourceInfo>;

/** What a result set also says about its models. */
export interface Loaded {
  observations: Observation[];
  /** `modelKey` → release date (`YYYY-MM-DD`), where the source gives one. */
  released: Map<string, string>;
  /** `modelKey` → the name as the source spells it. */
  names: Map<string, string>;
}

/** Vals answers a browser-like agent only; nothing here identifies who is asking. */
const AGENT = "Mozilla/5.0 (compatible; benchmark-fetch)";

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { "user-agent": AGENT } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Fetch every source into `cache`; `unzip` must be on the PATH. */
export async function fetchSources(cache: string): Promise<void> {
  const epoch = path.join(cache, "epoch");
  mkdirSync(epoch, { recursive: true });
  const zip = path.join(cache, "epoch.zip");
  writeFileSync(zip, await download(SOURCES.epoch.url));
  execFileSync("unzip", ["-oq", zip, "-d", epoch]);

  const vals = path.join(cache, "vals");
  mkdirSync(vals, { recursive: true });
  const index = (await download(SOURCES.vals.url)).toString("utf8");
  const slugs = new Set(
    [...index.matchAll(/href="\/benchmarks\/([a-z0-9_.-]+)"/g)].map((m) => m[1]),
  );
  for (const slug of slugs) {
    if (!slug) continue;
    try {
      writeFileSync(path.join(vals, `${slug}.html`), await download(`${SOURCES.vals.url}/${slug}`));
    } catch (error) {
      // One page missing costs one benchmark; the build reports how many it read.
      console.error(`skip vals/${slug}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise((done) => setTimeout(done, 250));
  }
}

/** RFC 4180 rows as objects keyed by the header: quoted fields, `""`, newlines in quotes. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const header = (rows.shift() ?? []).map((h) => h.replace(/^\uFEFF/, ""));
  return rows
    .filter((r) => r.some((cell) => cell !== ""))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

function number(text: string | undefined): number | null {
  if (text === undefined || text.trim() === "") return null;
  const n = Number(text.replace(/[$,%]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** The columns Epoch's files use for the headline result and for a cost, most specific first. */
const SCORE = [
  "Score",
  "Accuracy",
  "Accuracy mean",
  "Pass@1",
  "Mean score",
  "Best score",
  "Average score",
];
const COST = [
  "Cost per task",
  "Mean cost (USD)",
  "Average cost (USD)",
  "Cost per test (USD)",
  "Cost per run",
  "Cost",
  "Total cost (USD)",
];

/**
 * One Epoch benchmark file. Its `Model version` is `<model>_<effort>`. A
 * file is used when it has one of the `SCORE` columns and every value is a
 * share (0..1) or a percentage (0..100): a rating or a time horizon has no
 * logit. Of several rows for one model and effort (one per agent harness),
 * the best counts, with that row's cost.
 */
export function parseEpoch(bench: string, text: string): Loaded {
  const loaded: Loaded = { observations: [], released: new Map(), names: new Map() };
  const rows = parseCsv(text);
  const first = rows[0];
  if (!first || !("Model version" in first)) return loaded;
  const scoreColumn = SCORE.find((c) => c in first);
  const costColumn = COST.find((c) => c in first);
  if (!scoreColumn) return loaded;
  const scores = rows.map((r) => number(r[scoreColumn])).filter((n) => n !== null);
  const top = Math.max(...scores);
  if (!scores.length || Math.min(...scores) < 0 || top > 100) return loaded;
  const scale = top <= 1 ? 1 : 100;
  const best = new Map<string, Observation>();
  for (const r of rows) {
    const version = r["Model version"];
    const score = number(r[scoreColumn]);
    if (!version || score === null) continue;
    const { name, effort } = splitEffort(version);
    const model = modelKey(name);
    if (r["Release date"]) loaded.released.set(model, r["Release date"]);
    if (!loaded.names.has(model)) loaded.names.set(model, name);
    const key = `${model}|${effort}`;
    const share = score / scale;
    if ((best.get(key)?.score ?? -1) >= share) continue;
    const cost = costColumn ? number(r[costColumn]) : null;
    best.set(key, { model, effort, bench, score: share, ...(cost && cost > 0 ? { cost } : {}) });
  }
  loaded.observations = [...best.values()];
  return loaded;
}

/** Astro serialises a prop as `[type, value]`: 0 an object, 1 an array, else the value. */
function revive(node: unknown): unknown {
  if (Array.isArray(node) && node.length === 2 && typeof node[0] === "number") {
    const [type, value] = node as [number, unknown];
    if (type === 0 && value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]));
    if (type === 1 && Array.isArray(value)) return value.map(revive);
    return value;
  }
  return node;
}

function findOverall(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const record = node as Record<string, unknown>;
  const overall = record["overall"];
  if (overall && typeof overall === "object" && !Array.isArray(overall))
    return overall as Record<string, unknown>;
  for (const value of Object.values(record)) {
    const found = findOverall(value);
    if (found) return found;
  }
  return null;
}

const ENTITIES: Record<string, string> = {
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
  "#39": "'",
};

/**
 * One Vals benchmark page. Vals has no export: the page carries its table
 * as an Astro island's `props` attribute, and the per-model results sit
 * under `tasks.overall`, keyed `<vendor>/<model>`. Accuracy is a
 * percentage; `cost_per_test` is dollars and `latency` seconds per test.
 * A page whose props change shape yields nothing, which the build reports.
 */
export function parseVals(slug: string, html: string): Loaded {
  const loaded: Loaded = { observations: [], released: new Map(), names: new Map() };
  let overall: Record<string, unknown> | null = null;
  let size = 0;
  for (const match of html.matchAll(/props="([^"]*)"/g)) {
    const raw = match[1] ?? "";
    if (raw.length <= size || !raw.includes("accuracy")) continue;
    try {
      const text = raw.replace(/&(#39|[a-z]+);/g, (whole, name: string) => ENTITIES[name] ?? whole);
      const found = findOverall(revive([0, JSON.parse(text)]));
      if (found) {
        overall = found;
        size = raw.length;
      }
    } catch {
      // Another island's props; the table is in one of the others.
    }
  }
  for (const [id, value] of Object.entries(overall ?? {})) {
    if (!value || typeof value !== "object") continue;
    const result = value as Record<string, unknown>;
    if (typeof result["accuracy"] !== "number") continue;
    const model = modelKey(id);
    const stated = result["reasoning_effort"] ?? result["compute_effort"];
    const cost = result["cost_per_test"];
    const latency = result["latency"];
    loaded.names.set(model, id.slice(id.indexOf("/") + 1));
    loaded.observations.push({
      model,
      // Some pages give a number here (a sampling setting); only a named effort is one.
      effort:
        typeof stated === "string" && EFFORTS.has(stated.toLowerCase())
          ? stated.toLowerCase()
          : "unknown",
      bench: `vals:${slug}`,
      score: result["accuracy"] / 100,
      ...(typeof cost === "number" && cost > 0 ? { cost } : {}),
      ...(typeof latency === "number" && latency > 0 ? { latency } : {}),
    });
  }
  return loaded;
}

/** Vals pages that restate other pages (its indexes) or rate something other than a model. */
const VALS_SKIP = /(_index$|^inference_provider$|^web_search$)/;

/** Everything the cache holds, parsed. Epoch's dates also date the models Vals lists. */
export function loadSources(cache: string): Loaded & { files: Record<string, number> } {
  const all: Loaded = { observations: [], released: new Map(), names: new Map() };
  const files: Record<string, number> = { epoch: 0, vals: 0 };
  const merge = (part: Loaded, source: string): void => {
    if (!part.observations.length) return;
    files[source] = (files[source] ?? 0) + 1;
    all.observations.push(...part.observations);
    for (const [k, v] of part.released) all.released.set(k, v);
    for (const [k, v] of part.names) if (!all.names.has(k)) all.names.set(k, v);
  };
  const epoch = path.join(cache, "epoch");
  for (const file of existsSync(epoch) ? readdirSync(epoch).sort() : []) {
    if (!file.endsWith(".csv")) continue;
    const bench = file.slice(0, -4).replace(/_external$/, "");
    merge(parseEpoch(`epoch:${bench}`, readFileSync(path.join(epoch, file), "utf8")), "epoch");
  }
  const metadata = path.join(epoch, "model_metadata.csv");
  if (existsSync(metadata))
    for (const r of parseCsv(readFileSync(metadata, "utf8"))) {
      const model = modelKey(splitEffort(r["model_version"] ?? "").name);
      if (r["date"] && !all.released.has(model)) all.released.set(model, r["date"]);
    }
  const vals = path.join(cache, "vals");
  for (const file of existsSync(vals) ? readdirSync(vals).sort() : []) {
    const slug = file.replace(/\.html$/, "");
    if (!file.endsWith(".html") || VALS_SKIP.test(slug)) continue;
    merge(parseVals(slug, readFileSync(path.join(vals, file), "utf8")), "vals");
  }
  return { ...all, files };
}
