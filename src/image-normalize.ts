import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runNativeWorker } from "./native-worker.ts";

export const MAX_IMAGE_INPUT_BYTES = 16 * 1024 * 1024;
export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export function imageMatches(bytes: Buffer, mime: ImageMime): boolean {
  switch (mime) {
    case "image/png":
      return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "image/gif":
      return ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
  }
}

export interface NormalizedImage {
  bytes: Buffer;
  mimeType: ImageMime;
  resized: boolean;
  dimensions?: { originalWidth: number; originalHeight: number; width: number; height: number };
}

/** Bounded byte snapshot; originals are never modified. Preserve exact small images. */
export async function normalizeImage(
  bytes: Buffer,
  mime: ImageMime,
  budget: number,
): Promise<NormalizedImage> {
  if (!bytes.length || bytes.length > MAX_IMAGE_INPUT_BYTES || !imageMatches(bytes, mime))
    throw new Error("Invalid image contents or input larger than 16 MiB");
  if (budget <= 0) throw new Error("No remaining image budget");
  if (bytes.length <= budget) return { bytes, mimeType: mime, resized: false };
  if (mime !== "image/png" && mime !== "image/jpeg")
    throw new Error(
      "Oversized GIF/WebP is not reduced automatically; animation may be lost. Save a smaller image first.",
    );
  const dir = await mkdtemp(path.join(os.tmpdir(), "swarm-image-"));
  try {
    const input = path.join(dir, mime === "image/png" ? "original.png" : "original.jpg");
    await writeFile(input, bytes, { mode: 0o600, flag: "wx" });
    let raw: unknown;
    try {
      raw = await runNativeWorker("normalize.mjs", [input, dir, String(budget)], 12000);
    } catch (e) {
      throw new Error(
        "Cannot reduce image within budget: " +
          (e instanceof Error && e.message.startsWith("Native Wayland")
            ? e.message
            : "native image decoder unavailable, invalid image, or timeout"),
        { cause: e },
      );
    }
    const r = raw as Record<string, unknown>;
    const mimeType = r.mimeType;
    if (mimeType !== "image/png" && mimeType !== "image/jpeg")
      throw new Error("Invalid normalized image format");
    const file = path.join(dir, mimeType === "image/png" ? "normalized.png" : "normalized.jpg");
    const info = await stat(file);
    if (!info.isFile() || info.size < 1 || info.size > budget)
      throw new Error("Normalized image exceeds budget");
    const output = await readFile(file);
    if (output.length !== info.size || !imageMatches(output, mimeType))
      throw new Error("Invalid normalized image");
    const dims = ["originalWidth", "originalHeight", "width", "height"] as const;
    if (!dims.every((k) => typeof r[k] === "number" && Number.isInteger(r[k]) && Number(r[k]) > 0))
      throw new Error("Invalid normalized dimensions");
    return {
      bytes: output,
      mimeType,
      resized: true,
      dimensions: {
        originalWidth: Number(r.originalWidth),
        originalHeight: Number(r.originalHeight),
        width: Number(r.width),
        height: Number(r.height),
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
