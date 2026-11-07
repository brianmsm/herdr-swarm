import { describe, expect, it } from "vitest";

import { PASTE_END, PASTE_START, PromptReader } from "../src/stdin.ts";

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
