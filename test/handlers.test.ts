import { describe, expect, it } from "vitest";

import { TerminalManager, readTextFile } from "../src/handlers.ts";

const SESSION = "s";

describe("terminal handlers", () => {
  it("rejects a relative cwd with invalid params", () => {
    const t = new TerminalManager("/tmp");
    expect(() => t.create({ sessionId: SESSION, command: "true", cwd: "relative/dir" })).toThrow(
      expect.objectContaining({ code: -32602 }),
    );
  });

  it("runs a command in the session cwd, captures output and the exit status", async () => {
    const t = new TerminalManager("/");
    const { terminalId } = t.create({
      sessionId: SESSION,
      command: "sh",
      args: ["-c", "pwd; echo err >&2; exit 3"],
    });
    const exit = await t.waitForExit({ sessionId: SESSION, terminalId });
    expect(exit).toEqual({ exitCode: 3, signal: null });
    const out = t.output({ sessionId: SESSION, terminalId });
    expect(out.output).toContain("/\n");
    expect(out.output).toContain("err");
    expect(out.truncated).toBe(false);
    expect(out.exitStatus).toEqual({ exitCode: 3, signal: null });
    t.release({ sessionId: SESSION, terminalId });
    expect(() => t.output({ sessionId: SESSION, terminalId })).toThrow();
  });
});

describe("fs handlers", () => {
  it("requires absolute paths", () => {
    expect(() => readTextFile({ sessionId: SESSION, path: "relative.txt" })).toThrow(
      expect.objectContaining({ code: -32602 }),
    );
  });
});
