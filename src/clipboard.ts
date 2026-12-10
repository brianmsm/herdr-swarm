import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenDir } from "./paths.ts";
import { runNativeWorker } from "./native-worker.ts";
import { previewCommand } from "./attachment-preview.ts";
import {
  imageMatches,
  MAX_IMAGE_INPUT_BYTES,
  normalizeImage,
  type ImageMime,
} from "./image-normalize.ts";

const suffix: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const root = () => path.join(tokenDir(), "clipboard");
const maxAge = 24 * 60 * 60 * 1000;

async function privateRoot() {
  const dir = root();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.())
    throw new Error("Unsafe clipboard staging directory");
  await chmod(dir, 0o700);
  return dir;
}

/** Never delete a selected file from the user's filesystem. Only our private
 * staging directories can be discarded. Orphaned drafts expire on a later paste. */
export async function discardClipboard(file: string) {
  const dir = path.dirname(file);
  if (
    path.dirname(dir) !== root() ||
    !/^paste-[A-Za-z0-9]{6}$/.test(path.basename(dir)) ||
    !/^clipboard\.(png|jpg|gif|webp)$/.test(path.basename(file))
  )
    throw new Error("Not an owned clipboard attachment");
  const st = await lstat(dir).catch(() => null);
  if (st?.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid?.())
    await rm(dir, { recursive: true, force: true });
}
async function prune(dir: string) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).slice(0, 512)) {
    if (!entry.isDirectory() || !/^paste-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const st = await lstat(file).catch(() => null);
    if (
      st?.isDirectory() &&
      !st.isSymbolicLink() &&
      st.uid === process.getuid?.() &&
      Date.now() - st.mtimeMs > maxAge
    )
      await rm(file, { recursive: true, force: true });
  }
}

export function parseClipboardFiles(bytes: Buffer, gnome = false): string[] {
  if (bytes.length > 256 * 1024) throw new Error("Clipboard file list is too large");
  const lines = bytes
    .toString("utf8")
    .split(/\r?\n/)
    .filter((s) => s && !s.startsWith("#"));
  if (gnome && ["copy", "cut"].includes(lines[0] ?? "")) lines.shift();
  if (!lines.length || lines.length > 8) throw new Error("Copy up to eight local files");
  return [
    ...new Set(
      lines.map((line) => {
        const url = new URL(line);
        if (
          url.protocol !== "file:" ||
          (url.hostname && url.hostname !== "localhost") ||
          url.search ||
          url.hash
        )
          throw new Error("Only local file URIs can be attached");
        const file = fileURLToPath(url);
        if (
          !path.isAbsolute(file) ||
          file.length > 4096 ||
          [...file].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
        )
          throw new Error("Invalid copied file path");
        return file;
      }),
    ),
  ];
}

export type ClipboardResult =
  | { kind: "native-text" }
  | { kind: "files"; paths: string[] }
  | {
      kind: "image";
      path: string;
      bytes: number;
      originalBytes: number;
      mimeType: ImageMime;
      resized: boolean;
      dimensions?: { originalWidth: number; originalHeight: number; width: number; height: number };
    }
  | { kind: "error"; message: string; fallbackText?: boolean };

export async function stageClipboard(allowImages: boolean): Promise<ClipboardResult> {
  // This is a local, explicit CLI action, never a bridge or MCP RPC.
  if (process.platform !== "linux")
    return {
      kind: "error",
      message: "Image paste is currently supported on Linux.",
      fallbackText: true,
    };
  const backend = process.env.WAYLAND_DISPLAY
    ? "wayland-reader.mjs"
    : process.env.DISPLAY
      ? "x11-worker.mjs"
      : null;
  if (!backend)
    return { kind: "error", message: "No local desktop clipboard available.", fallbackText: true };
  const base = await privateRoot();
  await prune(base);
  const dir = await mkdtemp(path.join(base, "paste-"));
  let retain = false;
  try {
    const rawPath = path.join(dir, "raw");
    let r: Record<string, unknown>;
    try {
      r = (await runNativeWorker(backend, [rawPath])) as Record<string, unknown>;
    } catch (e) {
      return {
        kind: "error",
        message:
          e instanceof Error && e.message.startsWith("Native Wayland")
            ? e.message
            : "Clipboard read failed or timed out.",
        fallbackText: true,
      };
    }
    if (!r.ok) {
      const code = String(r.code);
      if (["no_matching_selection", "empty", "format"].includes(code))
        return { kind: "native-text" };
      if (code === "no_data_control")
        return {
          kind: "error",
          message: "Compositor does not expose a supported clipboard protocol.",
          fallbackText: true,
        };
      return {
        kind: "error",
        message:
          code === "too_large"
            ? "Clipboard exceeds the 16 MiB image/input limit."
            : code === "changed"
              ? "Clipboard changed; paste again."
              : code === "timeout"
                ? "Clipboard owner did not respond."
                : "Clipboard could not be read.",
      };
    }
    const info = await lstat(rawPath);
    if (
      !info.isFile() ||
      info.size < 1 ||
      info.size > MAX_IMAGE_INPUT_BYTES ||
      info.size !== r.bytes
    )
      throw new Error("Invalid clipboard payload");
    const bytes = await readFile(rawPath);
    if (r.mimeType === "text/uri-list" || r.mimeType === "x-special/gnome-copied-files")
      return {
        kind: "files",
        paths: parseClipboardFiles(bytes, r.mimeType === "x-special/gnome-copied-files"),
      };
    const mime = r.mimeType as ImageMime;
    if (!Object.hasOwn(suffix, mime) || !imageMatches(bytes, mime))
      throw new Error("Unsupported or invalid clipboard image");
    if (!allowImages)
      throw new Error(
        "This agent does not advertise image input. Attach a saved file reference instead.",
      );
    const normalized = await normalizeImage(bytes, mime, 4 * 1024 * 1024);
    const file = path.join(dir, "clipboard." + suffix[normalized.mimeType]);
    await writeFile(file, normalized.bytes, { mode: 0o600, flag: "wx" });
    await rm(rawPath, { force: true });
    retain = true;
    return {
      kind: "image",
      path: file,
      bytes: normalized.bytes.length,
      originalBytes: bytes.length,
      mimeType: normalized.mimeType,
      resized: normalized.resized,
      ...(normalized.dimensions ? { dimensions: normalized.dimensions } : {}),
    };
  } catch (e) {
    return {
      kind: "error",
      message: e instanceof Error ? e.message : "Clipboard could not be prepared",
    };
  } finally {
    if (!retain) await rm(dir, { recursive: true, force: true });
  }
}

export async function runClipboard(args: string[]): Promise<number> {
  if (
    ["preview", "preview-list", "preview-discard", "preview-remember", "preview-history"].includes(
      args[0] ?? "",
    )
  )
    return previewCommand(args);
  if (args[0] === "paste" && args.length === 2 && ["image", "files"].includes(args[1]!)) {
    const result = await stageClipboard(args[1] === "image").catch(() => ({
      kind: "error",
      message: "Cannot initialize private clipboard staging",
    }));
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  if (args[0] === "discard" && args.length === 2) {
    await discardClipboard(args[1]!);
    return 0;
  }
  throw new Error("clipboard takes paste image|files or discard <owned-path>");
}
