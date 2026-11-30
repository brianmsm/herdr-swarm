import { accessSync, constants, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { configFile } from "./paths.ts";

export interface AgentEntry {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  package?: string;
  install?: string;
  /** The agent's own permission-bypass mode id, switched to in `bypass` mode. */
  bypassMode?: string;
  /** `false` keeps the `herdr-swarm` MCP server out of this agent's sessions. */
  mcp?: boolean;
  /**
   * How long the agent lets one MCP tool call run, in seconds. The swarm
   * server then answers `wait` before that passes (`settled: false`), so the
   * agent sees a result to act on instead of a timeout error.
   */
  mcpToolTimeout?: number;
}

/** A user override; `null` removes a built-in field. */
export type UserEntry = { [K in keyof Omit<AgentEntry, "name">]?: AgentEntry[K] | null } & {
  name?: string;
};
export type Registry = Record<string, AgentEntry>;

export const BUILTIN: Registry = {
  "claude-acp": {
    name: "claude-acp",
    command: "claude-agent-acp",
    args: [],
    package: "@agentclientprotocol/claude-agent-acp",
    install: "npm install -g @agentclientprotocol/claude-agent-acp",
    bypassMode: "bypassPermissions",
  },
  "codex-acp": {
    name: "codex-acp",
    command: "codex-acp",
    args: [],
    package: "@agentclientprotocol/codex-acp",
    install: "npm install -g @agentclientprotocol/codex-acp",
    bypassMode: "agent-full-access",
    // Codex gives an MCP tool call 60 s by default.
    mcpToolTimeout: 60,
  },
  // Antigravity CLI: a closed binary, not on npm. It has no bypass mode; in
  // `bypass` the bridge answers its permission requests itself.
  agy: {
    name: "agy",
    command: "agy",
    args: ["acp"],
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
  // OpenCode speaks ACP itself. Its `mode` option holds its agents (`build`,
  // `plan`, the user's own), none of them a bypass; in `bypass` the bridge
  // answers its permission requests. It calls an MCP tool with the SDK's
  // 60 s timeout, reset only by progress the swarm server does not send.
  opencode: {
    name: "opencode",
    command: "opencode",
    args: ["acp"],
    package: "opencode-ai",
    install: "npm install -g opencode-ai",
    mcpToolTimeout: 60,
  },
  // MiMo Code, Xiaomi's OpenCode fork, speaks ACP itself (`mimo acp`). Its
  // `mode` option holds its agents (`build`, `plan`), neither a bypass; in
  // `bypass` the bridge answers its permission requests. Its MCP tools sit
  // behind `mcp_tool_search` and `mcp_tool_use`, and a call gets the SDK's
  // 60 s, reset only by progress the swarm server does not send.
  mimo: {
    name: "mimo",
    command: "mimo",
    args: ["acp"],
    package: "@mimo-ai/cli",
    install: "curl -fsSL https://mimo.xiaomi.com/install | bash",
    mcpToolTimeout: 60,
  },
  // OpenClaw: `openclaw acp` relays to the OpenClaw Gateway, which must be
  // running. It refuses `session/new` with any MCP server ("ACP bridge mode
  // does not support per-session MCP servers"), so it gets no swarm tools.
  // Its modes are thought levels, none a bypass; in `bypass` the bridge
  // answers its permission requests.
  openclaw: {
    name: "openclaw",
    command: "openclaw",
    args: ["acp"],
    package: "openclaw",
    install: "npm install -g openclaw",
    mcp: false,
  },
  // Hermes Agent (Nous Research) speaks ACP itself (`hermes acp`). Its modes
  // (`default`, `accept_edits`, `dont_ask`) only govern file edits, so none is
  // a bypass; in `bypass` the bridge answers its permission requests. It gives
  // an MCP tool call 300 s. It lists models as ACP session models, which the
  // bridge turns into the `model` option (`--model zai:glm-5.4`).
  hermes: {
    name: "hermes",
    command: "hermes",
    args: ["acp"],
    install: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
    mcpToolTimeout: 300,
  },
  // Kimi Code CLI (Moonshot AI) speaks ACP itself (`kimi acp`). Its `yolo`
  // mode auto-approves everything; `model` and `thinking` (`thought_level`)
  // are standard config options. Single MCP tool calls time out after 60 s by
  // default (`tool_timeout_ms` / `KIMI_MCP_TOOL_TIMEOUT_MS`).
  kimi: {
    name: "kimi",
    command: "kimi",
    args: ["acp"],
    package: "@moonshot-ai/kimi-code",
    install: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
    bypassMode: "yolo",
    mcpToolTimeout: 60,
  },
};

/** Merge user entries over the built-in table, field by field. `null` removes a field. */
export function mergeRegistry(
  builtin: Registry,
  user: Record<string, UserEntry | null | undefined>,
): Registry {
  // No prototype: a name such as `constructor` or `__proto__` is a name like any other.
  const out = Object.create(null) as Registry;
  for (const [name, entry] of Object.entries(builtin)) out[name] = { ...entry };
  for (const [name, patch] of Object.entries(user)) {
    if (patch === null) {
      delete out[name];
      continue;
    }
    if (!patch || typeof patch !== "object") continue;
    const base: Partial<AgentEntry> = out[name] ? { ...out[name] } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === "name") continue;
      if (value === null) delete (base as Record<string, unknown>)[key];
      else if (value !== undefined) (base as Record<string, unknown>)[key] = value;
    }
    if (typeof base.command !== "string" || base.command === "") continue;
    out[name] = { ...(base as Omit<AgentEntry, "name">), name };
  }
  return out;
}

/** Read `{ "agents": { name: entry } }`; a missing file is an empty registry. */
export function loadUserRegistry(file = configFile()): Record<string, UserEntry | null> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(raw) as { agents?: Record<string, UserEntry | null> };
  if (parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object") {
    return parsed.agents;
  }
  return {};
}

export function loadRegistry(): Registry {
  return mergeRegistry(BUILTIN, loadUserRegistry());
}

export function resolveAgent(name: string, registry = loadRegistry()): AgentEntry {
  // An own entry only: `registry` may be a plain object, where `constructor` is inherited.
  const entry = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (!entry) {
    const known = Object.keys(registry).sort().join(", ");
    throw new Error(`unknown agent "${name}" (known: ${known})`);
  }
  return entry;
}

function isExec(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The absolute path of an executable, searched on PATH like a shell would. */
export function findOnPath(command: string, env = process.env): string | null {
  if (command.includes("/")) {
    const abs = path.resolve(command);
    return isExec(abs) ? abs : null;
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExec(candidate)) return candidate;
  }
  return null;
}

/**
 * Where a bare command is looked for after PATH, in order: Homebrew,
 * /usr/local, the user's $HOME/.local/bin, and the running node's own directory.
 * hc starts programs with the login-session environment, whose PATH may
 * lack all of these (on a machine, no version-manager shims at all).
 */
export function fallbackDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(env.HOME || os.homedir(), ".local", "bin"),
    path.dirname(process.execPath),
  ];
}

/** `findOnPath`, then the fallback directories; a command with a `/` is only resolved as given. */
export function findCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  dirs: string[] = fallbackDirs(env),
): string | null {
  const found = findOnPath(command, env);
  if (found || command.includes("/")) return found;
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    if (isExec(candidate)) return candidate;
  }
  return null;
}
