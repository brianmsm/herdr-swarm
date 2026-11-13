/**
 * Turns the bytes a PTY delivers on stdin into prompts.
 *
 * Outside a paste every non-empty line is one prompt; `\n`, `\r\n` and `\r`
 * all end a line. A bracketed paste (`ESC [ 200 ~` ... `ESC [ 201 ~`) is one
 * prompt whatever it contains: inner newlines stay, outer whitespace is
 * trimmed, an empty paste is ignored. Text typed before the start marker on
 * the same line becomes the beginning of that prompt. A marker split across
 * chunks stays buffered until the rest arrives, and so does a multibyte
 * character split across chunks.
 */
import { StringDecoder } from "node:string_decoder";

import { charWidth, textWidth } from "./width.ts";

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
/** The sequences that turn bracketed paste on and off, written to the PTY. */
export const PASTE_ON = "\x1b[?2004h";
export const PASTE_OFF = "\x1b[?2004l";

/** Input that never completes a line or a paste is flushed as a prompt past this size. */
export const PROMPT_BUFFER_CAP = 1024 * 1024;

export class PromptReader {
  private buffer = "";
  private prefix = "";
  private pasting = false;
  /** PTY reads split UTF-8 sequences anywhere; the decoder carries the partial bytes. */
  private readonly decoder = new StringDecoder("utf8");

  private readonly onPrompt: (text: string) => void;
  private readonly cap: number;

  constructor(onPrompt: (text: string) => void, cap = PROMPT_BUFFER_CAP) {
    this.onPrompt = onPrompt;
    this.cap = cap;
  }

  feed(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.drain();
  }

  /** Input ended: whatever is still buffered becomes a last prompt. */
  end(): void {
    const text = this.prefix + this.buffer + this.decoder.end();
    this.buffer = "";
    this.prefix = "";
    this.pasting = false;
    this.emit(text);
  }

  private drain(): void {
    for (;;) {
      if (this.pasting) {
        const end = this.buffer.indexOf(PASTE_END);
        if (end < 0) {
          if (this.buffer.length > this.cap) this.flush();
          return;
        }
        const text = this.prefix + this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + PASTE_END.length);
        this.prefix = "";
        this.pasting = false;
        this.emit(text);
        continue;
      }

      const nl = lineEnd(this.buffer);
      const start = this.buffer.indexOf(PASTE_START);
      if (start >= 0 && (nl < 0 || start < nl)) {
        this.prefix += this.buffer.slice(0, start);
        this.buffer = this.buffer.slice(start + PASTE_START.length);
        this.pasting = true;
        continue;
      }
      if (nl < 0) {
        if (this.buffer.length > this.cap) this.flush();
        return;
      }
      const text = this.prefix + this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.prefix = "";
      this.emit(text);
    }
  }

  /** Overflow: hand out what is buffered as a prompt and carry on in the same state. */
  private flush(): void {
    const text = this.prefix + this.buffer;
    this.buffer = "";
    this.prefix = "";
    this.emit(text);
  }

  private emit(raw: string): void {
    const text = raw.trim();
    if (text) this.onPrompt(text);
  }
}

/** Index of the first `\n` or `\r` in `text`, or -1. A `\r\n` pair yields an empty second line. */
function lineEnd(text: string): number {
  const n = text.indexOf("\n");
  const r = text.indexOf("\r");
  if (n < 0) return r;
  if (r < 0) return n;
  return Math.min(n, r);
}

/** What `LineEditor.feed` asks of its caller. */
export interface Edited {
  /** What to write to the terminal: the echo of what was typed or pasted. */
  echo: string;
  /** What to hand to a `PromptReader`: finished lines and pastes, edits applied. */
  cooked: string;
  /** Ctrl-C was pressed. */
  interrupt: boolean;
}

