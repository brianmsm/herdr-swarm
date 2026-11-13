import net from "node:net";
import { describe, expect, it } from "vitest";

import { connectBridge, parseCtlArgs } from "../src/ctl.ts";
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

  it("passes --shepherd on to the bridge", () => {
    const args = buildSpawnArgs({ agent: "claude-acp", shepherd: true, task: "ship it" });
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "herdr-swarm",
      "run",
      "claude-acp",
      "--shepherd",
      "--task=ship it",
    ]);
    expect(buildSpawnArgs({ agent: "claude-acp" })).not.toContain("--shepherd");
  });

  it("passes --gsd on with --shepherd only", () => {
    const args = buildSpawnArgs({ agent: "claude-acp", shepherd: true, gsd: true });
    expect(args.slice(args.indexOf("--"))).toEqual([
      "--",
      "herdr-swarm",
      "run",
      "claude-acp",
      "--shepherd",
      "--gsd",
    ]);
    expect(buildSpawnArgs({ agent: "claude-acp", gsd: true })).not.toContain("--gsd");
  });

  it("passes --triage as one argument, under --golden only", () => {
    const opts = { agent: "claude-acp", shepherd: true, gsd: true, triage: "cmd:-x y" };
    expect(buildSpawnArgs({ ...opts, golden: true }).at(-1)).toBe("--triage=cmd:-x y");
    expect(buildSpawnArgs(opts).join(" ")).not.toContain("--triage");
  });

  it("passes a task that starts with a dash as one --task= argument", () => {
    const args = buildSpawnArgs({ agent: "claude-acp", task: "-n is not a flag" });
    expect(args.at(-1)).toBe("--task=-n is not a flag");
    expect(args.filter((a) => a === "--task")).toEqual([]);
  });
});

describe("connectBridge", () => {
  it("hands the listener a notification sent in the same chunk as the hello reply", async () => {
    // A bridge stand-in: refuses the first token, and answers a good hello with the
    // reply and a turn.end in one write, so both reach the client in one chunk.
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        const req = JSON.parse(chunk.trim()) as {
          id: number;
          method: string;
          params: { token: string };
        };
        if (req.method !== "hello") return;
        if (req.params.token !== "good") {
          const error = { code: -32001, message: "unauthorized" };
          socket.end(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error })}\n`);
          return;
        }
        const reply = { jsonrpc: "2.0", id: req.id, result: { bridge: {}, state: { turn: 1 } } };
        const ended = { jsonrpc: "2.0", method: "turn.end", params: { turn: 1 } };
        socket.write(`${JSON.stringify(reply)}\n${JSON.stringify(ended)}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const seen: [string, unknown][] = [];
    try {
      const { client, hello } = await connectBridge(
        { port, tokens: ["bad", "good"] },
        "test",
        (method, params) => seen.push([method, params]),
      );
      expect(hello).toEqual({ bridge: {}, state: { turn: 1 } });
      expect(seen).toEqual([["turn.end", { turn: 1 }]]);
      // The refused connection's close never reaches the listener.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(seen).toHaveLength(1);
      client.end();
    } finally {
      server.close();
    }
  });
});
