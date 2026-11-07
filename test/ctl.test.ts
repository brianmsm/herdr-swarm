import { describe, expect, it } from "vitest";

import { parseCtlArgs } from "../src/ctl.ts";
import { buildSpawnArgs } from "../src/spawn.ts";

describe("ctl argument parsing", () => {
  it("parses target, method, JSON params and flags in any order", () => {
    expect(parseCtlArgs(["t7", "state"])).toEqual({
      target: "t7",
      method: "state",
      params: undefined,
      wait: false,
    });
    expect(parseCtlArgs(["t7", "prompt", '{"text":"hi"}', "--wait"])).toEqual({
      target: "t7",
      method: "prompt",
      params: { text: "hi" },
      wait: true,
    });
    expect(parseCtlArgs(["--wait", "51234", "prompt", '{"text":"hi"}', "--token", "abc"])).toEqual({
      target: "51234",
      method: "prompt",
      params: { text: "hi" },
      wait: true,
      token: "abc",
    });
    expect(
      parseCtlArgs([
        "t1",
        "answer_permission",
        '{"requestId":"1","optionId":"allow"}',
        "--token=zzz",
      ]).token,
    ).toBe("zzz");
  });

  it("rejects missing arguments, bad JSON and unknown flags", () => {
    expect(() => parseCtlArgs([])).toThrow(/usage/);
    expect(() => parseCtlArgs(["t7"])).toThrow(/usage/);
    expect(() => parseCtlArgs(["t7", "prompt", "{bad"])).toThrow(/params must be JSON/);
    expect(() => parseCtlArgs(["t7", "state", "--bogus"])).toThrow(/unknown option --bogus/);
    expect(() => parseCtlArgs(["t7", "state", "{}", "extra"])).toThrow(/unexpected argument extra/);
    expect(() => parseCtlArgs(["t7", "state", "--token"])).toThrow(/--token needs a value/);
  });
});

describe("spawn argument building", () => {
  it("builds the hc run command line", () => {
    expect(buildSpawnArgs({ agent: "claude-acp" })).toEqual([
      "run",
      "--bg",
      "--json",
      "--label",
      "herdr.swarm=acp",
      "--label",
      "herdr.swarm.agent=claude-acp",
      "--",
      "herdr-swarm",
      "run",
      "claude-acp",
    ]);
    expect(
      buildSpawnArgs({
        agent: "codex-acp",
        task: "fix it",
        cwd: "/w",
        permissions: "parent",
        space: "s1",
        tab: "t1",
        on: "vps",
        name: "fixer",
      }),
    ).toEqual([
      "run",
      "--bg",
      "--json",
      "--on",
      "vps",
      "--name",
      "fixer",
      "--cwd",
      "/w",
      "--label",
      "herdr.swarm=acp",
      "--label",
      "herdr.swarm.agent=codex-acp",
      "--label",
      "herdr.space=s1",
      "--label",
      "herdr.tab=t1",
      "--",
      "herdr-swarm",
      "run",
      "codex-acp",
      "--cwd=/w",
      "--permissions=parent",
      "--task=fix it",
    ]);
  });

  it("passes a task that starts with a dash as one --task= argument", () => {
    const args = buildSpawnArgs({ agent: "claude-acp", task: "-n is not a flag" });
    expect(args.at(-1)).toBe("--task=-n is not a flag");
    expect(args.filter((a) => a === "--task")).toEqual([]);
  });
});