const CTRL_C = "\x03";
const CTRL_U = "\x15";
/** Take the last `columns` columns off the line on screen. */
function erase(columns: number): string {
  return "\b".repeat(columns) + " ".repeat(columns) + "\b".repeat(columns);
}
/** A control sequence from the keyboard (an arrow, a function key): `ESC [ params final` or `ESC O x`. */
// eslint-disable-next-line no-control-regex -- control characters are what this reads
const CSI = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.)/u;
/** The start of one that has not all arrived. */
// eslint-disable-next-line no-control-regex -- control characters are what this reads
const CSI_PART = /^\x1b(\[[0-?]*[ -/]*|O)?$/u;

/**
 * The line discipline of a bridge that holds its terminal in raw mode, so
 * that it, not the tty, decides what is echoed: typed text as typed, a
 * paste as its text without the paste marks, and no other control
 * sequence at all. Backspace and Ctrl-U edit the line under way; arrows
 * and other keys that send a sequence do nothing.
 */
export class LineEditor {
  private readonly decoder = new StringDecoder("utf8");
  /** Input not yet looked at: a sequence that may be incomplete. */
  private pending = "";
  /** The line under way, by code point. */
  private line: string[] = [];
  private pasting = false;
  /** The last character was `\r`: a `\n` right after it is the same Enter. */
  private afterCr = false;

  /** The line under way: what a prompt mark drawn again must show after it. */
  get text(): string {
    return this.line.join("");
  }

  feed(chunk: Buffer | string): Edited {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const res: Edited = { echo: "", cooked: "", interrupt: false };
    for (;;) {
      if (this.pasting) {
        const end = this.pending.indexOf(PASTE_END);
        // Without the end mark, everything goes on but a tail that may be its start.
        const upto = end >= 0 ? end : this.pending.length - heldTail(this.pending, PASTE_END);
        const text = this.pending.slice(0, upto);
        res.cooked += text;
        res.echo += pasteEcho(text);
        this.pending = this.pending.slice(upto);
        if (end < 0) return res;
        this.pending = this.pending.slice(PASTE_END.length);
        res.cooked += PASTE_END;
        res.echo += "\n";
        this.pasting = false;
        continue;
      }
      if (this.pending === "") return res;
      if (this.pending.startsWith(PASTE_START)) {
        this.pending = this.pending.slice(PASTE_START.length);
        // What was typed before the paste begins its prompt, as `PromptReader` has it.
        res.cooked += this.line.join("") + PASTE_START;
        this.line = [];
        this.pasting = true;
        continue;
      }
      if (this.pending.startsWith("\x1b")) {
        const seq = CSI.exec(this.pending);
        if (seq) {
          this.pending = this.pending.slice(seq[0].length);
          continue;
        }
        if (CSI_PART.test(this.pending)) return res;
        // A lone Escape, or a sequence of another kind: the Escape is dropped.
        this.pending = this.pending.slice(1);
        continue;
      }
      const ch = String.fromCodePoint(this.pending.codePointAt(0)!);
      this.pending = this.pending.slice(ch.length);
      const wasCr = this.afterCr;
      this.afterCr = ch === "\r";
      if (ch === "\r" || ch === "\n") {
        if (ch === "\n" && wasCr) continue;
        res.echo += "\n";
        res.cooked += `${this.line.join("")}\n`;
        this.line = [];
      } else if (ch === CTRL_C) {
        res.interrupt = true;
      } else if (ch === "\x7f" || ch === "\b") {
        // A character goes with the marks that sit on it: they were drawn as one.
        let last = this.line.pop();
        while (last !== undefined && charWidth(last) === 0) last = this.line.pop();
        if (last !== undefined) res.echo += erase(charWidth(last));
      } else if (ch === CTRL_U) {
        res.echo += erase(textWidth(this.line.join("")));
        this.line = [];
      } else if (ch === "\t") {
        // A tab is typed as a space: its width on screen is not one column, and erasing needs that.
        this.line.push(" ");
        res.echo += " ";
      } else if (ch >= " " && !(ch >= "\x80" && ch <= "\x9f")) {
        this.line.push(ch);
        res.echo += ch;
      }
    }
  }
}

/** How many characters at the end of `text` are a proper start of `mark`. */
function heldTail(text: string, mark: string): number {
  for (let n = Math.min(mark.length - 1, text.length); n > 0; n--) {
    if (mark.startsWith(text.slice(-n))) return n;
  }
  return 0;
}

/** Pasted text as it is shown: its lines and tabs, no other control character. */
function pasteEcho(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what this reads
  return text.replace(/\r\n?/gu, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
}
