import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { ERR, RpcError } from "./rpc-server.ts";
import {
  MAX_IMAGE_INPUT_BYTES,
  normalizeImage,
  imageMatches,
  type ImageMime,
} from "./image-normalize.ts";

export const MAX_FILES = 8;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_MIMES: Record<string, ImageMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function invalid(message: string): never {
  throw new RpcError(ERR.invalidParams, message);
}

/** Read a bounded regular image. Never read a FIFO, device, or an unbounded file. */
async function imageBytes(file: string, mime: ImageMime): Promise<Buffer> {
  const max = MAX_IMAGE_INPUT_BYTES;
  // The caller already checked stat; check the opened handle as well.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > max) {
      invalid("Image exceeds the attachment size limit or is not a regular file");
    }
    const buf = Buffer.alloc(info.size + 1);
    let at = 0;
    while (at < buf.length) {
      const { bytesRead } = await handle.read(buf, at, buf.length - at, null);
      if (!bytesRead) break;
      at += bytesRead;
    }
    if (at !== info.size) invalid("Image changed while reading; attach it again");
    const bytes = buf.subarray(0, at);
    if (!imageMatches(bytes, mime)) invalid("Image contents do not match its file extension");
    return bytes;
  } finally {
    await handle.close();
  }
}

export interface PreparedFiles {
  blocks: ContentBlock[];
  labels: string[];
}

/**
 * Paths are on the bridge's machine. Ordinary files are ACP resource links,
 * not uploads; image bytes are included only when the agent advertised image
 * support. The authenticated client explicitly selects each path.
 */
export async function preparePromptFiles(
  value: unknown,
  supportsImages: boolean,
): Promise<PreparedFiles> {
  if (
    !Array.isArray(value) ||
    value.length > MAX_FILES ||
    !value.every(
      (file: unknown): file is string =>
        typeof file === "string" &&
        file.length <= 4096 &&
        path.isAbsolute(file) &&
        [...file].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127),
    )
  ) {
    invalid(
      `files must contain at most ${MAX_FILES} absolute file paths without control characters`,
    );
  }
  const files = value as string[];
  const blocks: ContentBlock[] = [];
  const labels: string[] = [];
  let budget = MAX_TOTAL_IMAGE_BYTES;
  // Share the total budget across the selected images without reducing
  // small inputs unnecessarily. Validate file sizes again on the open handle.
  const entries = [...new Set(files)];
  const sizes: number[] = [];
  if (supportsImages) {
    for (const file of entries) {
      if (!IMAGE_MIMES[path.extname(file).toLowerCase()]) continue;
      const info = await stat(file).catch(() =>
        invalid(`Cannot read attachment ${JSON.stringify(path.basename(file))}`),
      );
      if (!info.isFile() || info.size === 0 || info.size > MAX_IMAGE_INPUT_BYTES)
        invalid("Invalid image file or input exceeds 16 MiB");
      sizes.push(info.size);
    }
  }
  let lo = 1,
    hi = MAX_IMAGE_BYTES;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sizes.reduce((total, size) => total + Math.min(size, mid), 0) <= MAX_TOTAL_IMAGE_BYTES)
      lo = mid;
    else hi = mid - 1;
  }
  const imageBudget = lo;
  for (const file of entries) {
    const name = path.basename(file);
    try {
      const info = await stat(file);
      if (!info.isFile()) invalid("Attachment is not a regular file");
      const mime = IMAGE_MIMES[path.extname(file).toLowerCase()];
      if (mime && supportsImages) {
        if (info.size > MAX_IMAGE_INPUT_BYTES) invalid("Image input exceeds 16 MiB");
        const bytes = await imageBytes(file, mime);
        let prepared;
        try {
          prepared = await normalizeImage(bytes, mime, Math.min(budget, imageBudget));
        } catch (e) {
          invalid(e instanceof Error ? e.message : "Cannot prepare image");
        }
        budget -= prepared.bytes.length;
        blocks.push({
          type: "image",
          mimeType: prepared.mimeType,
          data: prepared.bytes.toString("base64"),
        });
        labels.push(
          `image: ${JSON.stringify(name)}${prepared.resized ? " (automatically reduced)" : ""}`,
        );
      } else {
        blocks.push({
          type: "resource_link",
          uri: pathToFileURL(file).href,
          name,
          size: info.size,
          ...(mime ? { mimeType: mime } : {}),
        });
        labels.push(`file reference: ${JSON.stringify(name)}`);
      }
    } catch (e) {
      if (e instanceof RpcError) throw e;
      invalid(`Cannot read attachment ${JSON.stringify(name)}`);
    }
  }
  return { blocks, labels };
}
