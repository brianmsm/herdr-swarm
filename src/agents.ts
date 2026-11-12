import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { agentCacheDir, agentCacheFile } from "./paths.ts";
import { findCommand, loadRegistry, type AgentEntry } from "./registry.ts";
import { findConfigOption, type ConfigOption } from "./state.ts";

/**
 * What a registry agent offered at its last session start: the file
 * `~/.herdr/swarm/agents/<agent>.json`, which lets a caller know the valid
 * models and efforts before a session exists.
 */
export interface AgentCache {
  agent: string;
  /** The agent's own version, from ACP `initialize`; null when it gave none. */
  version: string | null;
  /** When it was written, in ms since the epoch. */
  at: number;
  /** The options as `session/new` listed them: `current` is the agent's default. */
  config: ConfigOption[];
}

/** Record what `agent` offers. Mode 0600, written whole and renamed into place. */
export function writeAgentCache(
  agent: string,
  version: string | null,
  config: ConfigOption[],
): void {
  const file = agentCacheFile(agent);
  const tmp = `${file}.${process.pid}.tmp`;
  const cache: AgentCache = { agent, version, at: Date.now(), config };
  mkdirSync(agentCacheDir(), { recursive: true, mode: 0o700 });
  writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** The record of `agent`, or null when it never ran here or the file cannot be read. */
export function readAgentCache(agent: string): AgentCache | null {
  try {
    const cache = JSON.parse(readFileSync(agentCacheFile(agent), "utf8")) as AgentCache;
    return cache && Array.isArray(cache.config) ? cache : null;
  } catch {
    return null;
  }
}

/** The values the cached option `key` (`model`, `effort`, an id or a category) offers; empty when unknown. */
export function cachedValues(cache: AgentCache | null, key: string): string[] {
  const option = cache ? findConfigOption(cache.config, key) : undefined;
  return option ? option.options.map((v) => v.value) : [];
}

export interface AgentStatus extends AgentEntry {
  installed: boolean;
  path: string | null;
}

export function listAgents(): AgentStatus[] {
  return Object.values(loadRegistry())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const found = findCommand(entry.command);
      return { ...entry, installed: found !== null, path: found };
    });
}

/** The agent the A2A swarm card spawns when `--agent` is not given: the first installed one. */
export function defaultAgent(): string {
  const agents = listAgents();
  return (agents.find((a) => a.installed) ?? agents[0])?.name ?? "claude-acp";
}

export function formatAgents(agents: AgentStatus[]): string {
  const rows = agents.map((a) => [
    a.name,
    a.installed ? "yes" : "no",
    [a.command, ...(a.args ?? [])].join(" "),
    a.path ?? "-",
    a.installed ? (a.bypassMode ? `bypass mode: ${a.bypassMode}` : "") : (a.install ?? ""),
  ]);
  const header = ["AGENT", "INSTALLED", "COMMAND", "PATH", "NOTES"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cols: string[]): string =>
    cols
      .map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}
