// mods/: a mod folder is self-contained, so the code the mods share is copied
// (mods/AGENTS.md: "keep the copies in step"). This holds them to it.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const MODS = path.resolve(import.meta.dirname, "..", "mods");

/** A top-level declaration of a mod's file, from its first line to its closing brace. */
function block(mod: string, file: string, start: string): string {
  const text = readFileSync(path.join(MODS, mod, file), "utf8");
  const from = text.indexOf(`\n${start}`);
  expect(from, `${mod}/${file} has ${start}`).toBeGreaterThanOrEqual(0);
  const to = text.indexOf("\n}\n", from);
  expect(to, `${mod}/${file}: the end of ${start}`).toBeGreaterThan(from);
  return text.slice(from + 1, to + 3);
}

describe("the code the mods share", () => {
  it("has one Connection, copied", () => {
    const acp = block("acp", "bridge.js", "export class Connection");
    expect(block("shepherd", "bridge.js", "export class Connection")).toBe(acp);
    expect(block("swarm", "bridge.js", "export class Connection")).toBe(acp);
  });

  it("has one one-shot call, but for the client's name", () => {
    const name = /client: "[^"]+"/;
    const shepherd = block("shepherd", "bridge.js", "export async function call");
    const swarm = block("swarm", "bridge.js", "export async function call");
    expect(shepherd).toMatch(name);
    expect(swarm.replace(name, "")).toBe(shepherd.replace(name, ""));
  });

  it("has one configOption", () => {
    expect(block("shepherd", "bridge.js", "export function configOption")).toBe(
      block("acp", "bridge.js", "export function configOption"),
    );
  });

  it("reads the shepherd label one way", () => {
    expect(block("shepherd", "main.js", "function labelShepherd")).toBe(
      block("swarm", "main.js", "function labelShepherd"),
    );
  });

  it("has one spinner", () => {
    const spinner = (mod: string): string =>
      readFileSync(path.join(MODS, mod, "spinner.svg"), "utf8");
    expect(spinner("shepherd")).toBe(spinner("acp"));
    expect(spinner("swarm")).toBe(spinner("acp"));
  });
});

describe("the mock bridge", () => {
  it("answers every method the bridge does", () => {
    const root = path.resolve(MODS, "..");
    /** The `case "..."` labels of the request switch: from `case "hello"` to its `default:`. */
    const methods = (file: string): string[] => {
      const text = readFileSync(path.join(root, file), "utf8");
      const from = text.indexOf('case "hello":');
      const to = text.indexOf("default:", from);
      expect(from, file).toBeGreaterThanOrEqual(0);
      return [...text.slice(from, to).matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1]!).sort();
    };
    expect(methods("tools/mock-bridge.mjs")).toEqual(methods("src/bridge.ts"));
  });
});
