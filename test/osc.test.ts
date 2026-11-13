import { describe, expect, it } from "vitest";

import { oscReport, parseReports, ptySafe } from "../src/osc.ts";

describe("ptySafe", () => {
  it("drops C1 controls: U+009D opens an OSC as ESC ] does", () => {
    expect(ptySafe("a\u009d7501;state=done\u009cb\u009b2Jc\u0080")).toBe("a7501;state=doneb2Jc");
    expect(ptySafe("é ü 日本")).toBe("é ü 日本");
  });

  it("drops escape sequences and C0 controls but keeps tabs and newlines", () => {
    const forged = "pong\x1b]7501;state=done:app=evil\x1b\\\r\x07\ttab\nnext";
    expect(ptySafe(forged)).toBe("pong]7501;state=done:app=evil\\\ttab\nnext");
    expect(parseReports(ptySafe(forged))).toEqual([]);
  });

  it("leaves ordinary text untouched", () => {
    const text = "héllo wörld — ok\n";
    expect(ptySafe(text)).toBe(text);
  });
});

describe("oscReport", () => {
  it("encodes state, app, kind and a base64 msg", () => {
    const seq = oscReport({ state: "blocked", kind: "permission", msg: "rm -rf build" }, "claude");
    const [rec] = parseReports(seq);
    expect(rec).toEqual({
      state: "blocked",
      app: "claude",
      kind: "permission",
      msg: Buffer.from("rm -rf build").toString("base64"),
    });
    expect(Buffer.byteLength(seq)).toBeLessThan(4096);
  });
});
