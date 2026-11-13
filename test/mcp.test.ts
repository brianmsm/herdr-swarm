import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INSTRUCTIONS_MAX } from "../src/rules.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, DIALOG, makeSandbox, menuArgv, sleep, type Sandbox } from "./helpers.ts";

interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

let sb: Sandbox;
let fake: FakeHc;
let client: Client;
let stderr = "";

/** A transport running `herdr-swarm mcp` from source as terminal t1, under the fake hc. */
function serverTransport(extraEnv: Record<string, string> = {}): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    cwd: sb.work,
    env: {
      PATH: `${fake.binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: fake.home,
      HERDR_SWARM_CONFIG: sb.config,
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: fake.socketPath,
      HC_SCOPE: "fake",
      HERDR_SWARM_REMOTES: path.join(sb.dir, "remotes.json"),
      ...extraEnv,
    },
    stderr: "pipe",
  });
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function text(res: ToolResult): string {
  return res.content.map((c) => c.text ?? "").join("");
}

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env, machines: { lab: {} } });
  const templates = path.join(fake.home, ".config", "herdr-core", "templates");
  mkdirSync(templates, { recursive: true });
  writeFileSync(
    path.join(templates, "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews code\ncommand: herdr-swarm run fake\n---\nYou review.\n",
  );
  // One A2A remote nothing listens on: the instructions name it; its card fails to load.
  writeFileSync(
    path.join(sb.dir, "remotes.json"),
    JSON.stringify({ lab: { url: "http://127.0.0.1:1", token: "t" } }),
  );
  // t1: the caller, a bridge around the fake agent, so it reports status like a real parent.
  const parent = await fake.run(["herdr-swarm", "run", "fake"], ["--cwd", sb.work]);
  expect(parent.address).toBe("t1");
  for (let i = 0; i < 100 && !fake.get("t1")?.status; i++) await sleep(100);

  const transport = serverTransport();
  transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  client = new Client({ name: "mcp-test", version: "0.0.0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close().catch(() => undefined);
  await fake.close();
  sb.cleanup();
});

describe("herdr-swarm mcp", () => {
  it("lists the fifteen tools and tells the agent its terminal, agents, templates and remotes", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "answer_menu",
        "answer_permission",
        "cancel",
        "command",
        "delegate",
        "delegate_cancel",
        "delegate_wait",
        "guide",
        "keys",
        "kill",
        "list",
        "prompt",
        "read",
        "remotes",
        "set_config",
        "spawn",
        "wait",
      ].sort(),
    );
    const spawn = tools.find((t) => t.name === "spawn")!;
    expect(spawn.description).toContain("Returns at once");
    expect(spawn.inputSchema).toMatchObject({ type: "object" });
    expect(tools.find((t) => t.name === "delegate")!.inputSchema).toMatchObject({
      type: "object",
      required: ["remote", "text"],
    });
    // Not a shepherd: no adopt or release, bypass stays the default, no shepherd rules.
    expect(JSON.stringify(spawn.inputSchema)).toContain("bypass (default)");
    // The instructions are short: a client may cut them, or show the agent none.
    const short = client.getInstructions() ?? "";
    expect(short.length).toBeLessThan(INSTRUCTIONS_MAX);
    expect(short).toContain("terminal t1");
    expect(short).toContain("Call guide before your first spawn");
    expect(short).toContain("reach only your own swarm");
    expect(short).not.toMatch(/shepherd|swarm-events|<next>/);
    // The guide tool holds the whole text.
    expect(tools.find((t) => t.name === "guide")!.description).toContain("before your first spawn");
    const instructions = ((await call("guide")).structuredContent as { guide: string }).guide;
    expect(instructions).not.toMatch(/shepherd|swarm-events|<next>/);
    expect(instructions).toContain("terminal t1");
    // t1 has run the fake agent here: what it offered is listed with it.
    expect(instructions).toContain(
      "- fake (model: small, medium, large; effort: low, medium, high)",
    );
    expect(instructions).toContain("spawn takes model and effort for a registry agent");
    expect(JSON.stringify(spawn.inputSchema)).toContain("The model the agent runs on");
    expect(Object.keys((spawn.inputSchema as { properties: object }).properties)).toEqual(
      expect.arrayContaining(["model", "effort"]),
    );
    expect(instructions).toContain("- reviewer: Reviews code");
    expect(instructions).toContain("Machines (spawn with on");
    expect(instructions).toContain("- lab (connected): lab.fake");
    expect(instructions).toContain("A2A remotes (delegate with remote");
    expect(instructions).toContain("- lab: http://127.0.0.1:1");
  }, 20_000);

  it("reaches the A2A client through remotes, delegate and delegate_cancel", async () => {
    const listed = await call("remotes");
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toEqual({
      remotes: [
        {
          name: "lab",
          url: "http://127.0.0.1:1",
          header: "Authorization",
          token: true,
          error: expect.any(String),
        },
      ],
    });
    const unknown = await call("delegate", { remote: "nope", text: "hi" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/unknown remote "nope" \(known: lab\)/);
    const dead = await call("delegate_cancel", { remote: "lab", taskId: "t" });
    expect(dead.isError).toBe(true);
    expect(text(dead)).toMatch(/fetch|ECONNREFUSED|card/i);
  });

  it("spawns, waits, reads, lists, prompts and kills a child", async () => {
    const spawned = await call("spawn", { agent: "fake", task: "ping", cwd: "." });
    expect(spawned.isError).toBeFalsy();
    expect(spawned.structuredContent).toMatchObject({
      terminal: "t2",
      agent: "fake",
      parent: "t1",
      cwd: realpathSync(sb.work),
      permissions: "bypass",
    });
    expect(JSON.parse(text(spawned))).toEqual(spawned.structuredContent);

    const waited = await call("wait", { terminal: "t2", timeoutSeconds: 10 });
    expect(waited.structuredContent).toMatchObject({
      terminal: "t2",
      settled: true,
      reason: "turn_end",
      status: "done",
      turn: 1,
    });
    expect((waited.structuredContent as { reply: string }).reply).toContain("pong");

    const transcript = await call("read", { terminal: "t2" });
    expect((transcript.structuredContent as { text: string }).text).toContain("> ping\npong");

    const listed = await call("list");
    const terminals = (listed.structuredContent as { terminals: Record<string, unknown>[] })
      .terminals;
    expect(terminals.map((t) => [t.terminal, t.parent, t.depth])).toEqual([
      ["t1", null, 0],
      ["t2", "t1", 1],
    ]);

    const prompted = await call("prompt", { terminal: "t2", text: "again" });
    expect(prompted.structuredContent).toEqual({ turn: 2 });
    const both = await call("wait", { terminals: ["t2"], timeoutSeconds: 10 });
    const results = (both.structuredContent as { results: Record<string, unknown>[] }).results;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ terminal: "t2", settled: true, turn: 2 });

    const killed = await call("kill", { terminal: "t2" });
    expect(killed.isError).toBeFalsy();
    expect(text(killed)).toBe("null");
    expect(killed.structuredContent).toBeUndefined();
    expect(fake.get("t2")!.state).toBe("finished");
  }, 25_000);

  it("spawns a child on a machine and drives it through hc exec", async () => {
    const spawned = await call("spawn", { agent: "fake", task: "ping", on: "lab" });
    expect(spawned.isError).toBeFalsy();
    expect(spawned.structuredContent).toMatchObject({ terminal: "lab/t1", agent: "fake" });
    const waited = await call("wait", { terminal: "lab/t1", timeoutSeconds: 10 });
    expect(waited.structuredContent).toMatchObject({
      terminal: "lab/t1",
      settled: true,
      reason: "turn_end",
      reply: "pong",
    });
    const execs = fake.state.commands.filter((c) => c[0] === "exec" && c[2] === "lab");
    expect(execs.at(-1)!.slice(execs.at(-1)!.indexOf("--") + 1, -2)).toEqual([
      "herdr-swarm",
      "wait",
      "t1",
      "--json",
    ]);
    const listed = await call("list");
    const rows = (listed.structuredContent as { terminals: Record<string, unknown>[] }).terminals;
    expect(rows.find((r) => r.terminal === "lab/t1")).toMatchObject({
      machine: "lab",
      driver: "exec",
    });
    const killed = await call("kill", { terminal: "lab/t1" });
    expect(killed.isError).toBeFalsy();
    expect(fake.get("lab/t1")!.state).toBe("finished");
  }, 30_000);

  it("spawns on a model and an effort, and reads and sets them with set_config", async () => {
    const spawned = await call("spawn", { agent: "fake", model: "large", effort: "high" });
    expect(spawned.isError).toBeFalsy();
    const child = spawned.structuredContent as { terminal: string };
    expect(child).toMatchObject({ agent: "fake", model: "large", effort: "high" });
    expect(fake.get(child.terminal)!.argv).toEqual(
      expect.arrayContaining(["--model=large", "--effort=high"]),
    );
    const terminal = child.terminal;
    type Config = { terminal: string; config: { id: string; current: unknown }[] };
    const current = (r: ToolResult): Record<string, unknown> =>
      Object.fromEntries((r.structuredContent as Config).config.map((o) => [o.id, o.current]));

    // Without value it reads: every option, or the one named.
    const all = await call("set_config", { terminal });
    expect(all.isError).toBeFalsy();
    expect((all.structuredContent as Config).terminal).toBe(terminal);
    expect(current(all)).toEqual({ model: "large", reasoning: "high", mode: "yolo", fast: false });
    const one = await call("set_config", { terminal, option: "effort" });
    expect(current(one)).toEqual({ reasoning: "high" });

    const set = await call("set_config", { terminal, option: "model", value: "small" });
    expect(set.isError).toBeFalsy();
    // `small` has no `high`: the agent moved the effort, and the answer shows it.
    expect(current(set)).toMatchObject({ model: "small", reasoning: "medium" });
    expect(
      current(await call("set_config", { terminal, option: "fast", value: true })),
    ).toMatchObject({ fast: true });

    const bad = await call("set_config", { terminal, option: "model", value: "huge" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/unknown value for model: huge \(offered: small, medium, large\)/);
    const unknown = await call("set_config", { terminal, option: "nope" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/has no option nope/);
    const noOption = await call("set_config", { terminal, value: "large" });
    expect(text(noOption)).toMatch(/needs option with value/);

    // A template's command picks its own model.
    const template = await call("spawn", { template: "reviewer", model: "large" });
    expect(template.isError).toBe(true);
    expect(text(template)).toMatch(/template "reviewer" picks its own model/);
    // A value the agent does not offer: the child runs on its default and the result says so.
    const plain = await call("spawn", { agent: "fake", effort: "extreme" });
    expect(plain.structuredContent).toMatchObject({ effort: "medium" });
    expect((plain.structuredContent as { warnings: string[] }).warnings[0]).toMatch(
      /^effort extreme was not set \(fake runs on medium\)/,
    );
    await call("kill", { terminal: (plain.structuredContent as { terminal: string }).terminal });
    await call("kill", { terminal, graceful: false });
  }, 30_000);

  it("returns isError results instead of throwing", async () => {
    const both = await call("spawn", { agent: "fake", template: "reviewer" });
    expect(both.isError).toBe(true);
    expect(text(both)).toMatch(/exactly one of agent or template/);
    const unknown = await call("read", { terminal: "t99" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/no terminal t99/);
    expect(stderr).not.toMatch(/Error:/);
  });

  it("presses keys in a plain terminal child, and in nothing outside its swarm", async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === "keys")!;
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["terminal", "keys"] });
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    const pressed = await call("keys", { terminal: dialog, keys: ["down", "enter"] });
    expect(pressed.isError).toBeFalsy();
    expect(pressed.structuredContent).toMatchObject({
      terminal: dialog,
      keys: ["down", "enter"],
      status: null,
      turn: 0,
    });
    expect((pressed.structuredContent as { screen: string }).screen).toContain(
      String.raw`answered "\u001b[B\r"`,
    );
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);

    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const refused = await call("keys", { terminal: stranger, keys: ["enter"] });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/is not in your swarm/);
    // The caller's own terminal is a bridge, and its own.
    expect(text(await call("keys", { terminal: "t1", keys: ["enter"] }))).toMatch(
      /your own terminal/,
    );
    const unknown = await call("keys", { terminal: dialog, keys: ["bogus"] });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/unknown key .*bogus/);
    const none = await call("keys", { terminal: dialog, keys: [] }).catch((err: unknown) => ({
      isError: true,
      content: [{ type: "text", text: String(err) }],
    }));
    expect(none.isError).toBe(true);
    expect(fake.get(stranger)!.keys).toEqual([]);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    await fake.cli(["kill", dialog]);
    await fake.cli(["kill", stranger]);
  });

  it("answers a question menu in a plain terminal child, and in nothing outside its swarm", async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === "answer_menu")!;
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["terminal"] });
    const fruit = {
      header: "Pick",
      question: "Which fruit?",
      options: ["Apple", "Banana (Recommended)", "Cherry"],
    };
    const t = (await fake.run(menuArgv([fruit]), ["--no-notify"], "t1")).address as string;
    for (let i = 0; i < 50 && fake.get(t)?.status?.state !== "blocked"; i++) await sleep(50);
    const dry = await call("answer_menu", { terminal: t, dryRun: true });
    expect(dry.isError).toBeFalsy();
    expect(dry.structuredContent).toMatchObject({
      terminal: t,
      answered: false,
      dryRun: true,
      plan: "choose 2. Banana (Recommended)",
      trace: [],
    });
    expect(fake.get(t)!.keys).toEqual([]);
    const done = await call("answer_menu", { terminal: t });
    expect(done.structuredContent).toMatchObject({
      terminal: t,
      answered: true,
      picks: [{ question: "Which fruit?", chosen: ["Banana (Recommended)"] }],
      trace: ["down", "enter:2"],
    });
    expect((done.structuredContent as { screen: string }).screen).toContain("picked");

    const stranger = (await fake.run(menuArgv([fruit]), ["--no-notify"])).address as string;
    const refused = await call("answer_menu", { terminal: stranger });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/is not in your swarm: answer_menu reaches only/);
    expect(text(await call("answer_menu", { terminal: "t1" }))).toMatch(/your own terminal/);
    expect(fake.get(stranger)!.keys).toEqual([]);
    expect(((await call("guide")).structuredContent as { guide: string }).guide).toContain(
      "answer_menu",
    );
    await fake.cli(["kill", t]);
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("drives and reads only terminals of its own swarm", async () => {
    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const sends = (): number =>
      fake.state.commands.filter((c) => ["send", "interrupt", "kill"].includes(c[0]!)).length;
    const before = sends();
    const calls: [string, Record<string, unknown>][] = [
      ["prompt", { terminal: stranger, text: "hello" }],
      ["wait", { terminal: stranger, timeoutSeconds: 1 }],
      ["wait", { terminals: [stranger], timeoutSeconds: 1 }],
      ["read", { terminal: stranger }],
      ["cancel", { terminal: stranger }],
      ["kill", { terminal: stranger }],
      ["answer_permission", { terminal: stranger, requestId: "r", optionId: "allow" }],
      ["set_config", { terminal: stranger }],
      ["set_config", { terminal: stranger, option: "model", value: "large" }],
    ];
    for (const [name, args] of calls) {
      const refused = await call(name, args);
      expect(refused.isError, name).toBe(true);
      expect(text(refused), name).toMatch(/is not in your swarm/);
    }
    expect(text(await call("kill", { terminal: "t1" }))).toMatch(/your own terminal/);
    expect(sends()).toBe(before);
    expect(fake.get(stranger)!.state).not.toBe("finished");
    // list is not scoped: the stranger is still shown.
    const listed = (await call("list", {})).structuredContent as {
      terminals: { terminal: string }[];
    };
    expect(listed.terminals.map((t) => t.terminal)).toContain("t1");

    // A terminal started under the caller's, by something other than this server.
    const below = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    expect((await call("read", { terminal: below })).isError).toBeFalsy();
    expect((await call("kill", { terminal: below, graceful: false })).isError).toBeFalsy();
    await fake.cli(["kill", stranger]);
  }, 20_000);

  it("caps wait under the agent's tool timeout when the bridge passed one", async () => {
    // A child whose turn outlasts any cap; its env is set through the shell since
    // the library cannot set a child's environment.
    const slow = await fake.run(
      ["sh", "-c", "FAKE_DELAY_MS=20000 exec herdr-swarm run fake"],
      ["--no-notify", "--cwd", sb.work],
      "t1",
    );
    const terminal = slow.address as string;
    for (let i = 0; i < 100 && !fake.get(terminal)?.status; i++) await sleep(100);

    // 15 s minus the 10 s margin: every wait ends within 5 s.
    const capped = new Client({ name: "mcp-test-capped", version: "0.0.0" });
    await capped.connect(serverTransport({ HERDR_SWARM_TOOL_TIMEOUT: "15" }));
    try {
      const { tools } = await capped.listTools();
      expect(tools.find((t) => t.name === "wait")!.description).toContain("capped at 5 s");
      const prompted = (await capped.callTool({
        name: "prompt",
        arguments: { terminal, text: "take your time" },
      })) as ToolResult;
      expect(prompted.structuredContent).toEqual({ turn: 1 });
      const started = Date.now();
      const waited = (await capped.callTool({
        name: "wait",
        arguments: { terminal, timeoutSeconds: 600 },
      })) as ToolResult;
      const elapsed = Date.now() - started;
      expect(waited.structuredContent).toMatchObject({
        terminal,
        settled: false,
        reason: "timeout",
        status: "working",
      });
      expect(elapsed).toBeGreaterThanOrEqual(4900);
      expect(elapsed).toBeLessThan(8000);
      await capped.callTool({ name: "kill", arguments: { terminal, graceful: false } });
      expect(fake.get(terminal)!.state).toBe("finished");
    } finally {
      await capped.close().catch(() => undefined);
    }
  }, 30_000);
});
