import { describe, expect, it } from "vitest";

import { LineEditor, PASTE_END, PASTE_START, PromptReader } from "../src/stdin.ts";

function reader(cap?: number): { prompts: string[]; r: PromptReader } {
  const prompts: string[] = [];
  const r = new PromptReader((t) => prompts.push(t), cap);
  return { prompts, r };
}

describe("PromptReader", () => {
  it("emits one prompt per non-empty line for \\n, \\r\\n and \\r", () => {
    const { prompts, r } = reader();
    r.feed("one\n  two  \r\n\n   \nthree\rfour");
    expect(prompts).toEqual(["one", "two", "three"]);
    r.feed("\n");
    expect(prompts).toEqual(["one", "two", "three", "four"]);
  });

  it("treats a bracketed paste as one prompt with inner newlines kept", () => {
    const { prompts, r } = reader();
    r.feed(`${PASTE_START}  line one\nline two\n\nlast  ${PASTE_END}`);
    expect(prompts).toEqual(["line one\nline two\n\nlast"]);
    r.feed("\r");
    expect(prompts).toEqual(["line one\nline two\n\nlast"]);
  });

  it("handles the exact hc template paste followed by Enter 200 ms later", async () => {
    const { prompts, r } = reader();
    const body =
      '<hc from="t5" reach="hc send t5 when done or stuck">Body line one.\nBody line two.\n\nthe task text</hc>';
    r.feed(`${PASTE_START}${body}${PASTE_END}`);
    expect(prompts).toEqual([body]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    r.feed("\r");
    expect(prompts).toEqual([body]);
  });

  it("buffers markers split across chunks", () => {
    const { prompts, r } = reader();
    r.feed("\x1b[2");
    r.feed("00~a\nb");
    expect(prompts).toEqual([]);
    r.feed("\x1b[20");
    expect(prompts).toEqual([]);
    r.feed("1~\r");
    expect(prompts).toEqual(["a\nb"]);
  });

  it("keeps text typed before the paste as the prompt's beginning", () => {
    const { prompts, r } = reader();
    r.feed(`fix this: ${PASTE_START}x = 1\ny = 2${PASTE_END}\n`);
    expect(prompts).toEqual(["fix this: x = 1\ny = 2"]);
  });

  it("mixes a paste with typed lines before and after", () => {
    const { prompts, r } = reader();
    r.feed(`typed\n${PASTE_START}pasted\nblock${PASTE_END}\rafter\n`);
    expect(prompts).toEqual(["typed", "pasted\nblock", "after"]);
  });

  it("ignores an empty paste", () => {
    const { prompts, r } = reader();
    r.feed(`${PASTE_START}  \n \n${PASTE_END}\nnext\n`);
    expect(prompts).toEqual(["next"]);
  });

  it("keeps a multibyte character split across chunks intact", () => {
    const { prompts, r } = reader();
    const euro = Buffer.from("\u20ac", "utf8");
    expect(euro).toHaveLength(3);
    r.feed(Buffer.concat([Buffer.from("cost: "), euro.subarray(0, 2)]));
    expect(prompts).toEqual([]);
    r.feed(Buffer.concat([euro.subarray(2), Buffer.from("\n")]));
    expect(prompts).toEqual(["cost: \u20ac"]);
    // The four bytes of an astral character, one per chunk, then end of input.
    for (const byte of Buffer.from("\u{1f600}", "utf8")) r.feed(Buffer.from([byte]));
    r.end();
    expect(prompts).toEqual(["cost: \u20ac", "\u{1f600}"]);
  });

  it("flushes on overflow and at end of input", () => {
    const { prompts, r } = reader(10);
    r.feed("abcdefghijklmnop");
    expect(prompts).toEqual(["abcdefghijklmnop"]);
    r.feed(`${PASTE_START}0123456789abc`);
    expect(prompts).toEqual(["abcdefghijklmnop", "0123456789abc"]);
    r.feed(`tail${PASTE_END}`);
    expect(prompts).toEqual(["abcdefghijklmnop", "0123456789abc", "tail"]);
    r.feed("no newline");
    r.end();
    expect(prompts.at(-1)).toBe("no newline");
  });
});

describe("LineEditor", () => {
  const prompts = (cooked: string): string[] => {
    const out: string[] = [];
    new PromptReader((t) => out.push(t)).feed(cooked);
    return out;
  };

  it("echoes typed text and ends a line on Enter, once for a CR LF pair", () => {
    const ed = new LineEditor();
    expect(ed.feed("hi")).toEqual({ echo: "hi", cooked: "", interrupt: false });
    expect(ed.feed("\r\n")).toEqual({ echo: "\n", cooked: "hi\n", interrupt: false });
    expect(ed.feed("\n")).toEqual({ echo: "\n", cooked: "\n", interrupt: false });
    // The line under way, for a prompt mark drawn again after other output took the line.
    ed.feed("rm -rf bu");
    expect(ed.text).toBe("rm -rf bu");
    ed.feed("\r");
    expect(ed.text).toBe("");
  });

  it("edits the line with backspace and Ctrl-U", () => {
    const ed = new LineEditor();
    const a = ed.feed("abé\x7f\x7f\x7f\x7fxy\x15z\r");
    expect(a.cooked).toBe("z\n");
    // Three erased, a fourth backspace on an empty line does nothing, two more by Ctrl-U.
    expect(a.echo).toBe(`abé${"\b \b".repeat(3)}xy\b\b  \b\bz\n`);
  });

  it("erases a wide character by its two columns, and a mark with its character", () => {
    const ed = new LineEditor();
    // 語 is two columns; e + U+0301 is one character on screen.
    const a = ed.feed("a語\x7fe\u0301\x7f語語\x15\r");
    // Ctrl-U took the whole line, "a" included: five columns.
    expect(a.cooked).toBe("\n");
    const wide = "\b\b  \b\b";
    expect(a.echo).toBe(
      `a語${wide}e\u0301\b \b語語${"\b".repeat(5)}${" ".repeat(5)}${"\b".repeat(5)}\n`,
    );
  });

  it("shows a paste as its text, without the marks, and hands it on as one prompt", () => {
    const ed = new LineEditor();
    const a = ed.feed(`pre ${PASTE_START}one\r\ntwo\x1b[31m${PASTE_END}\r`);
    expect(a.echo).toBe("pre one\ntwo[31m\n\n");
    expect(a.echo).not.toContain("\x1b");
    expect(prompts(a.cooked)).toEqual(["pre one\r\ntwo\x1b[31m"]);
  });

  it("holds a mark or a sequence split across chunks", () => {
    const ed = new LineEditor();
    let echo = "";
    let cooked = "";
    for (const part of ["\x1b[20", "0~ab", "c\x1b[2", "01~", "\x1b", "[A", "x\r"]) {
      const r = ed.feed(part);
      echo += r.echo;
      cooked += r.cooked;
    }
    expect(echo).toBe("abc\nx\n");
    expect(prompts(cooked)).toEqual(["abc", "x"]);
  });

  it("drops arrows and other control input, reports Ctrl-C, and joins split UTF-8", () => {
    const ed = new LineEditor();
    expect(ed.feed("a\x1b[Ab\x1bOc\x01\x03")).toEqual({ echo: "ab", cooked: "", interrupt: true });
    const bytes = Buffer.from("é");
    expect(ed.feed(bytes.subarray(0, 1)).echo).toBe("");
    expect(ed.feed(bytes.subarray(1)).echo).toBe("é");
  });
});
