import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Row = { key: string; kind?: string };
type Page = { rows: Row[]; start: number; end: number; total: number; endKey: string | null };
const history = (await import(
  pathToFileURL(path.resolve(import.meta.dirname, "../mods/acp/history.js")).href
)) as {
  HISTORY_LIMIT: number;
  HISTORY_OVERLAP: number;
  HISTORY_SCROLL_STEP: number;
  HISTORY_EDGE_PX: number;
  DETAIL_PAGE: number;
  historyWindow(rows: Row[], endKey?: string | null): Page;
  historyStep(
    rows: Row[],
    endKey: string | null,
    direction: "earlier" | "later",
    stride?: number,
  ): Page;
  nearHistoryEdge(
    y: number,
    viewport: number,
    content: number,
    direction: "earlier" | "later",
  ): boolean;
  historyEdge(
    page: Page,
    y: number,
    viewport: number,
    content: number,
    direction: "earlier" | "later",
  ): "earlier" | "later" | null;
  historyReveal(
    previous: Page,
    next: Page,
    heights: Map<string, number>,
    geometry: { y: number; viewport: number; content: number },
    direction: "earlier" | "later",
  ): string | null;
  briefTitle(text: string): string;
  detailPages(text: string): number;
  detailSlice(text: string, page: number): string;
};
const { HISTORY_LIMIT: limit, HISTORY_OVERLAP: overlap, historyWindow, historyStep } = history;
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `row-${i}` }));

describe("bounded ACP history", () => {
  it.each([0, 1, 63, 64, 65, 100, 500, 1000, 5000])(
    "keeps the newest at most 64 items for a history of %i",
    (count) => {
      const rows = rowsOf(count);
      const page = historyWindow(rows);
      expect(page.rows).toEqual(rows.slice(-limit));
      expect(page.end).toBe(count);
      expect(page.total).toBe(count);
      expect(page.start).toBe(Math.max(0, count - limit));
      expect(rows).toEqual(rowsOf(count)); // the retained history is not changed
    },
  );

  it.each([65, 116, 117, 500, 706, 1000, 5000])(
    "can reach every retained item in both directions for %i rows without gaps",
    (count) => {
      const rows = rowsOf(count);
      let page = historyWindow(rows);
      const earlier = new Set(page.rows.map((r) => r.key));
      while (page.start > 0) {
        const previous = historyStep(rows, page.endKey, "earlier");
        expect(previous.start).toBeLessThan(page.start);
        expect(previous.end - page.start).toBeGreaterThanOrEqual(overlap);
        expect(previous.rows.length).toBeLessThanOrEqual(limit);
        for (const r of previous.rows) earlier.add(r.key);
        page = previous;
      }
      expect(earlier.size).toBe(count);
      const later = new Set(page.rows.map((r) => r.key));
      while (page.end < count) {
        const next = historyStep(rows, page.endKey, "later");
        expect(next.end).toBeGreaterThan(page.end);
        expect(page.end - next.start).toBeGreaterThanOrEqual(overlap);
        expect(next.rows.length).toBeLessThanOrEqual(limit);
        for (const r of next.rows) later.add(r.key);
        page = next;
      }
      expect(later.size).toBe(count);
      expect(page.rows).toEqual(historyWindow(rows).rows);
    },
  );

  it("keeps a reader's stable page while the live turn appends more rows", () => {
    const rows = rowsOf(100);
    const frozen = historyWindow(rows);
    const updated = rowsOf(190);
    expect(historyWindow(updated, frozen.endKey).rows).toEqual(frozen.rows);
    expect(historyWindow(updated).end).toBe(190); // Latest and a new prompt
  });

  it("does not anchor the reader to a moving or disappearing working row", () => {
    const rows = [...rowsOf(100), { key: "spinner", kind: "working" }];
    const frozen = historyWindow(rows);
    expect(frozen.endKey).toBe("row-99");
    expect(frozen.rows.at(-1)?.key).toBe("spinner");
    const updated = [...rowsOf(110), { key: "spinner", kind: "working" }];
    expect(historyWindow(updated, frozen.endKey).end).toBe(100);
    expect(historyWindow(rowsOf(100), frozen.endKey).end).toBe(100);
    expect(historyStep(updated, frozen.endKey, "later").end).toBe(111);
  });

  it("keeps a transient plan visible next to its anchor without losing navigation", () => {
    const rows = [...rowsOf(80), { key: "plan", kind: "plan" }];
    const frozen = historyWindow(rows);
    expect(frozen.endKey).toBe("row-79");
    expect(historyWindow(rows, frozen.endKey).rows).toEqual(frozen.rows);
    expect(historyStep(rows, frozen.endKey, "earlier").start).toBe(0);
  });

  it("recovers an evicted anchor without inventing or losing retained rows", () => {
    const rows = rowsOf(500);
    const frozen = historyWindow(rows, "row-99");
    const kept = rows.slice(150);
    const page = historyWindow(kept, frozen.endKey);
    expect(page.start).toBe(0);
    expect(page.rows).toEqual(kept.slice(0, limit));
    expect(historyStep(kept, page.endKey, "later").start).toBe(limit - overlap);
  });

  it("preserves an existing anchor after rows before it are evicted", () => {
    const rows = rowsOf(500);
    const frozen = historyWindow(rows, "row-350");
    expect(historyWindow(rows.slice(50), frozen.endKey).rows).toEqual(frozen.rows);
  });
});

