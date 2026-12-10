import { describe, expect, it } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import { ReplayMedia, replayAppHome } from "../src/replay-media.ts";
import { StateStore } from "../src/state.ts";

function png(value: number) {
  function chunk(name: string, bytes: Buffer) {
    const header = Buffer.alloc(8),
      tail = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    header.write(name, 4);
    tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(name), bytes])));
    return Buffer.concat([header, bytes, tail]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, value, 0, 0]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const wrapper = (bytes: Buffer) =>
  "[@image](data:image/png;base64," + bytes.toString("base64") + ")";
describe("native replay attachments", () => {
  it("uses actual replay bytes, not old turn IDs or matching filenames", () => {
    const r = new ReplayMedia();
    const a = png(23),
      b = png(97);
    const text = 'Same prompt\n\nAttachments:\n- image: "clipboard.png"';
    expect(
      r.capture(3, { type: "image", mimeType: "image/png", data: a.toString("base64") }, false),
    ).toBe(true);
    expect(r.capture(17, { type: "text", text: wrapper(b) }, true)).toBe(true);
    r.finish([
      { turn: 3, role: "user", text },
      { turn: 17, role: "user", text },
    ]);
    expect(r.records[3]).toEqual([{ kind: "image", name: "clipboard.png", bytes: a.length }]);
    expect(r.records[17]).toEqual([{ kind: "image", name: "clipboard.png", bytes: b.length }]);
    expect(r.takeJobs()).toEqual([
      { turn: 17, index: 0, mime: "image/png", bytes: b },
      { turn: 3, index: 0, mime: "image/png", bytes: a },
    ]);
    expect(r.takeJobs()).toEqual([]);
    expect(JSON.stringify(r.records)).not.toContain(a.toString("base64"));
  });
  it("does not interpret ordinary text or fetch remote or local files", () => {
    const r = new ReplayMedia();
    for (const text of [
      "ordinary prose " + wrapper(png(1)),
      wrapper(png(2)) + "\nmore prose",
      "[@image](https://example.test/a.png)",
      "[@file](file://remote/a.txt)",
    ])
      expect(r.capture(1, { type: "text", text }, true)).toBe(false);
    expect(r.capture(1, { type: "text", text: wrapper(png(2)) }, false)).toBe(false);
    expect(r.capture(1, { type: "text", text: "[@notes.txt](file:///tmp/notes.txt)" }, true)).toBe(
      true,
    );
    expect(
      r.capture(
        1,
        { type: "resource_link", uri: "file:///nonexistent.pdf", name: "other.pdf" },
        false,
      ),
    ).toBe(true);
    expect(r.records[1]).toEqual([
      { kind: "file", name: "notes.txt" },
      { kind: "file", name: "other.pdf" },
    ]);
    expect(r.takeJobs()).toEqual([]);
  });
  it("keeps image-only rows and does not fabricate a preview for invalid media", () => {
    const r = new ReplayMedia(),
      s = new StateStore();
    expect(r.capture(2, { type: "text", text: "[@image](data:image/png;base64,AAAA)" }, true)).toBe(
      true,
    );
    s.ensureReplayUser(2);
    s.ensureReplayUser(2);
    r.finish(s.state.transcript);
    expect(s.state.transcript).toEqual([{ turn: 2, role: "user", text: "" }]);
    expect(r.records[2]).toEqual([{ kind: "image", name: "Image.png" }]);
    expect(r.takeJobs()).toEqual([]);
  });
  it("only adopts a complete summary with the same media kinds and resource names", () => {
    const r = new ReplayMedia(),
      a = png(3);
    r.capture(1, { type: "image", mimeType: "image/png", data: a.toString("base64") }, false);
    r.capture(1, { type: "resource_link", uri: "file:///tmp/doc", name: "doc" }, false);
    r.finish([
      {
        turn: 1,
        role: "user",
        text: 'Attachments:\n- image: "not-associated.png"\n- file reference: "different-doc"',
      },
    ]);
    expect(r.records[1]![0]!.name).toBe("Image.png");
    r.finish([
      {
        turn: 1,
        role: "user",
        text: 'Attachments:\n- image: "actual.png" (automatically reduced)\n- file reference: "doc"',
      },
    ]);
    expect(r.records[1]![0]!.name).toBe("actual.png");
    r.finish([]);
    expect(r.records).toEqual({});
    expect(r.takeJobs()).toEqual([]);
  });
  it("bounds metadata and image preparation queue", () => {
    const r = new ReplayMedia(),
      b = png(4);
    for (let i = 1; i <= 180; i++)
      for (let n = 0; n < 10; n++)
        r.capture(i, { type: "image", mimeType: "image/png", data: b.toString("base64") }, false);
    expect(Object.keys(r.records)).toHaveLength(128);
    expect(r.records[180]).toHaveLength(8);
    const jobs = r.takeJobs();
    expect(jobs).toHaveLength(32);
    expect(jobs[0]!.turn).toBe(180);
  });
  it("uses the documented Herdr app home selection", () => {
    expect(replayAppHome("/tmp/home", {})).toBe("/tmp/home/.config/herdr-app");
    expect(replayAppHome("/tmp/home", { XDG_CONFIG_HOME: "/tmp/config" })).toBe(
      "/tmp/config/herdr-app",
    );
    expect(replayAppHome("/tmp/home", { HERDR_APP_HOME: "/tmp/app" })).toBe("/tmp/app");
  });
});
