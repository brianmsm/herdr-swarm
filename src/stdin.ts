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
