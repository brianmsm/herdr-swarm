// The transcript model stays complete (subject to the bridge's existing cap).
// This is only a bounded view of its rows, with a stable key while reading back.
// Native lazy lists cannot contain the chat's own event handlers and retained
// controls on the supported Herdr API, so keep eager, variable-height pages.
export const HISTORY_LIMIT = 64;
export const HISTORY_OVERLAP = 12;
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
 * Move by a bounded page, retaining an overlap so the reader has context.
 * @template {{key: string, kind?:string}} T
 * @param {T[]} rows
 * @param {string|null} endKey
 * @param {"earlier"|"later"} direction
 */
export function historyStep(rows, endKey, direction) {
  const current = historyWindow(rows, endKey);
  if (!current.total) return current;
  const end = direction === "earlier"
    ? (current.start === 0 ? current.end : Math.max(Math.min(HISTORY_LIMIT, current.total), current.start + HISTORY_OVERLAP))
    : Math.min(current.total, current.end + HISTORY_LIMIT - HISTORY_OVERLAP);
  let target = end - 1;
  while (target > 0 && !stable(rows[target])) target--;
  return historyWindow(rows, rows[target]?.key ?? null);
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