describe("automatic history scrolling", () => {
  it.each([65, 200, 706, 5000])("reaches both ends with at most 64 rows: %i", (count) => {
    const rows = rowsOf(count);
    let p = historyWindow(rows);
    const visited = new Set(p.rows.map((r) => r.key));
    for (let i = 0; p.start > 0 && i < count; i++) {
      const earlier = historyStep(rows, p.endKey, "earlier", history.HISTORY_SCROLL_STEP);
      expect(earlier.start).toBeLessThan(p.start);
      expect(earlier.end - p.start).toBeGreaterThanOrEqual(limit - history.HISTORY_SCROLL_STEP);
      expect(earlier.rows.length).toBeLessThanOrEqual(limit);
      earlier.rows.forEach((r) => visited.add(r.key));
      p = earlier;
    }
    expect(p.start).toBe(0);
    expect(visited.size).toBe(count);
    for (let i = 0; p.end < count && i < count; i++) {
      const later = historyStep(rows, p.endKey, "later", history.HISTORY_SCROLL_STEP);
      expect(later.end).toBeGreaterThan(p.end);
      expect(p.end - later.start).toBeGreaterThanOrEqual(limit - history.HISTORY_SCROLL_STEP);
      p = later;
    }
    expect(p.rows).toEqual(historyWindow(rows).rows);
  });

  it("rejects interior or invalid scroll geometry before inspecting history rows", () => {
    const near = history.nearHistoryEdge;
    const edge = history.HISTORY_EDGE_PX;
    expect(near(0, 500, 2000, "earlier")).toBe(true);
    expect(near(edge + 1, 500, 2000, "earlier")).toBe(false);
    expect(near(1500 - edge, 500, 2000, "later")).toBe(true);
    expect(near(1500 - edge - 1, 500, 2000, "later")).toBe(false);
    expect(near(0, 500, 500, "earlier")).toBe(true);
    expect(near(0, 500, 500, "later")).toBe(true);
    for (const direction of ["earlier", "later"] as const) {
      expect(near(NaN, 500, 2000, direction)).toBe(false);
      expect(near(0, 0, 2000, direction)).toBe(false);
      expect(near(0, 500, Infinity, direction)).toBe(false);
      expect(near(0, 500, 0, direction)).toBe(false);
    }
  });

  it("only requests available history in the direction of a near-edge gesture", () => {
    const p = historyWindow(rowsOf(200), "row-119");
    expect(history.historyEdge(p, 0, 500, 2000, "earlier")).toBe("earlier");
    expect(history.historyEdge(p, history.HISTORY_EDGE_PX, 500, 2000, "earlier")).toBe("earlier");
    expect(history.historyEdge(p, history.HISTORY_EDGE_PX + 1, 500, 2000, "earlier")).toBeNull();
    expect(history.historyEdge(p, 0, 500, 2000, "later")).toBeNull();
    expect(history.historyEdge(p, 1490, 500, 2000, "later")).toBe("later");
    expect(history.historyEdge(p, 1490, 500, 2000, "earlier")).toBeNull();
    expect(history.historyEdge(p, 0, 0, 0, "earlier")).toBeNull();
    expect(history.historyEdge(historyWindow(rowsOf(30)), 0, 500, 500, "earlier")).toBeNull();
    expect(history.historyEdge(historyWindow(rowsOf(200)), 1500, 500, 2000, "later")).toBeNull();
  });

  it("reveals the former far viewport boundary inside an overlapping window", () => {
    const rows = rowsOf(200);
    const p = historyWindow(rows);
    const prev = historyStep(rows, p.endKey, "earlier", history.HISTORY_SCROLL_STEP);
    const heights = new Map(p.rows.map((r) => [r.key, 40]));
    // At the old top, a 500px viewport ends in row 148.
    expect(
      history.historyReveal(p, prev, heights, { y: 0, viewport: 500, content: 2572 }, "earlier"),
    ).toBe("row-148");
    const back = historyStep(rows, prev.endKey, "later", history.HISTORY_SCROLL_STEP);
    const prevHeights = new Map(prev.rows.map((r) => [r.key, 40]));
    expect(
      history.historyReveal(
        prev,
        back,
        prevHeights,
        { y: 2072, viewport: 500, content: 2572 },
        "later",
      ),
    ).toBe("row-171");
  });

  it("uses a retained overlap row when measurements are missing or stale", () => {
    const rows = rowsOf(200);
    const p = historyWindow(rows);
    const prev = historyStep(rows, p.endKey, "earlier", history.HISTORY_SCROLL_STEP);
    const g = { y: 0, viewport: 500, content: 2572 };
    expect(history.historyReveal(p, prev, new Map(), g, "earlier")).toBe("row-183");
    expect(
      history.historyReveal(p, prev, new Map(p.rows.map((r) => [r.key, 1])), g, "earlier"),
    ).toBe("row-183");
    expect(
      history.historyReveal(p, historyWindow(rows, "row-63"), new Map(), g, "earlier"),
    ).toBeNull();
  });
});

