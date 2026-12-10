import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readPreviewLedger, writePreviewRecord } from "../src/preview-ledger.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "swarm-ledger-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const record = (turn: number, preview = "preview-AbC123") => ({
  turn,
  files: [{ name: "clipboard.png", kind: "image" as const, preview, clipboard: true, bytes: 1024 }],
});
describe("durable preview associations", () => {
  it("reopens every acknowledged turn from disk and isolates different bridge incarnations", async () => {
    await writePreviewRecord(dir, "bridge-a", record(8));
    await writePreviewRecord(dir, "bridge-a", record(9, "preview-XyZ456"));
    await writePreviewRecord(dir, "bridge-b", record(8, "preview-qWe789"));
    expect(await readPreviewLedger(dir, "bridge-a")).toEqual([
      record(8),
      record(9, "preview-XyZ456"),
    ]);
    expect(await readPreviewLedger(dir, "bridge-b")).toEqual([record(8, "preview-qWe789")]);
    expect(await readPreviewLedger(dir, "unrelated")).toEqual([]);
  });
  it("does not lose records on concurrent writes, retries or stale-view acknowledgements", async () => {
    await Promise.all(
      [10, 8, 11, 9, 10].map((turn) => writePreviewRecord(dir, "same", record(turn))),
    );
    expect(await readPreviewLedger(dir, "same")).toEqual([8, 9, 10, 11].map((n) => record(n)));
    await expect(writePreviewRecord(dir, "same", record(9, "preview-XyZ456"))).rejects.toThrow(
      "different metadata",
    );
    expect(await readPreviewLedger(dir, "same")).toEqual([8, 9, 10, 11].map((n) => record(n)));
    const ledger = path.join(dir, "ledger");
    expect((await stat(ledger)).mode & 0o077).toBe(0);
    for (const f of await readdir(ledger)) {
      expect(f).toMatch(/^[a-f0-9]{64}-\d+\.json$/u);
      expect((await stat(path.join(ledger, f))).mode & 0o077).toBe(0);
    }
  });
  it("writes display metadata only, never raw image data or source paths", async () => {
    const r = record(1);
    await writePreviewRecord(dir, "same", {
      ...r,
      files: r.files.map((f) => ({ ...f, data: "DO-NOT-STORE", path: "/tmp/private" })),
    });
    const ledger = path.join(dir, "ledger");
    const file = path.join(ledger, (await readdir(ledger))[0]!);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("DO-NOT-STORE");
    expect(raw).not.toContain("/tmp/private");
    expect(await readPreviewLedger(dir, "same")).toEqual([r]);
    await expect(writePreviewRecord(dir, "same", record(2, "../escape"))).rejects.toThrow(
      "Invalid attachment",
    );
    const old = new Date(Date.now() - 8 * 86400000);
    await utimes(file, old, old);
    expect(await readPreviewLedger(dir, "same")).toEqual([]);
  });
  it("refuses a symlinked ledger directory", async () => {
    const target = path.join(dir, "other");
    await mkdir(target);
    await symlink(target, path.join(dir, "ledger"));
    await expect(writePreviewRecord(dir, "same", record(1))).rejects.toThrow(
      "Unsafe attachment ledger",
    );
    expect(await readdir(target)).toEqual([]);
  });
});
