import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { imageMatches, MAX_IMAGE_INPUT_BYTES, type ImageMime } from "./image-normalize.ts";
import type { PreviewAttachment } from "./preview-ledger.ts";

const MAX_TURNS = 128;
const MAX_PER_TURN = 8;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_IMAGES = 32;
const MAX_ENCODED = 4 * Math.ceil(MAX_IMAGE_INPUT_BYTES / 3);
const EXT: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export interface ReplayImage {
  turn: number;
  index: number;
  mime: ImageMime;
  bytes: Buffer;
}

type ReplayBlock = { kind: "image"; mime: string; data: string } | { kind: "file"; name: string };

/** Native ACP media is preferred. Codex ACP currently serializes historical
 * user media as standalone @image data-URL / @name file-URI text blocks.
 * Recognize only those whole blocks on Codex replay, never ordinary Markdown,
 * live messages, remote URLs, or references whose contents are not supplied. */
function media(block: ContentBlock, codex: boolean): ReplayBlock | null {
  if (block.type === "image") return { kind: "image", mime: block.mimeType, data: block.data };
  if (block.type === "resource_link") return { kind: "file", name: block.name };
  if (!codex || block.type !== "text") return null;
  const text = block.text;
  const prefix = "[@image](data:image/";
  if (text.startsWith(prefix) && text.endsWith(")")) {
    const split = text.indexOf(";base64,", prefix.length);
    if (split >= 0)
      return {
        kind: "image",
        mime: text.slice("[@image](data:".length, split),
        data: text.slice(split + 8, -1),
      };
  }
  // Resource link wrappers are metadata only. Never open the referenced path.
  const link = /^\[@([^\]\r\n]{1,4096})\]\((file:\/\/[^\r\n]{1,16384})\)$/u.exec(text);
  if (link) {
    try {
      const uri = new URL(link[2]!);
      if (uri.protocol === "file:" && (!uri.hostname || uri.hostname === "localhost"))
        return { kind: "file", name: link[1]! };
    } catch {
      /* Leave unknown text intact. */
    }
  }
  return null;
}

function safeName(name: string, fallback: string) {
  return typeof name === "string" &&
    name.length > 0 &&
    name.length <= 4096 &&
    ![...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    ? name
    : fallback;
}

function decodeImage(data: string, mime: string): { bytes: Buffer; mime: ImageMime } | null {
  if (!Object.hasOwn(EXT, mime) || !data || data.length > MAX_ENCODED || data.length % 4 !== 0)
    return null;
  const bytes = Buffer.from(data, "base64"),
    kind = mime as ImageMime;
  if (
    bytes.length > MAX_IMAGE_INPUT_BYTES ||
    !imageMatches(bytes, kind) ||
    bytes.toString("base64") !== data
  )
    return null;
  return { bytes, mime: kind };
}

/** Replay turn numbers are assigned by the new bridge. Media is attached to
 * the actual user block that supplied it, not to an old turn number or a
 * filename match. Keep only a bounded, short-lived queue of image bytes. */
export class ReplayMedia {
  readonly records: Record<string, PreviewAttachment[]> = {};
  private jobs: ReplayImage[] = [];
  private pendingBytes = 0;

  capture(turn: number, block: ContentBlock, codex: boolean): boolean {
    const m = media(block, codex);
    if (!m) return false;
    const files = this.records[turn] ?? (this.records[turn] = []);
    if (files.length >= MAX_PER_TURN) return true;
    if (m.kind === "file") files.push({ kind: "file", name: safeName(m.name, "File reference") });
    else {
      const image = decodeImage(m.data, m.mime);
      files.push({
        kind: "image",
        name: ImageMimeName(m.mime),
        ...(image ? { bytes: image.bytes.length } : {}),
      });
      if (image && image.bytes.length <= MAX_PENDING_BYTES) {
        this.jobs.push({ turn, index: files.length - 1, ...image });
        this.pendingBytes += image.bytes.length;
        while (this.jobs.length > MAX_PENDING_IMAGES || this.pendingBytes > MAX_PENDING_BYTES) {
          const old = this.jobs.shift()!;
          this.pendingBytes -= old.bytes.length;
        }
      }
    }
    const turns = Object.keys(this.records).map(Number);
    for (const old of turns.slice(0, Math.max(0, turns.length - MAX_TURNS)))
      delete this.records[old];
    return true;
  }

  /** Match only the complete, ordered summary against the actual replayed
   * media blocks. This restores user-facing names, not image associations. */
  finish(entries: readonly { turn: number; role: string; text: string }[]): void {
    const byTurn = new Map(entries.filter((e) => e.role === "user").map((e) => [e.turn, e]));
    for (const [key, files] of Object.entries(this.records)) {
      const entry = byTurn.get(Number(key));
      if (!entry) {
        delete this.records[key];
        continue;
      }
      const text = entry.text;
      const marker = "Attachments:\n",
        at = text.lastIndexOf(marker);
      if (at < 0 || (at !== 0 && text.slice(at - 2, at) !== "\n\n")) continue;
      const lines = text.slice(at + marker.length).split("\n");
      if (lines.length !== files.length) continue;
      const names: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i]!,
          line = lines[i]!,
          prefix = f.kind === "image" ? "- image: " : "- file reference: ";
        if (!line.startsWith(prefix)) break;
        const suffix = " (automatically reduced)";
        const raw = line.slice(prefix.length);
        const encoded =
          f.kind === "image" && raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
        let name: unknown;
        try {
          name = JSON.parse(encoded);
        } catch {
          break;
        }
        if (
          typeof name !== "string" ||
          safeName(name, "") !== name ||
          JSON.stringify(name) !== encoded
        )
          break;
        if (f.kind === "file" && f.name !== name) break;
        names.push(name);
      }
      if (names.length === files.length)
        files.forEach((f, i) => {
          f.name = names[i]!;
        });
    }
  }

  takeJobs(): ReplayImage[] {
    const jobs = this.jobs.filter((j) => this.records[j.turn]?.[j.index]).reverse();
    this.jobs = [];
    this.pendingBytes = 0;
    return jobs;
  }
}

function ImageMimeName(mime: string): string {
  return Object.hasOwn(EXT, mime) ? "Image." + EXT[mime as ImageMime] : "Image";
}

export function replayAppHome(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.HERDR_APP_HOME || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "herdr-app")
  );
}
