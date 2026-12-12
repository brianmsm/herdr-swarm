// The MCP server gets a fixed list of environment variables (`MCP_ENV_KEYS` in
// src/bridge.ts): Codex passes its child nothing else. A variable the server's code
// reads and the list lacks is silently ignored there, so this reads the source.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { swarmMcpServer } from "../src/bridge.ts";

const SRC = path.resolve(import.meta.dirname, "..", "src");

/** What only the bridge, the CLI or a test reads: the server never sees these files' code run. */
const NOT_THE_SERVERS = new Set([
  // Set by the bridge for the server (`swarmMcpServer`), not passed through.
  "HERDR_SWARM_PARENT_PORT",
  "HERDR_SWARM_TOOL_TIMEOUT",
  "HERDR_SWARM_SHEPHERD",
  "HERDR_SWARM_SUPERVISE",
  "HERDR_SWARM_GSD",
  "HERDR_SWARM_GOLDEN",
  // The bridge's own terminal and switches.
  "HERDR_SWARM_PLAIN",
  "HERDR_SWARM_NO_MCP",
  "HERDR_SWARM_RECHECK_MS",
  // How long a turn of the agent's own may be quiet: tests shorten it.
  "HERDR_SWARM_AGENT_QUIET_MS",
  // `ctl`, a person's command.
  "HERDR_SWARM_TOKEN",
  // A remote wait's slice: tests shorten it.
  "HERDR_SWARM_WAIT_CHUNK_SECONDS",
  // `tunnel`, a command of its own: the ssh program, which tests replace.
  "HERDR_SWARM_SSH",
]);

describe("the MCP server's environment", () => {
  it("carries every HERDR_SWARM variable the source reads", () => {
    const read = new Set<string>();
    for (const name of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts")) continue;
      const text = readFileSync(path.join(SRC, name), "utf8");
      for (const m of text.matchAll(/env\.(HERDR_SWARM_[A-Z_]+)/g)) read.add(m[1]!);
    }
    const all = Object.fromEntries([...read].map((name) => [name, "x"]));
    const passed = new Set(swarmMcpServer(1, all).env.map((v) => v.name));
    const missing = [...read].filter((name) => !passed.has(name) && !NOT_THE_SERVERS.has(name));
    expect(missing).toEqual([]);
    expect(read.has("HERDR_SWARM_REMOTES")).toBe(true);
  });
});
