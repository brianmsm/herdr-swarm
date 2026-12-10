import { afterEach, describe, expect, it } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, readdir, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  availablePreviews,
  createPreview,
  discardPreview,
  PREVIEW_DIR,
} from "../src/attachment-preview.ts";

type Attachment = { name: string; kind: "image" | "file"; preview?: string };
const { readSent, displayAttachmentText, previewAsset } = (await import(
  pathToFileURL(path.resolve(import.meta.dirname, "../mods/acp/attachments.js")).href
)) as {
  readSent(data: unknown, identity: string): Map<number, Attachment[]>;
  displayAttachmentText(text: string, files: Attachment[]): string;
  previewAsset(id: string, large?: boolean): string | null;
};

const files: Attachment[] = [
  { name: "clipboard.png", kind: "image", preview: "preview-a1B2c3" },
  { name: 'report "v1".pdf', kind: "file" },
];
describe("acknowledged turn attachment presentation", () => {
  it("uses only the exact live bridge identity, not guessed replay turns", () => {
    const ledger = { identity: "bridge-a", records: [{ turn: 7, files }] };
    expect(readSent(ledger, "bridge-a").get(7)).toEqual(files);
    expect(readSent(ledger, "bridge-b").size).toBe(0);
    expect(
      readSent(
        {
          identity: "bridge-a",
          records: [{ turn: 7, files: [{ ...files[0], preview: "../../secret" }] }],
        },
        "bridge-a",
      ).size,
    ).toBe(0);
  });
  it("strips only a known generated summary, never a user's own unmatched text", () => {
    const suffix =
      'Attachments:\n- image: "clipboard.png" (automatically reduced)\n- file reference: ' +
      JSON.stringify(files[1]!.name);
    expect(displayAttachmentText("Describe this\n\n" + suffix, files)).toBe("Describe this");
    expect(displayAttachmentText(suffix, files)).toBe("");
    expect(displayAttachmentText("User-written Attachments:\n- image: foo", files)).toBe(
      "User-written Attachments:\n- image: foo",
    );
    expect(displayAttachmentText(suffix, [files[0]!])).toBe(suffix);
    expect(displayAttachmentText("Original\n\n" + suffix + "\nOther text", files)).toContain(
      "Other text",
    );
  });
  it("uses fixed relative private raster assets only", () => {
    expect(previewAsset("preview-a1B2c3")).toBe(".swarm-previews/preview-a1B2c3/thumb.png");
    expect(previewAsset("preview-a1B2c3", true)).toBe(".swarm-previews/preview-a1B2c3/detail.png");
    expect(previewAsset("https://example.com/image.png")).toBeNull();
    expect(previewAsset("../a")).toBeNull();
  });
});

let dir: string | undefined;
afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});
function chunk(type: string, data: Buffer) {
  const h = Buffer.alloc(8),
    t = Buffer.alloc(4);
  h.writeUInt32BE(data.length);
  h.write(type, 4);
  t.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([h, data, t]);
}
function fixture(w: number, h: number) {
  const hdr = Buffer.alloc(13);
  hdr.writeUInt32BE(w);
  hdr.writeUInt32BE(h, 4);
  hdr[8] = 8;
  hdr[9] = 2;
  const row = Buffer.alloc(w * 3 + 1);
  for (let i = 1; i < row.length; i += 3) {
    row[i] = 12;
    row[i + 1] = 130;
    row[i + 2] = 240;
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", hdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
describe("bounded private preview files", () => {
  it("does not decode non-images and rejects unowned IDs", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "swarm-preview-test-"));
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "hello");
    expect(await createPreview(dir, file)).toBeNull();
    await expect(discardPreview(dir, "../notes.txt")).rejects.toThrow("Invalid preview ID");
    expect(await readFile(file, "utf8")).toBe("hello");
  });
  it("expires old private copies and leaves unrelated files intact", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "swarm-preview-test-"));
    const cache = path.join(dir, PREVIEW_DIR),
      old = path.join(cache, "preview-123abc");
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, "thumb.png"), "synthetic");
    await writeFile(path.join(old, "detail.png"), "synthetic");
    await writeFile(path.join(cache, "unrelated.txt"), "keep");
    const past = new Date(Date.now() - 8 * 86400000);
    await utimes(old, past, past);
    expect(await availablePreviews(dir)).toEqual([]);
    expect(await readdir(cache)).toEqual(["unrelated.txt"]);
  });
  it.skipIf(
    !process.env.HERDR_SWARM_CLIPBOARD_NODE && Number(process.versions.node.split(".")[0]) < 26,
  )(
    "creates dimension-bounded private PNGs, not the original",
    async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "swarm-preview-test-"));
      const bytes = fixture(1600, 1000),
        source = path.join(dir, "original.png");
      await writeFile(source, bytes);
      const id = await createPreview(dir, source);
      expect(id).toMatch(/^preview-/);
      const base = path.join(dir, PREVIEW_DIR, id!);
      for (const [name, maxPixels, maxBytes] of [
        ["thumb.png", 320, 192 * 1024],
        ["detail.png", 1280, 1024 * 1024],
      ] as const) {
        const p = path.join(base, name),
          data = await readFile(p);
        expect(Math.max(data.readUInt32BE(16), data.readUInt32BE(20))).toBeLessThanOrEqual(
          maxPixels,
        );
        expect(data.length).toBeLessThanOrEqual(maxBytes);
        expect((await stat(p)).mode & 0o077).toBe(0);
      }
      expect(await readdir(base)).toEqual(["detail.png", "thumb.png"]);
      expect(await availablePreviews(dir)).toEqual([id]);
      await discardPreview(dir, id!);
      expect(await availablePreviews(dir)).toEqual([]);
      expect(await readFile(source)).toEqual(bytes);
    },
    20000,
  );
});
