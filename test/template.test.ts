import { describe, expect, it } from "vitest";

import { buildSpawnArgs } from "../src/spawn.ts";
import {
  mergeTemplateFlags,
  parseTemplateCommand,
  parseTemplateFile,
  splitWords,
  templatePrompt,
} from "../src/template.ts";

describe("template files", () => {
  it("reads the frontmatter and trims the body", () => {
    expect(
      parseTemplateFile(
        "---\nname: lead\ndescription: Leads\ncommand: herdr-swarm run claude-acp --shepherd\n---\n\nYou lead.\nReport.\n\n",
        "file",
      ),
    ).toEqual({
      name: "lead",
      command: "herdr-swarm run claude-acp --shepherd",
      body: "You lead.\nReport.",
    });
    expect(parseTemplateFile("---\r\ncommand: x\r\n---\r\nbody\r\n", "file")).toEqual({
      name: "file",
      command: "x",
      body: "body",
    });
    expect(() => parseTemplateFile("no frontmatter", "f")).toThrow(/no frontmatter/);
    expect(() => parseTemplateFile("---\nname: f\n---\nbody", "f")).toThrow(/no command/);
  });

  it("splits a command line like a shell", () => {
    expect(splitWords(`herdr-swarm run a --model "big one" --mode 'p q' x\\ y ""`)).toEqual([
      "herdr-swarm",
      "run",
      "a",
      "--model",
      "big one",
      "--mode",
      "p q",
      "x y",
      "",
    ]);
    expect(() => splitWords(`a "b`)).toThrow(/unclosed quote/);
  });
});

describe("template commands", () => {
  it("takes the agent and the bridge flags of herdr-swarm run", () => {
    expect(
      parseTemplateCommand(
        "/home/u/.local/bin/herdr-swarm run claude-acp --shepherd --gsd --permissions=parent --model opus --effort high --mode plan --name lead --no-swarm-tools",
        "lead",
      ),
    ).toEqual({
      agent: "claude-acp",
      shepherd: true,
      gsd: true,
      permissions: "parent",
      model: "opus",
      effort: "high",
      mode: "plan",
      displayName: "lead",
      swarmTools: false,
    });
    expect(parseTemplateCommand("herdr-swarm run codex-acp", "r")).toEqual({ agent: "codex-acp" });
  });

  it("refuses what is not a bridge, and what spawn sets itself", () => {
    expect(() => parseTemplateCommand("claude --name swarm-worker", "claude-tui")).toThrow(
      'template "claude-tui" runs `claude --name swarm-worker`, not a herdr-swarm bridge, so it cannot take another agent; start it with hc run claude-tui',
    );
    expect(() => parseTemplateCommand("herdr-swarm mcp", "m")).toThrow(/not a herdr-swarm bridge/);
    expect(() => parseTemplateCommand("herdr-swarm run a --task hi", "t")).toThrow(
      'template "t" sets --task; with --template, spawn sets it',
    );
    expect(() => parseTemplateCommand("herdr-swarm run a --cwd /x", "t")).toThrow(/sets --cwd/);
    expect(() => parseTemplateCommand("herdr-swarm run a --bogus", "t")).toThrow(/--bogus/);
    expect(() => parseTemplateCommand("herdr-swarm run a --permissions all", "t")).toThrow(
      /must be bypass or parent/,
    );
    expect(() => parseTemplateCommand(`herdr-swarm run a --model "x`, "t")).toThrow(
      /unclosed quote/,
    );
  });
});

describe("merging a template's flags under spawn's", () => {
  const lead = parseTemplateCommand(
    "herdr-swarm run claude-acp --shepherd --permissions parent --model opus --effort high --mode plan --name lead --no-swarm-tools",
    "lead",
  );

  it("keeps the template's flags when spawn gives none", () => {
    expect(mergeTemplateFlags({ agent: "claude-acp" }, lead)).toEqual({
      agent: "claude-acp",
      permissions: "parent",
      model: "opus",
      effort: "high",
      mode: "plan",
      displayName: "lead",
      swarmTools: false,
      shepherd: true,
    });
  });

  it("lets spawn's value flags win and add shepherd flags, never remove them", () => {
    const merged = mergeTemplateFlags(
      {
        agent: "claude-acp",
        permissions: "bypass",
        model: "sonnet",
        gsd: true,
        golden: true,
        triage: "fm:ondevice",
      },
      lead,
    );
    expect(merged).toMatchObject({
      permissions: "bypass",
      model: "sonnet",
      effort: "high",
      shepherd: true,
      gsd: true,
      golden: true,
      triage: "fm:ondevice",
    });
  });

  it("drops the template agent's model, effort and mode for another agent", () => {
    expect(mergeTemplateFlags({ agent: "codex-acp" }, lead)).toEqual({
      agent: "codex-acp",
      permissions: "parent",
      displayName: "lead",
      swarmTools: false,
      shepherd: true,
    });
    expect(mergeTemplateFlags({ agent: "codex-acp", effort: "low" }, lead).effort).toBe("low");
  });

  it("builds the bridge command line from the merged flags", () => {
    const args = buildSpawnArgs({
      ...mergeTemplateFlags({ agent: "claude-acp" }, lead),
      task: "go",
    });
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "herdr-swarm",
      "run",
      "claude-acp",
      "--permissions=parent",
      "--model=opus",
      "--effort=high",
      "--mode=plan",
      "--name=lead",
      "--no-swarm-tools",
      "--shepherd",
      "--task=go",
    ]);
  });
});

describe("the first prompt", () => {
  it("frames the body and the task as hc frames a template's", () => {
    expect(templatePrompt("You review.", "look at src", { address: "t3", name: "lead" })).toBe(
      '<hc from="t3 lead" reach="hc send t3 when done or stuck">You review.\n\nlook at src</hc>',
    );
    expect(templatePrompt("You review.", "look", { address: "t3" })).toBe(
      '<hc from="t3" reach="hc send t3 when done or stuck">You review.\n\nlook</hc>',
    );
  });

  it("sends the body alone without a task, and unwrapped without a caller", () => {
    expect(templatePrompt("You review.", undefined, { address: "t3" })).toBe(
      '<hc from="t3" reach="hc send t3 when done or stuck">You review.</hc>',
    );
    expect(templatePrompt("You review.", "look", null)).toBe("You review.\n\nlook");
    expect(templatePrompt("", "look", null)).toBe("look");
  });
});
