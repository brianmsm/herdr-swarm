/** The bridge's terminal rendering of agent markdown (`src/render.ts`). */
import { describe, expect, it } from "vitest";

import { MarkdownStream, STYLE } from "../src/render.ts";

const ESC = "\u001b";
const sgr = (codes: string): string => `${ESC}[0m${ESC}[${codes}m`;
const OFF = `${ESC}[0m`;

/** Everything a stream prints for `chunks`, ended. */
function render(chunks: string[], width = 80): string {
  const md = new MarkdownStream(() => width);
  return chunks.map((c) => md.push(c)).join("") + md.end();
}

/** The same without the bridge's own sequences: what is on the screen. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex -- removing the sequences is the point
  return text.replace(/\u001b\[[0-9;]*m|\u001b\]8;;[^\u001b]*\u001b\\/g, "");
}

describe("MarkdownStream", () => {
  it("passes plain text through, word by word", () => {
    const md = new MarkdownStream(() => 80);
    expect(md.push("hello wor")).toBe("hello");
    expect(md.atLineStart).toBe(false);
    expect(md.push("ld\n")).toBe(" world\n");
    expect(md.atLineStart).toBe(true);
    expect(md.end()).toBe("");
  });

  it("styles bold, inline code and headings, and drops their marks", () => {
    expect(render(["a **b c** d\n"])).toBe(`a ${sgr(STYLE.bold)}b c${OFF} d\n`);
    expect(render(["run `ls -la` now\n"])).toBe(`run ${sgr(STYLE.code)}ls -la${OFF} now\n`);
    expect(render(["### Key Decisions\nnext\n"])).toBe(
      `${sgr(STYLE.heading)}Key Decisions${OFF}\nnext\n`,
    );
    // The marks may arrive split over chunks.
    expect(render(["a *", "*b*", "* c\n"])).toBe(`a ${sgr(STYLE.bold)}b${OFF} c\n`);
  });

  it("keeps what is not markdown: a lone star, a list, a hash without a space, a table", () => {
    for (const text of [
      "* item one\n",
      "2 * 3 = 6\n",
      "#hashtag\n",
      "| a | b |\n",
      "- [ ] todo\n",
    ]) {
      expect(render([text])).toBe(text);
    }
    // Indentation of a nested list stays.
    expect(render(["1. top\n   - nested\n"])).toBe("1. top\n   - nested\n");
  });

  it("prints a link as its text, opening file and web targets only", () => {
    const link = (url: string, text: string): string =>
      `${ESC}]8;;${url}${ESC}\\${sgr(STYLE.link)}${text}${ESC}]8;;${ESC}\\${OFF}`;
    expect(render(["see [shepherd.ts](file:///repo/src/shepherd.ts#L58-L76) now\n"])).toBe(
      `see ${link("file:///repo/src/shepherd.ts#L58-L76", "shepherd.ts")} now\n`,
    );
    expect(render(["[docs](https://example.com/a)\n"])).toBe(
      `${link("https://example.com/a", "docs")}\n`,
    );
    // Any other target: the text, styled, with nothing to open.
    expect(plain(render(["[x](javascript:alert)\n"]))).toBe("x\n");
    expect(render(["[x](javascript:alert)\n"])).not.toContain("]8;;j");
    // Not a link after all: as written.
    expect(render(["an [aside] here\n"])).toBe("an [aside] here\n");
    expect(render(["open [bracket\nnext\n"])).toBe("open [bracket\nnext\n");
  });

  it("prints fenced code as written, in the code style, its fence lines blank", () => {
    const out = render(["before\n```ts\nconst a = **1**;\n  # not a heading\n```\nafter\n"]);
    // A fence line leaves a blank line, which sets the code apart.
    expect(plain(out)).toBe("before\n\nconst a = **1**;\n  # not a heading\n\nafter\n");
    expect(out).toContain(`${sgr(STYLE.code)}const`);
  });

  it("reads an indented fence, a list item's code block, as a fence", () => {
    const out = render([
      "1. Run:\n   ```py\n   x = a ** b\n   y[i](z)\n   ```\n   then **stop**\n",
    ]);
    expect(plain(out)).toBe("1. Run:\n\n   x = a ** b\n   y[i](z)\n\n   then stop\n");
    expect(out).toContain(`${sgr(STYLE.code)}   x = a ** b`);
    // An indent with nothing after it yet is held, and is not text on the line.
    const md = new MarkdownStream(() => 80);
    expect(md.push("  ")).toBe("");
    expect(md.atLineStart).toBe(true);
    expect(plain(md.push("`a` b\n"))).toBe("  a b\n");
  });

  it("wraps at word boundaries and never inside a word", () => {
    const out = plain(render(["aaaa bbbb cccc dddd eeee ffff\n"], 20));
    expect(out).toBe("aaaa bbbb cccc dddd\neeee ffff\n");
    for (const line of out.split("\n")) expect(line.length).toBeLessThanOrEqual(20);
    // A word longer than the line is left to the terminal.
    expect(plain(render([`x ${"y".repeat(30)} z\n`], 20))).toBe(`x\n${"y".repeat(30)}\nz\n`);
    // Styles are closed before the break and opened again after it.
    expect(render(["**aaaa bbbb cccc dddd eeee**\n"], 20)).toBe(
      `${sgr(STYLE.bold)}aaaa bbbb cccc dddd${OFF}\n${sgr(STYLE.bold)}eeee${OFF}\n`,
    );
  });

  it("counts a wide character as two columns", () => {
    // Six words of two wide characters each: four columns a word, so four fit in 20.
    const out = plain(render(["語語 語語 語語 語語 語語 語語\n"], 20));
    expect(out).toBe("語語 語語 語語 語語\n語語 語語\n");
  });

  it("continues a wrapped list item under its text", () => {
    expect(plain(render(["   - aaaa bbbb cccc dddd eeee\n"], 20))).toBe(
      "   - aaaa bbbb cccc\n     dddd eeee\n",
    );
    expect(plain(render(["12. aaaa bbbb cccc dddd eeee\n"], 20))).toBe(
      "12. aaaa bbbb cccc\n    dddd eeee\n",
    );
    // An indented paragraph keeps its indent; the next line starts afresh.
    expect(plain(render(["  aaaa bbbb cccc dddd eeee\nffff\n"], 20))).toBe(
      "  aaaa bbbb cccc\n  dddd eeee\nffff\n",
    );
  });

  it("an unclosed mark ends with its line, and end() closes everything", () => {
    expect(render(["**never closed\nplain\n"])).toBe(
      `${sgr(STYLE.bold)}never closed${OFF}\nplain\n`,
    );
    const md = new MarkdownStream(() => 80);
    expect(md.push("half a [link](file:///x")).toBe("half a");
    expect(md.end()).toBe(" [link](file:///x");
    expect(md.push("**bold")).toBe("");
    expect(md.end()).toBe(`${sgr(STYLE.bold)}bold${OFF}`);
    // After end() the next text starts clean.
    md.restart();
    expect(md.push("ok\n")).toBe("ok\n");
  });
});
