/** OSC 7501 program-status reports (spec rev 0.4). */

export type OscState = "idle" | "working" | "done" | "blocked" | "error";
export type OscKind = "permission" | "question" | "auth";

export interface Status {
  state: OscState;
  kind?: OscKind;
  msg?: string;
}

const ESC = "\x1b";
const OSC = `${ESC}]7501;`;
const ST = `${ESC}\\`;
/** The spec allows 2048 decoded bytes for `msg`; the whole sequence stays well under 4096. */
const MAX_MSG_BYTES = 2048;
const APP_RE = /^[A-Za-z0-9_.+-]{1,32}$/;

/** Reduce an arbitrary name to the character set the spec allows for `app`. */
export function oscApp(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, 32);
  return APP_RE.test(cleaned) ? cleaned : "herdr-swarm";
}

/** Base64 of one line of UTF-8 text, truncated at a character boundary to fit the spec. */
export function encodeMsg(text: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const oneLine = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  let buf = Buffer.from(oneLine, "utf8");
  if (buf.length > MAX_MSG_BYTES) {
    buf = Buffer.from(buf.subarray(0, MAX_MSG_BYTES).toString("utf8").replace(/�$/, ""), "utf8");
  }
  return buf.toString("base64");
}

/** The full escape sequence for a status report. */
export function oscReport(status: Status, app: string): string {
  const pairs = [`state=${status.state}`, `app=${oscApp(app)}`];
  if (status.kind) pairs.push(`kind=${status.kind}`);
  if (status.msg !== undefined && status.msg !== "") pairs.push(`msg=${encodeMsg(status.msg)}`);
  return `${OSC}${pairs.join(":")}${ST}`;
}

/** Agent text made safe for the PTY: every C0 control except tab and newline, DEL and every C1 control is dropped.
 *  An agent message can then never carry an escape sequence (a forged status report, cursor moves). */
export function ptySafe(text: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** The sequence that removes the record. */
export function oscClear(): string {
  return `${OSC}state=clear${ST}`;
}

/** Parse the reports present in a chunk of terminal output (used by tests). */
export function parseReports(text: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  // eslint-disable-next-line no-control-regex -- matching the escape sequence itself
  const re = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  for (const m of text.matchAll(re)) {
    const rec: Record<string, string> = {};
    for (const pair of m[1]!.split(":")) {
      const eq = pair.indexOf("=");
      if (eq > 0) rec[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    out.push(rec);
  }
  return out;
}
