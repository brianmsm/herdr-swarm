// The transcript model stays complete (subject to the bridge's existing cap).
// This is only a bounded view of its rows, with a stable key while reading back.
// Native lazy lists cannot contain the chat's own event handlers and retained
// controls on the supported Herdr API, so use bounded, variable-height windows.
export const HISTORY_LIMIT = 64;
// Edge-driven steps retain most of the preceding window, giving
// variable-height rows room to preserve the viewport's boundary item.
export const HISTORY_SCROLL_STEP = 16;
export const HISTORY_EDGE_PX = 28;
export const DETAIL_PAGE = 16384; // UTF-16 code units, not bytes
export const LARGE_MESSAGE = 16384;
const TITLE_PREVIEW = 160;

// Plans and the working spinner can disappear or move during a live turn.
// They may be displayed, but must never become the reader's frozen anchor.
/** @param {{kind?:string}} row */
const stable = row => row.kind !== "plan" && row.kind !== "working";

/**
 * @template {{key: string, kind?:string}} T
 * @param {T[]} rows
 * @param {string|null} endKey null follows the newest row
 * @returns {{rows:T[], start:number, end:number, total:number, endKey:string|null}}
 */
export function historyWindow(rows, endKey = null) {
  const total = rows.length;
  const anchor = endKey === null ? total - 1 : rows.findIndex(r => r.key === endKey);
  // If the bridge evicted the anchor, show the earliest retained page rather
  // than silently jumping back to the newest messages.
  let end = anchor < 0 ? Math.min(HISTORY_LIMIT, total) : anchor + 1;
  // Include adjacent transient rows (e.g. the live spinner), without letting
  // a later tool call drag a frozen page along with that spinner.
  while (end < total && !stable(rows[end])) end++;
  const start = Math.max(0, end - HISTORY_LIMIT);
  const items = rows.slice(start, end);
  let key = rows[end - 1]?.key ?? null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (stable(items[i])) { key = items[i].key; break; }
  }
  return { rows: items, start, end, total, endKey: key };
}

/**
 * Move the window by up to 16 rows, retaining the preceding context.
 * @template {{key: string, kind?:string}} T
 * @param {T[]} rows
 * @param {string|null} endKey
 * @param {"earlier"|"later"} direction
 */
export function historyStep(rows, endKey, direction) {
  const current = historyWindow(rows, endKey);
  if (!current.total) return current;
  const step = HISTORY_SCROLL_STEP;
  const end = direction === "earlier"
    ? (current.start === 0 ? current.end : Math.max(Math.min(HISTORY_LIMIT, current.total), current.end - step))
    : Math.min(current.total, current.end + step);
  let target = end - 1;
  while (target > 0 && !stable(rows[target])) target--;
  let next = historyWindow(rows, rows[target]?.key ?? null);
  if (direction === "earlier" && current.start > 0) {
    while (target > 0 && next.start >= current.start) {
      target--;
      while (target > 0 && !stable(rows[target])) target--;
      next = historyWindow(rows, rows[target]?.key ?? null);
    }
  }
  return next;
}

/**
 * Cheap geometry-only gate; most scroll gestures are not at an edge.
 * @param {number} y
 * @param {number} viewport
 * @param {number} content
 * @param {"earlier"|"later"} direction
 */
export function nearHistoryEdge(y, viewport, content, direction) {
  if (!Number.isFinite(y) || !Number.isFinite(viewport) || !Number.isFinite(content) || viewport <= 0 || content <= 0) return false;
  return direction === "earlier" ? y <= HISTORY_EDGE_PX : Math.max(0, content - viewport) - y <= HISTORY_EDGE_PX;
}

/**
 * Only a gesture towards an available edge can request another window.
 * A programmatic reveal or a stationary pointer must not page repeatedly.
 * @param {{start:number,end:number,total:number}} page
 * @param {number} y
 * @param {number} viewport
 * @param {number} content
 * @param {"earlier"|"later"} direction
 * @returns {"earlier"|"later"|null}
 */
export function historyEdge(page, y, viewport, content, direction) {
  if (!nearHistoryEdge(y, viewport, content, direction)) return null;
  return direction === "earlier"
    ? (page.start > 0 ? direction : null)
    : (page.end < page.total ? direction : null);
}

/**
 * Select the old viewport's far boundary row. With overlapping windows,
 * revealing that row in the next window keeps the reading position close
 * to where it was. Herdr exposes reveal-item, not set-offset.
 * Heights are supplied in scroll units; if they are missing/stale, return
 * the adjacent overlap row rather than infer an exact pixel position.
 * @template {{key:string,kind?:string}} T
 * @param {{rows:T[]}} previous
 * @param {{rows:T[]}} next
 * @param {Map<string,number>} heights
 * @param {{y:number,viewport:number,content:number}} geometry
 * @param {"earlier"|"later"} direction
 * @returns {string|null}
 */
export function historyReveal(previous, next, heights, geometry, direction) {
  const keys = new Set(next.rows.map(r => r.key));
  const common = previous.rows.filter(r => keys.has(r.key) && stable(r));
  if (!common.length) return null;
  const fallback = direction === "earlier" ? common[0]?.key : common.at(-1)?.key;
  const measured = previous.rows.map(r => heights.get(r.key));
  if (measured.some(h => h == null || !Number.isFinite(h) || h <= 0)) return fallback ?? null;
  const total = measured.reduce((sum,h) => sum + (h ?? 0), 0);
  // Two one-pixel markers and a small top pad are outside the rows.
  if (total <= 0 || Math.abs(total + 12 - geometry.content) > Math.max(24, geometry.content * 0.04)) return fallback ?? null;
  const boundary = Math.max(0, direction === "earlier" ? geometry.y + geometry.viewport - 11 : geometry.y - 11);
  let edge = 0;
  let index = 0;
  for (; index < previous.rows.length - 1; index++) {
    edge += measured[index] ?? 0;
    if (edge >= boundary) break;
  }
  // Prefer the boundary item, or the nearest stable row in the overlap.
  let nearest = common[0];
  let distance = Infinity;
  for (const row of common) {
    const d = Math.abs(previous.rows.indexOf(row) - index);
    if (d < distance) { distance = d; nearest = row; }
  }
  return nearest.key;
}

/** @param {string} text */
export function detailPages(text) {
  return Math.max(1, Math.ceil(text.length / DETAIL_PAGE));
}

/** @param {string} text @param {number} page */
export function detailSlice(text, page) {
  let start = page * DETAIL_PAGE;
  let end = Math.min(text.length, start + DETAIL_PAGE);
  const low = (/** @type {number} */ n) => n >= 0xDC00 && n <= 0xDFFF;
  if (start > 0 && low(text.charCodeAt(start))) start--;
  if (end < text.length && low(text.charCodeAt(end))) end--;
  return text.slice(start, end);
}

/** A single short title, never the full shell script or a huge input. @param {string} text */
export function briefTitle(text) {
  const head = text.slice(0, TITLE_PREVIEW + 1);
  const nl = head.search(/[\r\n]/);
  const first = (nl < 0 ? head : head.slice(0, nl)).trim();
  if (first.length <= TITLE_PREVIEW) return first;
  let end = TITLE_PREVIEW;
  const last = first.charCodeAt(end - 1);
  if (last >= 0xD800 && last <= 0xDBFF) end--;
  return first.slice(0, end) + "…";
}
