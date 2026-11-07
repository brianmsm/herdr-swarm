import os from "node:os";
import path from "node:path";

export function homeDir(): string {
  return process.env.HOME || os.homedir();
}

/** The user registry file: `$HERDR_SWARM_CONFIG`, else `$XDG_CONFIG_HOME/herdr-swarm/agents.json`. */
export function configFile(): string {
  const explicit = process.env.HERDR_SWARM_CONFIG;
  if (explicit) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir(), ".config");
  return path.join(base, "herdr-swarm", "agents.json");
}

/** The A2A remotes file: `$HERDR_SWARM_REMOTES`, else `$XDG_CONFIG_HOME/herdr-swarm/remotes.json`. */
export function remotesFile(): string {
  const explicit = process.env.HERDR_SWARM_REMOTES;
  if (explicit) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir(), ".config");
  return path.join(base, "herdr-swarm", "remotes.json");
}

/** Where bridges write their auth tokens. */
export function tokenDir(): string {
  return path.join(homeDir(), ".herdr", "swarm");
}

export function tokenFile(id: string): string {
  return path.join(tokenDir(), `${id}.token`);
}

/** The A2A daemon's bearer token, shared by every `serve` on this machine. */
export function a2aTokenFile(): string {
  return tokenFile("a2a");
}

/**
 * Put the running node's directory on PATH when it is missing. Under hc the
 * login-session environment has no version-manager shims, and the ACP
 * adapters (`#!/usr/bin/env node` scripts installed beside node) need both.
 */
export function ensureNodeOnPath(env: NodeJS.ProcessEnv = process.env): void {
  const nodeDir = path.dirname(process.execPath);
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!parts.includes(nodeDir)) env.PATH = [...parts, nodeDir].join(path.delimiter);
}
