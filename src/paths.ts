import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function homeDir(): string {
  return process.env.HOME || os.homedir();
}

/** This tool's config directory: `$XDG_CONFIG_HOME/herdr-swarm`, else `$HOME/.config/herdr-swarm`. */
export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir(), ".config");
  return path.join(base, "herdr-swarm");
}

/** The user registry file: `$HERDR_SWARM_CONFIG`, else `agents.json` in the config directory. */
export function configFile(): string {
  return process.env.HERDR_SWARM_CONFIG || path.join(configDir(), "agents.json");
}

/** The A2A remotes file: `$HERDR_SWARM_REMOTES`, else `remotes.json` in the config directory. */
export function remotesFile(): string {
  return process.env.HERDR_SWARM_REMOTES || path.join(configDir(), "remotes.json");
}

/** Where bridges write their auth tokens. */
export function tokenDir(): string {
  return path.join(homeDir(), ".herdr", "swarm");
}

export function tokenFile(id: string): string {
  return path.join(tokenDir(), `${id}.token`);
}

/** Where bridges record what each registry agent offers (its session config options). */
export function agentCacheDir(): string {
  return path.join(tokenDir(), "agents");
}

export function agentCacheFile(agent: string): string {
  return path.join(agentCacheDir(), `${agent.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

/** The A2A daemon's bearer token, shared by every `serve` on this machine. */
export function a2aTokenFile(): string {
  return tokenFile("a2a");
}

/**
 * Whether `node --version` runs: false for a node that cannot start (a missing
 * library, say) or does not answer within `timeoutMs`.
 */
export function nodeStarts(node: string, timeoutMs = 5000): boolean {
  return spawnSync(node, ["--version"], { stdio: "ignore", timeout: timeoutMs }).status === 0;
}

function firstOnPath(command: string, dirs: string[]): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not here */
    }
  }
  return null;
}

/**
 * Put the running node's directory on PATH when it is missing. Under hc the
 * login-session environment has no version-manager shims, and the ACP
 * adapters (`#!/usr/bin/env node` scripts installed beside node) need both.
 *
 * With `probe` (the bridge, which starts the adapters), a `node` found
 * earlier on PATH must also start: one that cannot (a Homebrew node left
 * without its libraries by an upgrade) would abort every adapter, so the
 * running node's directory goes in front of it.
 */
export function ensureNodeOnPath(
  env: NodeJS.ProcessEnv = process.env,
  probe = false,
  starts: (node: string) => boolean = nodeStarts,
): void {
  const nodeDir = path.dirname(process.execPath);
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!parts.includes(nodeDir)) {
    env.PATH = [...parts, nodeDir].join(path.delimiter);
  }
  if (!probe) return;
  const first = firstOnPath("node", parts);
  if (first === null || path.dirname(first) === nodeDir || starts(first)) return;
  env.PATH = [nodeDir, ...parts.filter((dir) => dir !== nodeDir)].join(path.delimiter);
}