describe("bounded explicit tool/message details", () => {
  it("never makes a complete long or multiline command a title", () => {
    expect(history.briefTitle("printf hello\nsecond command")).toBe("printf hello");
    expect(history.briefTitle("x".repeat(10000))).toBe("x".repeat(160) + "…");
    expect(history.briefTitle("  \nlong command")).toBe("");
    expect(history.briefTitle("x".repeat(159) + "😀" + "more")).toBe("x".repeat(159) + "…");
  });

  it.each([
    ["empty", ""],
    ["short", "hello"],
    ["page boundary", "x".repeat(history.DETAIL_PAGE)],
    [
      "split surrogate",
      "a".repeat(history.DETAIL_PAGE - 1) + "😀" + "b".repeat(history.DETAIL_PAGE + 1),
    ],
    ["very large", "x".repeat(804000) + "🧪"],
    ["emoji", "😀".repeat(40000)],
  ])("retains the exact full text across editor pages: %s", (_name, text) => {
    const pages = Array.from({ length: history.detailPages(text) }, (_, i) =>
      history.detailSlice(text, i),
    );
    expect(pages.join("")).toBe(text);
    expect(pages.every((p) => p.length <= history.DETAIL_PAGE + 1)).toBe(true);
    for (const p of pages) {
      expect(p).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
  });
});
