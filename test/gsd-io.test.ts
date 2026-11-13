// src/gsd/io.ts: the runner the GSD rules and the triage backends reach programs through.

import { describe, expect, it } from "vitest";

import { nodeRunner } from "../src/gsd/io.ts";

const node = process.execPath;
const sleeper = [node, "-e", "setTimeout(() => {}, 30000)"];

describe("nodeRunner", () => {
  it("answers with the exit code and the output, whatever the code", async () => {
    const script =
      "process.stdin.on('data', (d) => process.stdout.write(d)).on('end', () => process.exit(3))";
    expect(await nodeRunner([node, "-e", script], { timeoutMs: 10_000, input: "hi" })).toEqual({
      code: 3,
      stdout: "hi",
      stderr: "",
    });
  });

  it("rejects for a program that cannot start, and for no program at all", async () => {
    await expect(nodeRunner(["/no/such/program"], { timeoutMs: 1000 })).rejects.toThrow(/ENOENT/);
    await expect(nodeRunner([], { timeoutMs: 1000 })).rejects.toThrow("empty argv");
  });

  it("tells a run past the timeout from one its caller stopped", async () => {
    await expect(nodeRunner(sleeper, { timeoutMs: 100 })).rejects.toThrow(/timed out after 100 ms/);
    const stop = new AbortController();
    const run = nodeRunner(sleeper, { timeoutMs: 20_000, signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    await expect(run).rejects.toThrow(/was stopped$/);
  });
});
