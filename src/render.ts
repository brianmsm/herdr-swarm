/**
 * What a bridge's terminal shows when it is a real terminal: the agent's
 * markdown as styled text, wrapped at word boundaries, as it streams.
 * `MarkdownStream` takes text that is already free of control characters
 * (`ptySafe`) and returns text with the bridge's own SGR and OSC 8
 * sequences, so an agent still cannot write a control sequence.
 *
 * It is a reading aid, not a markdown renderer: `**bold**`, `` `code` ``,
 * `# headings`, fenced code (indented under a list item too) and `[text](url)` links. Everything else,
 * lists and tables included, passes through as written.
 *
 * Imports `width.ts` only.
 */

import { charWidth } from "./width.ts";

const ESC = "\u001b";
const RESET = `${ESC}[0m`;

export const STYLE = {
  dim: "2",
  bold: "1",
  heading: "1;35",
  code: "36",
  link: "4;34",
  prompt: "1;36",
} as const;

/** `text` in the SGR style `codes`. */
export function styled(codes: string, text: string): string {
  return `${ESC}[${codes}m${text}${RESET}`;
}

/** Erase the line the cursor is on and go to its start. */
export const ERASE_LINE = `\r${ESC}[2K`;

/** The schemes a link may open; any other target prints its text only. */
const LINK_SCHEME = /^(https?|file):\/\//u;
/** A link is given up on, and printed as written, past this many characters. */
const LINK_MAX = 400;

interface Cell {
  ch: string;
  /** SGR codes, "" for none. */
  sgr: string;
  /** An OSC 8 target, "" for none. */
  url: string;
}

export class MarkdownStream {
  private readonly width: () => number;
  /** Characters of the line under way that are on the screen. */
  private col = 0;
  /** The word under way: printed once it ends, so it can move to the next line whole. */
  private word: Cell[] = [];
  /** Spaces seen since the last word; dropped at a wrap. */
  private gap = 0;
  private lineStart = true;
  /** How far a wrapped line is indented: under the text of its list item, or its own indent. */
  private hang = 0;
  /** No word of this line has been printed yet. */
  private firstWord = true;
  /** At a line's start: characters that may still become a heading or a fence. */
  private prefix = "";
  private heading = false;
  private bold = false;
  private code = false;
  private fence = false;
  /** In a fence line: its rest (the language) is dropped. */
  private skipLine = false;
  /** A `*` that may be half of `**`. */
  private star = false;
  /** A link being read, from its `[`; null outside one. */
  private link: string | null = null;
  private out = "";
  /** What the terminal is in now. */
  private sgr = "";
  private url = "";

  constructor(width: () => number) {
    this.width = width;
  }

  /** Nothing is on the line under way, on the screen or held back. */
  get atLineStart(): boolean {
    // An indent held back for the fence decision is not on the screen, and may never be.
    return this.col === 0 && this.word.length === 0 && this.pendingText().trim() === "";
  }

  /** Text to print for this chunk; a word under way stays back until it ends. */
  push(text: string): string {
    for (const ch of text) this.take(ch);
    return this.drain();
  }

  /** Everything held back, as written, with the styles closed. The stream starts afresh. */
  end(): string {
    this.releasePending();
    this.flushWord();
    this.set("", "");
    this.heading = this.bold = this.code = this.fence = this.skipLine = false;
    this.lineStart = this.col === 0;
    return this.drain();
  }

  /** Something else was printed, and it ended its line: the next text starts one. */
  restart(): void {
    this.col = 0;
    this.gap = 0;
    this.lineStart = true;
    this.hang = 0;
    this.firstWord = true;
  }

  private drain(): string {
    const out = this.out;
    this.out = "";
    return out;
  }

  private pendingText(): string {
    return this.prefix + (this.star ? "*" : "") + (this.link ?? "");
  }

  /** What was held back for a decision goes out as plain text. */
  private releasePending(): void {
    const text = this.pendingText();
    this.prefix = "";
    this.star = false;
    this.link = null;
    for (const ch of text) this.visible(ch);
  }

