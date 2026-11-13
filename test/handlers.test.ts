import { describe, expect, it } from "vitest";

import { TerminalManager, readTextFile } from "../src/handlers.ts";
import { RingBuffer } from "../src/ring.ts";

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

  it.skipIf(process.platform === "win32")(
    "release ends what the command left running in its group",
    async () => {
      const t = new TerminalManager("/");
      const { terminalId } = t.create({
        sessionId: SESSION,
        command: "sh",
        args: ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"],
      });
      await t.waitForExit({ sessionId: SESSION, terminalId });
      let pid = 0;
      for (let i = 0; i < 50 && !pid; i++) {
        pid = Number(t.output({ sessionId: SESSION, terminalId }).output.trim());
        if (!pid) await new Promise((r) => setTimeout(r, 20));
      }
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
      t.release({ sessionId: SESSION, terminalId });
      let alive = true;
      for (let i = 0; i < 100 && alive; i++) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 20));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    },
  );

  it("keeps the last bytes over the limit, cut at a character", async () => {
    const t = new TerminalManager("/");
    const { terminalId } = t.create({
      sessionId: SESSION,
      command: "printf",
      args: ["%s", "語😀abc"],
      outputByteLimit: 6, // the cut falls after the first byte of the emoji
    });
    await t.waitForExit({ sessionId: SESSION, terminalId });
    expect(t.output({ sessionId: SESSION, terminalId })).toMatchObject({
      output: "abc",
      truncated: true,
    });
  });
});

describe("RingBuffer", () => {
  it("drops the bytes a cut leaves of a character, wherever it falls", () => {
    const bytes = Buffer.from("語😀abc"); // 3 + 4 + 3 bytes
    const want = ["語😀abc", "😀abc", "😀abc", "😀abc", "abc", "abc", "abc", "abc", "bc"];
    for (let keep = 10; keep >= 2; keep--) {
      const ring = new RingBuffer(keep);
      ring.append(bytes.subarray(0, 4));
      ring.append(bytes.subarray(4));
      expect(ring.toString(), `capacity ${keep}`).toBe(want[10 - keep]);
      expect(ring.truncated).toBe(keep < 10);
    }
    const whole = new RingBuffer(64);
    whole.append(bytes);
    expect(whole.tail(6)).toBe("abc");
    expect(whole.truncated).toBe(false);
  });
});

describe("fs handlers", () => {
  it("requires absolute paths", () => {
    expect(() => readTextFile({ sessionId: SESSION, path: "relative.txt" })).toThrow(
      expect.objectContaining({ code: -32602 }),
    );
  });
});
