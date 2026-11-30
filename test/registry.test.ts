import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ENV_MASK, listAgents } from "../src/agents.ts";
import { configFile } from "../src/paths.ts";
import {
  BUILTIN,
  fallbackDirs,
  findCommand,
  findOnPath,
  loadUserRegistry,
  mergeRegistry,
  resolveAgent,
} from "../src/registry.ts";

describe("registry", () => {
  it("merges user entries field by field over the built-ins", () => {
    const merged = mergeRegistry(BUILTIN, {
      "claude-acp": { env: { CLAUDE_AGENT_LOGS: "/tmp/x" }, bypassMode: null },
      mine: { command: "my-agent", args: ["--acp"] },
      agy: null,
      bad: { args: ["no command"] },
    });
    expect(merged["claude-acp"]).toEqual({
      ...BUILTIN["claude-acp"],
      env: { CLAUDE_AGENT_LOGS: "/tmp/x" },
      bypassMode: undefined,
    });
    expect("bypassMode" in merged["claude-acp"]!).toBe(false);
    expect(merged.mine).toEqual({ name: "mine", command: "my-agent", args: ["--acp"] });
    expect(merged.agy).toBeUndefined();
    expect(merged.bad).toBeUndefined();
    expect(merged["codex-acp"]).toEqual(BUILTIN["codex-acp"]);
    expect(BUILTIN.agy).toBeDefined();
  });

  it("knows only the names it holds: an object's own properties name no agent", () => {
    for (const name of ["constructor", "valueOf", "toString", "__proto__"]) {
      expect(() => resolveAgent(name, BUILTIN), name).toThrow(/unknown agent/);
      expect(() => resolveAgent(name, mergeRegistry(BUILTIN, {})), name).toThrow(/unknown agent/);
    }
    // A user may still name an agent so, and it is then an entry like any other.
    const user = JSON.parse('{"__proto__": {"command": "p"}, "constructor": {"command": "c"}}');
    const merged = mergeRegistry(BUILTIN, user as Record<string, { command: string }>);
    expect(resolveAgent("__proto__", merged)).toEqual({ name: "__proto__", command: "p" });
    expect(resolveAgent("constructor", merged).command).toBe("c");
    expect(resolveAgent("claude-acp", merged).command).toBe("claude-agent-acp");
  });

  it("built-ins carry the discovered bypass modes", () => {
    expect(BUILTIN["claude-acp"]?.bypassMode).toBe("bypassPermissions");
    expect(BUILTIN["codex-acp"]?.bypassMode).toBe("agent-full-access");
    // Codex gives an MCP tool call 60 s; the swarm server's wait must answer before that.
    expect(BUILTIN["codex-acp"]?.mcpToolTimeout).toBe(60);
    expect(BUILTIN["claude-acp"]?.mcpToolTimeout).toBeUndefined();
    // Antigravity CLI speaks ACP through `agy acp`; it has no bypass mode and no npm package.
    expect(BUILTIN.agy?.args).toEqual(["acp"]);
    expect(BUILTIN.agy?.bypassMode).toBeUndefined();
    expect(BUILTIN.agy?.package).toBeUndefined();
    // OpenCode: `opencode acp`, no bypass mode, the MCP SDK's 60 s per tool call.
    expect(BUILTIN.opencode?.args).toEqual(["acp"]);
    expect(BUILTIN.opencode?.bypassMode).toBeUndefined();
    expect(BUILTIN.opencode?.mcpToolTimeout).toBe(60);
    // MiMo Code: `mimo acp`, no bypass mode, the MCP SDK's 60 s per tool call.
    expect(BUILTIN.mimo?.command).toBe("mimo");
    expect(BUILTIN.mimo?.args).toEqual(["acp"]);
    expect(BUILTIN.mimo?.bypassMode).toBeUndefined();
    expect(BUILTIN.mimo?.mcpToolTimeout).toBe(60);
    // OpenClaw: `openclaw acp`, no bypass mode, and no swarm tools: it refuses per-session MCP servers.
    expect(BUILTIN.openclaw?.args).toEqual(["acp"]);
    expect(BUILTIN.openclaw?.bypassMode).toBeUndefined();
    expect(BUILTIN.openclaw?.mcp).toBe(false);
    // Hermes Agent: `hermes acp`, no bypass mode, 300 s per MCP tool call, not on npm.
    expect(BUILTIN.hermes?.args).toEqual(["acp"]);
    expect(BUILTIN.hermes?.bypassMode).toBeUndefined();
    expect(BUILTIN.hermes?.mcpToolTimeout).toBe(300);
    expect(BUILTIN.hermes?.package).toBeUndefined();
    // Kimi Code CLI: `kimi acp`, `yolo` bypass mode, 60 s per MCP tool call.
    expect(BUILTIN.kimi?.command).toBe("kimi");
    expect(BUILTIN.kimi?.args).toEqual(["acp"]);
    expect(BUILTIN.kimi?.bypassMode).toBe("yolo");
    expect(BUILTIN.kimi?.mcpToolTimeout).toBe(60);
    expect(BUILTIN.kimi?.package).toBe("@moonshot-ai/kimi-code");
  });

  describe("user file", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-swarm-reg-"));
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("reads agents.json and tolerates a missing file", () => {
      const file = path.join(dir, "agents.json");
      expect(loadUserRegistry(file)).toEqual({});
      writeFileSync(file, JSON.stringify({ agents: { x: { command: "x" } } }));
      expect(loadUserRegistry(file)).toEqual({ x: { command: "x" } });
      expect(resolveAgent("x", mergeRegistry(BUILTIN, loadUserRegistry(file))).command).toBe("x");
      expect(() => resolveAgent("zzz")).toThrow(/unknown agent "zzz"/);
    });

    it("locates the config via HERDR_SWARM_CONFIG, then XDG_CONFIG_HOME, then HOME", () => {
      const saved = { ...process.env };
      try {
        process.env.HERDR_SWARM_CONFIG = "/x/agents.json";
        expect(configFile()).toBe("/x/agents.json");
        delete process.env.HERDR_SWARM_CONFIG;
        process.env.XDG_CONFIG_HOME = "/xdg";
        expect(configFile()).toBe("/xdg/herdr-swarm/agents.json");
        delete process.env.XDG_CONFIG_HOME;
        process.env.HOME = "/home/me";
        expect(configFile()).toBe("/home/me/.config/herdr-swarm/agents.json");
      } finally {
        process.env = saved;
      }
    });
  });

  it("finds executables on PATH", () => {
    expect(findOnPath("node")).toBe(path.resolve(findOnPath("node")!));
    expect(findOnPath("definitely-not-a-real-command-xyz")).toBeNull();
    expect(findOnPath(process.execPath)).toBe(process.execPath);
  });

  it("falls back to the install directories, in order, for a bare command off PATH", () => {
    expect(fallbackDirs({ HOME: "/home/me" })).toEqual([
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/home/me/.local/bin",
      path.dirname(process.execPath),
    ]);
    const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-swarm-fallback-"));
    try {
      const first = path.join(dir, "first");
      const second = path.join(dir, "second");
      mkdirSync(first);
      mkdirSync(second);
      writeFileSync(path.join(second, "tool"), "#!/bin/sh\n", { mode: 0o755 });
      const env = { PATH: "/nonexistent" };
      expect(findOnPath("tool", env)).toBeNull();
      expect(findCommand("tool", env, [first, second])).toBe(path.join(second, "tool"));
      expect(findCommand("tool", env, [first])).toBeNull();
      // A command with a slash is never searched for.
      expect(findCommand("./tool", env, [second])).toBeNull();
      // With the real fallback list, node is found: in the first of those directories that
      // has one (a machine may have a node in /usr/local/bin or Homebrew's too), and at the
      // latest in its own.
      const isExec = (file: string): boolean => {
        try {
          accessSync(file, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      };
      const nodes = fallbackDirs(env).map((d) => path.join(d, "node"));
      expect(nodes.at(-1)).toBe(path.join(path.dirname(process.execPath), "node"));
      expect(findCommand("node", env)).toBe(nodes.find(isExec));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists an entry's env by name only, and finds its command on the entry's own PATH", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-swarm-listing-"));
    const saved = process.env.HERDR_SWARM_CONFIG;
    try {
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "plan-agent-xyz"), "#!/bin/sh\n", { mode: 0o755 });
      const config = path.join(dir, "agents.json");
      writeFileSync(
        config,
        JSON.stringify({
          agents: {
            plan: { command: "plan-agent-xyz", env: { PLAN_KEY: "sk-secret", PATH: bin } },
            other: { command: "plan-agent-xyz" },
          },
        }),
      );
      process.env.HERDR_SWARM_CONFIG = config;
      const agents = listAgents();
      const plan = agents.find((a) => a.name === "plan")!;
      expect(plan.env).toEqual({ PLAN_KEY: ENV_MASK, PATH: ENV_MASK });
      expect(JSON.stringify(agents)).not.toContain("sk-secret");
      expect(plan.installed).toBe(true);
      expect(plan.path).toBe(path.join(bin, "plan-agent-xyz"));
      // Without that PATH the same command is not found.
      expect(agents.find((a) => a.name === "other")!.installed).toBe(false);
      expect("env" in agents.find((a) => a.name === "claude-acp")!).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.HERDR_SWARM_CONFIG;
      else process.env.HERDR_SWARM_CONFIG = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
