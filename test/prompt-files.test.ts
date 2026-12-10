import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILES, MAX_IMAGE_BYTES, preparePromptFiles } from "../src/prompt-files.ts";
import type { State } from "../src/state.ts";
import { MAX_IMAGE_INPUT_BYTES } from "../src/image-normalize.ts";
import {
  connectBridge,
  makeSandbox,
  startBridge,
  type RunningBridge,
  type Sandbox,
} from "./helpers.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=",
  "base64",
);

describe("file attachment preparation", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "swarm-files-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("uses native image blocks and ordinary file resource links, preserving order", async () => {
    const image = path.join(dir, "figure.png");
    const document = path.join(dir, "table # é.csv");
    writeFileSync(image, png);
    writeFileSync(document, "x,y\n1,2");
    const result = await preparePromptFiles([image, document, image], true);
    expect(result.blocks).toEqual([
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
      { type: "resource_link", uri: pathToFileURL(document).href, name: "table # é.csv", size: 7 },
    ]);
    expect(result.labels).toEqual(['image: "figure.png"', 'file reference: "table # é.csv"']);
  });

  it("uses an explicitly identified reference when the agent has no image capability", async () => {
    const image = path.join(dir, "figure.png");
    writeFileSync(image, png);
    expect(await preparePromptFiles([image], false)).toEqual({
      blocks: [
        {
          type: "resource_link",
          uri: pathToFileURL(image).href,
          name: "figure.png",
          size: png.length,
          mimeType: "image/png",
        },
      ],
      labels: ['file reference: "figure.png"'],
    });
  });

  it("rejects malformed, relative, missing, directory and control-character paths", async () => {
    for (const files of [
      null,
      {},
      "file",
      [1],
      ["relative"],
      [dir],
      [path.join(dir, "missing")],
      [path.join(dir, "a\nb")],
      Array(MAX_FILES + 1).fill(path.join(dir, "x")),
    ]) {
      await expect(preparePromptFiles(files, true)).rejects.toMatchObject({ code: -32602 });
    }
  });

  it("rejects empty or spoofed images and size limits, without reading an oversized file", async () => {
    const image = path.join(dir, "fake.png");
    writeFileSync(image, "");
    await expect(preparePromptFiles([image], true)).rejects.toMatchObject({ code: -32602 });
    writeFileSync(image, "not an image");
    await expect(preparePromptFiles([image], true)).rejects.toMatchObject({ code: -32602 });
    writeFileSync(image, png);
    truncateSync(image, MAX_IMAGE_INPUT_BYTES + 1);
    await expect(preparePromptFiles([image], true)).rejects.toMatchObject({ code: -32602 });
  });

  it("rejects oversized animated images rather than dropping animation to fit the budget", async () => {
    const files = [0, 1, 2].map((n) => path.join(dir, "figure-" + n + ".gif"));
    for (const file of files) {
      writeFileSync(file, Buffer.from("GIF89a"));
      truncateSync(file, MAX_IMAGE_BYTES);
    }
    await expect(preparePromptFiles(files, true)).rejects.toMatchObject({ code: -32602 });
  });
});

describe("file attachment RPC to ACP", () => {
  let sb: Sandbox;
  let bridge: RunningBridge | null;
  beforeEach(() => {
    sb = makeSandbox();
    bridge = null;
  });
  afterEach(async () => {
    if (bridge && bridge.child.exitCode === null) {
      bridge.child.kill("SIGKILL");
      await bridge.exited;
    }
    sb.cleanup();
  });

  it.each([true, false])(
    "delivers the exact blocks with image capability %s, without retaining media bytes in state",
    async (image) => {
      const figure = path.join(sb.work, "figure.png");
      const doc = path.join(sb.work, "notes.txt");
      const record = path.join(sb.dir, "prompt.json");
      writeFileSync(figure, png);
      writeFileSync(doc, "synthetic file");
      bridge = await startBridge(sb, ["--permissions", "bypass"], {
        FAKE_IMAGE_CAP: image ? "1" : "0",
        FAKE_PROMPT_FILE: record,
        FAKE_ECHO: "1",
      });
      const { c } = await connectBridge(bridge);
      try {
        expect(((await c.call("state")) as State).fileAttachments?.image).toBe(image);
        await expect(
          c.call("prompt", { text: "bad", files: [path.join(sb.work, "missing")] }),
        ).rejects.toMatchObject({ code: -32602 });
        expect(((await c.call("state")) as State).turn).toBe(0);
        expect(await c.call("prompt", { text: "", files: [figure, doc] })).toEqual({ turn: 1 });
        expect((await c.notification("turn.end")).params).toEqual({
          turn: 1,
          stopReason: "end_turn",
        });
        const blocks = JSON.parse(readFileSync(record, "utf8")) as unknown[];
        expect(blocks).toEqual([
          { type: "text", text: expect.stringContaining("Attachments:") },
          image
            ? { type: "image", mimeType: "image/png", data: png.toString("base64") }
            : {
                type: "resource_link",
                uri: pathToFileURL(figure).href,
                name: "figure.png",
                size: png.length,
                mimeType: "image/png",
              },
          { type: "resource_link", uri: pathToFileURL(doc).href, name: "notes.txt", size: 14 },
        ]);
        const snapshot = JSON.stringify(await c.call("state"));
        expect(snapshot).toContain("figure.png");
        expect(snapshot).toContain("notes.txt");
        expect(snapshot).not.toContain(png.toString("base64"));
      } finally {
        c.end();
      }
    },
  );
});
