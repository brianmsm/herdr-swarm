/**
 * The few Python behaviours the port must reproduce exactly: f-string
 * formatting of `None`, `str.splitlines()`, code-point slicing, Unicode
 * word boundaries, and `json.dumps(..., sort_keys=True)` (the fingerprints
 * must match the Python ones).
 */

/** `str(value)` as an f-string formats it: `None`, `True`, `False`. */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "object") return pyJsonDumps(value);
  return String(value);
}

// The line boundaries of `str.splitlines()`.
// eslint-disable-next-line no-control-regex -- \x1c-\x1e are Python line boundaries
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

/** `str.splitlines()`: no trailing empty line, every Python line boundary. */
export function splitlines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(LINE_BREAK);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** `text[:n]`, counted in code points as Python does. */
export function head(text: string, n: number): string {
  const points = Array.from(text);
  return points.length <= n ? text : points.slice(0, n).join("");
}

/** Python's `\w` on `str`: letters, digits and numerics of any script, and `_`. */
export const WORD = String.raw`[\p{L}\p{N}_]`;
/** Python's `\b` where the pattern's next character is a word character. */
export const B_START = String.raw`(?<![\p{L}\p{N}_])`;
/** Python's `\b` where the pattern's previous character is a word character. */
export const B_END = String.raw`(?![\p{L}\p{N}_])`;

function dumpString(s: string): string {
  // ensure_ascii: everything outside ' '..'~' that JSON.stringify left alone.
  return JSON.stringify(s).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** `json.dumps(value, sort_keys=True)` with its default separators. */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return String(value);
  }
  if (typeof value === "string") return dumpString(value);
  if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${dumpString(k)}: ${pyJsonDumps(v)}`).join(", ")}}`;
  }
  // default=str
  return dumpString(String(value));
}

/**
 * `repr(text)` of a `str`: single quotes unless the text holds a single quote
 * and no double quote; backslash, the quote and control characters escaped.
 */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else out += ch;
  }
  return `${quote}${out}${quote}`;
}
