import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadRemotes } from "../src/a2a-client.ts";
import { BUILTIN, loadUserRegistry, mergeRegistry } from "../src/registry.ts";

// The example configs and the Markdown docs that link to them. Everything here is local:
// no network, no hc, no live config. The loaders take explicit paths, never the user's.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLES = path.join(ROOT, "examples");

const MARKDOWN = [
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "examples/README.md",
  "docs/design.md",
  "docs/bridge-protocol.md",
  "src/AGENTS.md",
  "test/AGENTS.md",
  "mods/AGENTS.md",
];

interface FencedBlock {
  info: string;
  line: number;
  body: string;
}

/** The fenced code blocks of a Markdown text, with the line each opens on. */
function fencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let open: FencedBlock | null = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)(.*)$/.exec(line);
    if (open) {
      if (fence && fence[1] === "```" && fence[2]!.trim() === "") {
        blocks.push(open);
        open = null;
      } else {
        open.body += `${line}\n`;
      }
    } else if (fence) {
      open = { info: fence[2]!.trim(), line: i + 1, body: "" };
    }
  }
  return blocks;
}

/**
 * The Markdown text with fenced blocks and inline code blanked, so no link is read from code.
 * Lines are kept one for one, so line numbers still match the file.
 */
function proseOnly(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return "";
      }
      return inFence ? "" : line.replace(/`[^`\n]*`/g, "");
    })
    .join("\n");
}

/** Local link targets (no scheme, no bare anchor) in a Markdown text, with their line. */
function localLinks(text: string): { target: string; line: number }[] {
  const out: { target: string; line: number }[] = [];
  const lines = proseOnly(text).split("\n");
  const link = /\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i]!.matchAll(link)) {
      const target = match[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
      out.push({ target, line: i + 1 });
    }
  }
  return out;
}

function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

describe("examples/agents.json", () => {
  const file = path.join(EXAMPLES, "agents.json");

  it("merges over the built-ins through the registry loaders", () => {
    const registry = mergeRegistry(BUILTIN, loadUserRegistry(file));

    const mine = registry["my-agent"];
    expect(mine).toBeDefined();
    expect(mine!.command).toBe("/path/to/my-agent/bin/my-agent");
    expect(mine!.args).toEqual(["--acp"]);
    expect(mine!.bypassMode).toBe("full-access");

    // A patch with no command keeps the built-in command and adds only its env.
    expect(registry["claude-acp"]).toEqual({
      ...BUILTIN["claude-acp"],
      env: { CLAUDE_AGENT_LOGS: "/path/to/logs/claude-acp" },
    });
  });

  it("holds no inline secrets", () => {
    const raw = JSON.parse(read("examples/agents.json")) as {
      agents: Record<string, Record<string, unknown>>;
    };
    for (const entry of Object.values(raw.agents)) {
      expect(entry).not.toHaveProperty("token");
      expect(entry).not.toHaveProperty("apiKey");
    }
  });
});

describe("examples/remotes.json", () => {
  const file = path.join(EXAMPLES, "remotes.json");

  it("loads through loadRemotes with token files, not inline tokens", () => {
    const remotes = loadRemotes(file);
    expect(Object.keys(remotes).sort()).toEqual(["lab", "reviewer"]);

    expect(remotes.lab).toEqual({
      url: "http://lab.example.internal:7510",
      tokenFile: "/path/to/lab.token",
    });
    expect(remotes.reviewer).toEqual({
      url: "https://swarm.example.com/a2a/reviewer",
      tokenFile: "/path/to/reviewer.token",
      header: "X-API-Key",
    });
    for (const remote of Object.values(remotes)) expect(remote.token).toBeUndefined();
  });
});

describe("Markdown examples and links", () => {
  for (const doc of MARKDOWN) {
    describe(doc, () => {
      const text = read(doc);

      it("has local links that resolve", () => {
        const missing = localLinks(text)
          .filter(({ target }) => {
            const file = target.split("#")[0]!.split("?")[0]!;
            if (file === "") return false;
            return !existsSync(path.resolve(ROOT, path.dirname(doc), decodeURI(file)));
          })
          .map(({ target, line }) => `${doc}:${line} -> ${target}`);
        expect(missing).toEqual([]);
      });

      it("parses every json fenced block", () => {
        for (const block of fencedBlocks(text)) {
          if (block.info !== "json") continue;
          expect(() => JSON.parse(block.body), `${doc}:${block.line}`).not.toThrow();
        }
      });
    });
  }

  it("covers every example config file", () => {
    const files = readdirSync(EXAMPLES).filter((name) => name.endsWith(".json"));
    expect(files.sort()).toEqual(["agents.json", "remotes.json"]);
  });
});

describe("link stripping", () => {
  it("ignores links inside inline code and fenced blocks", () => {
    const sample = [
      "Use `[text](nowhere.md)` as the syntax.",
      "",
      "```md",
      "[also](missing-in-fence.md)",
      "```",
      "",
      "[real](present.md) and [web](https://example.com) and [top](#top).",
    ].join("\n");
    expect(localLinks(sample)).toEqual([{ target: "present.md", line: 7 }]);
  });
});
