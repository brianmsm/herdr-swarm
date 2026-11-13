import { describe, expect, it } from "vitest";

import { capTail } from "../src/swarm.ts";
import { errorMessage, formatTable, tailChars, toError } from "../src/util.ts";

describe("formatTable", () => {
  it("pads every column but the last and leaves no trailing spaces", () => {
    expect(
      formatTable([
        ["A", "LONGER", "C"],
        ["wide cell", "x", ""],
        ["y", "z", "the last column is never padded"],
      ]),
    ).toBe(
      [
        "A          LONGER  C",
        "wide cell  x",
        "y          z       the last column is never padded",
      ].join("\n"),
    );
    expect(formatTable([])).toBe("");
  });
});

describe("errorMessage", () => {
  it("is an error's message, or the string form of anything else", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(undefined)).toBe("undefined");
  });
});

describe("toError", () => {
  it("keeps an Error and wraps anything else", () => {
    const err = new Error("boom");
    expect(toError(err)).toBe(err);
    expect(toError("plain").message).toBe("plain");
  });
});

describe("tailChars", () => {
  it("keeps the last characters and never half of a surrogate pair", () => {
    expect(tailChars("abcdef", 9)).toBe("abcdef");
    expect(tailChars("abcdef", 2)).toBe("ef");
    expect(tailChars("ab😀cd", 3)).toBe("cd");
    expect(tailChars("ab😀cd", 4)).toBe("😀cd");
  });
});

describe("capTail", () => {
  it("keeps the tail, marked, and never half of a surrogate pair", () => {
    expect(capTail("abcdef", 6)).toBe("abcdef");
    expect(capTail("abcdef", 3)).toBe("[truncated]\ndef");
    // The cut falls between the two code units of the emoji: it goes whole.
    expect(capTail("ab😀cd", 3)).toBe("[truncated]\ncd");
    expect(capTail("ab😀cd", 4)).toBe("[truncated]\n😀cd");
  });
});
