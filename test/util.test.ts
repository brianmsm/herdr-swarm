import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { capTail } from "../src/swarm.ts";
import {
  errorMessage,
  formatTable,
  positiveNumber,
  tailChars,
  toError,
  tokenMatches,
  withTimeout,
  writePrivateFile,
} from "../src/util.ts";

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

describe("withTimeout", () => {
  it("passes the answer or the failure through, and gives up after the time", async () => {
    expect(await withTimeout(Promise.resolve(7), 1000)).toBe(7);
    await expect(withTimeout(Promise.reject(new Error("boom")), 1000)).rejects.toThrow("boom");
    await expect(withTimeout(new Promise(() => undefined), 20)).rejects.toThrow(
      "no answer within 0.02 s",
    );
  });
});

describe("writePrivateFile", () => {
  it("writes mode 0600 in a directory it makes, and leaves no temp file", () => {
    const root = mkdtempSync(join(tmpdir(), "private-"));
    try {
      const file = join(root, "made", "here", "a.token");
      writePrivateFile(file, "one");
      writePrivateFile(file, "two");
      expect(readFileSync(file, "utf8")).toBe("two");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "made", "here")).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(root, "made", "here"))).toEqual(["a.token"]);
      // A write that cannot finish (the target is a directory) leaves nothing behind.
      expect(() => writePrivateFile(join(root, "made"), "x")).toThrow();
      expect(readdirSync(root)).toEqual(["made"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tokenMatches", () => {
  it("takes the token only, whole", () => {
    expect(tokenMatches("s3cret", "s3cret")).toBe(true);
    expect(tokenMatches("s3cre", "s3cret")).toBe(false);
    expect(tokenMatches("s3crex", "s3cret")).toBe(false);
    expect(tokenMatches("", "s3cret")).toBe(false);
    expect(tokenMatches(null, "s3cret")).toBe(false);
  });
});

describe("positiveNumber", () => {
  it("reads a flag's value, falls back when there is none, and refuses the rest", () => {
    expect(positiveNumber("timeout", "2.5", 600)).toBe(2.5);
    expect(positiveNumber("timeout", undefined, 600)).toBe(600);
    expect(() => positiveNumber("timeout", "0", 600)).toThrow(
      "--timeout must be a positive number, not 0",
    );
    expect(() => positiveNumber("idle-timeout", "soon", 600, "seconds")).toThrow(
      "--idle-timeout must be a positive number of seconds, not soon",
    );
  });
});
