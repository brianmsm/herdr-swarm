import { afterEach, describe, expect, it, vi } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discardClipboard, parseClipboardFiles } from "../src/clipboard.ts";
import { MAX_IMAGE_INPUT_BYTES, normalizeImage } from "../src/image-normalize.ts";
import { preparePromptFiles, MAX_IMAGE_BYTES } from "../src/prompt-files.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=",
  "base64",
);
function chunk(type: string, data: Buffer) {
  const head = Buffer.alloc(8),
    tail = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  head.write(type, 4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
  return Buffer.concat([head, data, tail]);
}
function noisePng(w: number, h: number) {
  const hdr = Buffer.alloc(13);
  hdr.writeUInt32BE(w);
  hdr.writeUInt32BE(h, 4);
  hdr[8] = 8;
  hdr[9] = 2;
  const raw = randomBytes(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", hdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
afterEach(() => vi.unstubAllEnvs());
describe("clipboard staging", () => {
  it("accepts local file lists without interpreting ordinary prose or deleting originals", () => {
    expect(
      parseClipboardFiles(
        Buffer.from("# comment\r\nfile:///tmp/a%20b.png\r\nfile:///tmp/%C3%A9.txt\r\n"),
      ),
    ).toEqual(["/tmp/a b.png", "/tmp/é.txt"]);
    expect(parseClipboardFiles(Buffer.from("copy\nfile:///tmp/a\n"), true)).toEqual(["/tmp/a"]);
    for (const text of [
      "https://example.com/a",
      "file://remote/tmp/a",
      "/tmp/plain",
      "file:///tmp/a%0Ab",
      "file:///tmp/a?x=1",
      "file:///tmp/a#x",
    ])
      expect(() => parseClipboardFiles(Buffer.from(text))).toThrow();
  });
  it("discards only owned staged paths", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "swarm-clipboard-test-"));
    vi.stubEnv("HOME", home);
    try {
      const root = path.join(home, ".herdr", "swarm", "clipboard");
      await mkdir(root, { recursive: true, mode: 0o700 });
      const owned = await mkdtemp(path.join(root, "paste-"));
      const temp = path.join(owned, "clipboard.png"),
        original = path.join(home, "original.png");
      await writeFile(temp, png);
      await writeFile(original, png);
      await expect(discardClipboard(original)).rejects.toThrow("Not an owned");
      await discardClipboard(temp);
      await expect(stat(owned)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(original)).toEqual(png);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it("keeps a small image byte-for-byte, rejects unsupported reduction and unsafe input", async () => {
    expect(await normalizeImage(png, "image/png", MAX_IMAGE_BYTES)).toEqual({
      bytes: png,
      mimeType: "image/png",
      resized: false,
    });
    await expect(
      normalizeImage(Buffer.alloc(MAX_IMAGE_INPUT_BYTES + 1), "image/png", MAX_IMAGE_BYTES),
    ).rejects.toThrow();
    await expect(normalizeImage(Buffer.from("GIF89a"), "image/gif", 1)).rejects.toThrow(
      "animation",
    );
  });
  // Native compression is optional; CI on Node 22 does not need system libraries.
  it.skipIf(
    !process.env.HERDR_SWARM_CLIPBOARD_NODE && Number(process.versions.node.split(".")[0]) < 26,
  )(
    "reduces a valid oversized PNG and preserves originals across the aggregate budget",
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "swarm-image-test-"));
      try {
        const bytes = noisePng(1600, 1400);
        expect(bytes.length).toBeGreaterThan(MAX_IMAGE_BYTES);
        const original = path.join(dir, "large.png");
        await writeFile(original, bytes);
        const hash = createHash("sha256").update(bytes).digest("hex");
        const result = await normalizeImage(bytes, "image/png", MAX_IMAGE_BYTES);
        expect(result.resized).toBe(true);
        expect(result.bytes.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
        expect(result.dimensions).toMatchObject({ originalWidth: 1600, originalHeight: 1400 });
        const second = path.join(dir, "second.png"),
          third = path.join(dir, "third.png");
        await writeFile(second, bytes);
        await writeFile(third, bytes);
        const prepared = await preparePromptFiles([original, second, third], true);
        const images = prepared.blocks.filter((b) => b.type === "image");
        expect(images).toHaveLength(3);
        expect(
          images.reduce((n, b) => n + Buffer.from(b.data, "base64").length, 0),
        ).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(prepared.labels.every((s) => s.includes("automatically reduced"))).toBe(true);
        expect(
          createHash("sha256")
            .update(await readFile(original))
            .digest("hex"),
        ).toBe(hash);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30000,
  );
});