  private take(ch: string): void {
    if (this.skipLine) {
      if (ch === "\n") {
        this.skipLine = false;
        this.newline();
      }
      return;
    }
    if (this.lineStart) {
      // A heading (`## `) or a fence (three backticks, indented or not: a list item's code
      // block is) is decided on the line's first characters.
      const next = this.prefix + ch;
      if (/^(#{1,6}|[ \t]*`{0,2})$/u.test(next)) {
        this.prefix = next;
        return;
      }
      if (/^[ \t]*```$/u.test(next)) {
        this.prefix = "";
        this.fence = !this.fence;
        this.skipLine = true;
        this.lineStart = false;
        return;
      }
      if (!this.fence && /^#{1,6} $/u.test(next)) {
        this.prefix = "";
        this.heading = true;
        this.lineStart = false;
        return;
      }
      this.lineStart = false;
      if (this.prefix) {
        const held = this.prefix;
        this.prefix = "";
        for (const c of held) this.inline(c);
      }
    }
    this.inline(ch);
  }

  private inline(ch: string): void {
    if (ch === "\n") {
      this.releasePending();
      this.newline();
      return;
    }
    if (this.fence) {
      this.visible(ch);
      return;
    }
    if (this.link !== null) {
      this.link += ch;
      this.readLink();
      return;
    }
    if (this.star) {
      this.star = false;
      if (ch === "*") {
        this.bold = !this.bold;
        return;
      }
      this.visible("*");
    }
    if (ch === "`") {
      this.code = !this.code;
      return;
    }
    if (this.code) {
      this.visible(ch);
      return;
    }
    if (ch === "*") {
      this.star = true;
      return;
    }
    if (ch === "[") {
      this.link = "[";
      return;
    }
    this.visible(ch);
  }

  /** `[text](url)`, once whole: the text, as a link when the target may be opened. */
  private readLink(): void {
    const text = this.link ?? "";
    const done = /^\[([^\]]*)\]\(([^()\s]*)\)$/u.exec(text);
    if (done) {
      this.link = null;
      const label = (done[1] ?? "").replace(/[`*]/gu, "") || (done[2] ?? "");
      const target = done[2] ?? "";
      const url = LINK_SCHEME.test(target) ? target : "";
      for (const ch of label) this.visible(ch, STYLE.link, url);
      return;
    }
    // Still the start of one: `[text`, `[text]`, `[text](url`.
    if (text.length <= LINK_MAX && /^\[[^\]]*(\](\([^()\s]*)?)?$/u.test(text)) return;
    this.link = null;
    for (const ch of text) this.visible(ch);
  }

  private style(): string {
    if (this.fence || this.code) return STYLE.code;
    if (this.heading) return STYLE.heading;
    return this.bold ? STYLE.bold : "";
  }

  private visible(ch: string, sgr = this.style(), url = ""): void {
    if (ch === " " || ch === "\t") {
      this.flushWord();
      // Inside code the spaces are the text: they are printed, never dropped at a wrap.
      if (this.fence) this.put({ ch, sgr, url });
      else this.gap += ch === "\t" ? 4 : 1;
      return;
    }
    this.word.push({ ch, sgr, url });
  }

  private flushWord(): void {
    if (this.word.length === 0) return;
    const width = Math.max(20, this.width());
    if (this.firstWord && !this.fence) {
      // A wrapped line continues under its own text: past the indent and a list mark.
      this.firstWord = false;
      const mark = /^([-*+]|\d{1,3}[.)])$/u.test(this.word.map((c) => c.ch).join(""));
      const hang = this.gap + (mark ? this.word.length + 1 : 0);
      this.hang = hang < width / 2 ? hang : 0;
    }
    const wordWidth = this.word.reduce((n, c) => n + charWidth(c.ch), 0);
    if (this.col > 0 && this.col + this.gap + wordWidth > width && !this.fence) {
      this.set("", "");
      this.out += `\n${" ".repeat(this.hang)}`;
      this.col = this.hang;
      this.gap = 0;
    }
    if (this.gap > 0) {
      // The space between two words of one link or one code span keeps their style.
      const first = this.word[0]!;
      const joins = first.sgr === this.sgr && first.url === this.url;
      if (!joins) this.set("", "");
      this.out += " ".repeat(this.gap);
      this.col += this.gap;
      this.gap = 0;
    }
    for (const cell of this.word) this.put(cell);
    this.word = [];
  }

  private put(cell: Cell): void {
    this.set(cell.sgr, cell.url);
    this.out += cell.ch;
    this.col += charWidth(cell.ch);
  }

  /** Bring the terminal to this style and link. */
  private set(sgr: string, url: string): void {
    if (url !== this.url) {
      this.out += `${ESC}]8;;${url}${ESC}\\`;
      this.url = url;
    }
    if (sgr !== this.sgr) {
      this.out += sgr ? `${RESET}${ESC}[${sgr}m` : RESET;
      this.sgr = sgr;
    }
  }

  private newline(): void {
    this.flushWord();
    this.set("", "");
    this.out += "\n";
    this.col = 0;
    this.gap = 0;
    this.lineStart = true;
    this.hang = 0;
    this.firstWord = true;
    this.heading = false;
    // Bold and inline code do not run over a line's end: an unclosed mark stops there.
    this.bold = false;
    this.code = false;
  }
}
