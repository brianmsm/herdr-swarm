import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { imageMatches, MAX_IMAGE_INPUT_BYTES, type ImageMime } from "./image-normalize.ts";
import { runNativeWorker } from "./native-worker.ts";
import { readPreviewLedger, writePreviewRecord } from "./preview-ledger.ts";

// Hidden data, not a mod source directory. The native asset loader uses paths
// relative to the app home. Only bounded, immutable, local raster copies live here.
export const PREVIEW_DIR = ".swarm-previews";
const ID = /^preview-[A-Za-z0-9]{6}$/u;
const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 64;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES = 1024 * 1024 + 192 * 1024;
const MIMES: Record<string, ImageMime> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

async function root(appHome: string): Promise<string> {
  if (!path.isAbsolute(appHome)) throw new Error("Expected an absolute Herdr app home");
  const home = await lstat(appHome);
  if (!home.isDirectory() || home.isSymbolicLink() || home.uid !== process.getuid?.())
    throw new Error("Unsafe app home for preview data");
  const dir = path.join(appHome, PREVIEW_DIR);
  await mkdir(dir, { mode: 0o700, recursive: true });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.())
    throw new Error("Unsafe preview directory");
  await chmod(dir, 0o700);
  return dir;
}

async function owned(dir: string, id: string) {
  if (!ID.test(id)) throw new Error("Invalid preview ID");
  const file = path.join(dir, id);
  const st = await lstat(file).catch(() => null);
  return st?.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid?.()
    ? { file, st }
    : null;
}

export async function discardPreview(appHome: string, id: string) {
  const d = await owned(await root(appHome), id);
  if (d) await rm(d.file, { recursive: true, force: true });
}

async function entries(dir: string) {
  const result: { id: string; file: string; mtime: number; bytes: number; ready: boolean }[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    const d = await owned(dir, entry.name);
    if (!d) continue;
    // In-flight entries are left alone; abandoned ones expire with the cache.
    const infos = await Promise.all(
      ["thumb.png", "detail.png"].map((name) => lstat(path.join(d.file, name)).catch(() => null)),
    );
    const ready = infos.every((s) => s?.isFile() && !s.isSymbolicLink() && s.size > 0);
    const bytes = infos.reduce((n, s) => n + (s?.size ?? 0), 0);
    result.push({ id: entry.name, file: d.file, mtime: d.st.mtimeMs, bytes, ready });
  }
  return result.sort((a, b) => a.mtime - b.mtime);
}

async function prune(dir: string, reserve: boolean) {
  const all = await entries(dir);
  let count = all.length,
    bytes = all.reduce((n, e) => n + e.bytes, 0);
  for (const e of all) {
    if (
      Date.now() - e.mtime <= TTL &&
      (!e.ready ||
        (count <= MAX_ENTRIES - (reserve ? 1 : 0) &&
          bytes <= MAX_BYTES - (reserve ? MAX_ENTRY_BYTES : 0)))
    )
      continue;
    await rm(e.file, { recursive: true, force: true });
    count--;
    bytes -= e.bytes;
  }
}

export async function availablePreviews(appHome: string): Promise<string[]> {
  const dir = await root(appHome);
  await prune(dir, false);
  return (await entries(dir)).filter((e) => e.ready).map((e) => e.id);
}

/** Snapshot at most 16 MiB from a selected regular file; never decode an
 * arbitrary source path in GPUI. The worker bounds decoded dimensions. */
export async function createPreview(appHome: string, file: string): Promise<string | null> {
  const mime = MIMES[path.extname(file).toLowerCase()];
  if (!mime || !path.isAbsolute(file)) return null;
  const h = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const st = await h.stat();
    if (!st.isFile() || st.size < 1 || st.size > MAX_IMAGE_INPUT_BYTES) return null;
    const buf = Buffer.alloc(st.size + 1);
    let at = 0;
    while (at < buf.length) {
      const r = await h.read(buf, at, buf.length - at, null);
      if (!r.bytesRead) break;
      at += r.bytesRead;
    }
    if (at !== st.size) return null;
    bytes = buf.subarray(0, at);
    if (!imageMatches(bytes, mime)) return null;
  } finally {
    await h.close();
  }
  return createPreviewBytes(appHome, bytes, mime);
}

/** Media supplied by native replay is already an exact bounded byte snapshot.
 * Use the same private raster worker as the composer. */
export async function createPreviewBytes(
  appHome: string,
  bytes: Buffer,
  mime: ImageMime,
  timeout = 12000,
): Promise<string | null> {
  if (!bytes.length || bytes.length > MAX_IMAGE_INPUT_BYTES || !imageMatches(bytes, mime))
    return null;
  const ext = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
  }[mime];
  if (!ext) return null;
  const dir = await root(appHome);
  await prune(dir, true);
  const dest = await mkdtemp(path.join(dir, "preview-"));
  let ready = false;
  try {
    const source = path.join(dest, "input" + ext);
    await writeFile(source, bytes, { flag: "wx", mode: 0o600 });
    await runNativeWorker("normalize.mjs", [source, dest, "1048576", "preview"], timeout);
    await rm(source, { force: true });
    for (const [name, max] of [
      ["thumb.png", 192 * 1024],
      ["detail.png", 1024 * 1024],
    ] as const) {
      const p = path.join(dest, name),
        s = await stat(p);
      if (!s.isFile() || s.size < 1 || s.size > max) throw new Error("Preview exceeds budget");
      await chmod(p, 0o600);
    }
    ready = true;
    return path.basename(dest);
  } finally {
    if (!ready) await rm(dest, { recursive: true, force: true });
  }
}

export async function previewCommand(args: string[]): Promise<number> {
  const [action, appHome, value] = args;
  if (!appHome) throw new Error("Missing Herdr app home");
  if (action === "preview-remember" && value && args.length === 4) {
    await writePreviewRecord(await root(appHome), value, JSON.parse(args[3]!));
    // Keep metadata bounded by the same lifetime as the local preview cache.
    await readPreviewLedger(await root(appHome), value);
    return 0;
  }
  if (action === "preview-history" && value && args.length === 3) {
    const records = await readPreviewLedger(await root(appHome), value);
    console.log(
      JSON.stringify({ identity: value, records, available: await availablePreviews(appHome) }),
    );
    return 0;
  }
  if (action === "preview" && value && args.length === 3) {
    // Failure is not a failure to attach the underlying file.
    const id = await createPreview(appHome, value).catch(() => null);
    console.log(JSON.stringify({ id }));
    return 0;
  }
  if (action === "preview-list" && args.length === 2) {
    console.log(JSON.stringify(await availablePreviews(appHome)));
    return 0;
  }
  if (action === "preview-discard" && value && args.length === 3) {
    await discardPreview(appHome, value);
    return 0;
  }
  throw new Error("Invalid preview command");
}
