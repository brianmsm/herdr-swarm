import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rm, link } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

export type PreviewAttachment = {
  name: string;
  kind: "image" | "file";
  preview?: string;
  clipboard?: boolean;
  bytes?: number;
  originalBytes?: number;
};
export type PreviewRecord = { turn: number; files: PreviewAttachment[] };
const TTL = 7 * 86400000;
const MAX_RECORDS = 512;
const MAX_RECORD_BYTES = 64 * 1024;
const RECORD = /^[0-9a-f]{64}-[1-9][0-9]{0,15}\.json$/u;

function identityKey(identity: string) {
  if (!identity || identity.length > 8192) throw new Error("Invalid preview bridge identity");
  return createHash("sha256").update(identity).digest("hex");
}

function validateRecord(value: unknown): PreviewRecord {
  const r = value as PreviewRecord;
  if (
    !r ||
    !Number.isSafeInteger(r.turn) ||
    r.turn < 1 ||
    !Array.isArray(r.files) ||
    !r.files.length ||
    r.files.length > 8
  )
    throw new Error("Invalid attachment turn");
  const files = r.files.map((f) => {
    if (
      !f ||
      typeof f.name !== "string" ||
      !f.name ||
      f.name.length > 4096 ||
      !["image", "file"].includes(f.kind) ||
      (f.preview !== undefined &&
        (typeof f.preview !== "string" || !/^preview-[A-Za-z0-9]{6}$/u.test(f.preview))) ||
      (f.clipboard !== undefined && typeof f.clipboard !== "boolean") ||
      [f.bytes, f.originalBytes].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
    )
      throw new Error("Invalid attachment metadata");
    // Whitelist the display fields, not source paths or image bytes.
    return {
      name: f.name,
      kind: f.kind,
      ...(f.preview ? { preview: f.preview } : {}),
      ...(f.clipboard !== undefined ? { clipboard: f.clipboard } : {}),
      ...(f.bytes !== undefined ? { bytes: f.bytes } : {}),
      ...(f.originalBytes !== undefined ? { originalBytes: f.originalBytes } : {}),
    };
  });
  return { turn: r.turn, files };
}

async function directory(previewRoot: string) {
  const dir = path.join(previewRoot, "ledger");
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

async function safeDirectory(previewRoot: string) {
  const dir = path.join(previewRoot, "ledger");
  await directory(previewRoot).catch((e) => {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  });
  const st = await lstat(dir);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o077) !== 0
  )
    throw new Error("Unsafe attachment ledger");
  return dir;
}

async function readRecord(file: string, identity: string): Promise<PreviewRecord | null> {
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await h.stat();
    if (
      !st.isFile() ||
      st.size > MAX_RECORD_BYTES ||
      st.uid !== process.getuid?.() ||
      (st.mode & 0o077) !== 0
    )
      return null;
    const raw = JSON.parse(await h.readFile("utf8")) as { identity: string; record: unknown };
    if (raw.identity !== identity) return null;
    return validateRecord(raw.record);
  } finally {
    await h.close();
  }
}

/** Independent, atomic records. An older view cannot overwrite a newer turn
 * or replace a different attachment belonging to the same turn. */
export async function writePreviewRecord(previewRoot: string, identity: string, value: unknown) {
  const key = identityKey(identity),
    record = validateRecord(value);
  const dir = await safeDirectory(previewRoot);
  const body = JSON.stringify({ identity, record });
  if (Buffer.byteLength(body) > MAX_RECORD_BYTES)
    throw new Error("Attachment metadata exceeds limit");
  const dest = path.join(dir, key + "-" + record.turn + ".json");
  const tmp = path.join(dir, ".pending-" + randomUUID());
  try {
    const h = await open(tmp, "wx", 0o600);
    try {
      await h.writeFile(body);
      await h.sync();
    } finally {
      await h.close();
    }
    try {
      await link(tmp, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const previous = await readRecord(dest, identity);
      if (JSON.stringify(previous) !== JSON.stringify(record))
        throw new Error("Attachment turn already has different metadata", { cause: e });
    }
    const d = await open(dir, "r");
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function readPreviewLedger(
  previewRoot: string,
  identity: string,
): Promise<PreviewRecord[]> {
  const key = identityKey(identity),
    dir = await safeDirectory(previewRoot);
  const entries: { name: string; mtime: number }[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (/^\.pending-[0-9a-f-]{36}$/u.test(entry.name)) {
      const file = path.join(dir, entry.name);
      const st = await lstat(file).catch(() => null);
      if (st?.isFile() && st.uid === process.getuid?.() && Date.now() - st.mtimeMs > TTL)
        await rm(file, { force: true });
      continue;
    }
    if (!RECORD.test(entry.name)) continue;
    const f = path.join(dir, entry.name),
      st = await lstat(f).catch(() => null);
    if (!st?.isFile() || st.uid !== process.getuid?.()) continue;
    if (Date.now() - st.mtimeMs > TTL) await rm(f, { force: true });
    else entries.push({ name: entry.name, mtime: st.mtimeMs });
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  for (const e of entries.slice(MAX_RECORDS)) await rm(path.join(dir, e.name), { force: true });
  const records: PreviewRecord[] = [];
  for (const e of entries.slice(0, MAX_RECORDS)) {
    if (!e.name.startsWith(key + "-")) continue;
    const r = await readRecord(path.join(dir, e.name), identity).catch(() => null);
    if (r && e.name === key + "-" + r.turn + ".json") records.push(r);
  }
  return records.sort((a, b) => a.turn - b.turn).slice(-128);
}
