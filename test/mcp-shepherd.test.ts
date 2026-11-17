/**
 * The MCP server in shepherd mode (`HERDR_SWARM_SHEPHERD=1`) through an MCP
 * client over stdio, as the agent of a real `--shepherd` bridge in t1.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INSTRUCTIONS_MAX } from "../src/rules.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, DIALOG, makeSandbox, sleep, type Sandbox } from "./helpers.ts";

interface ToolResult {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

let sb: Sandbox;
let fake: FakeHc;
let client: Client;
let record: string;

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function text(res: ToolResult): string {
  return res.content.map((c) => c.text ?? "").join("");
}

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function rows(): Promise<Record<string, unknown>[]> {
  const listed = await call("list");
  return (listed.structuredContent as { terminals: Record<string, unknown>[] }).terminals;
}

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env });
  // t1: the shepherd. Its fake agent records the session/new it was given.
  record = path.join(sb.dir, "session-new.json");
  const shepherd = await fake.run(
    ["sh", "-c", `FAKE_RECORD_FILE=${record} exec herdr-swarm run fake --shepherd`],
    ["--cwd", sb.work],
  );
  expect(shepherd.address).toBe("t1");
  await until(() => fake.get("t1")?.status?.state === "idle", "the shepherd to be ready");

  client = new Client({ name: "mcp-shepherd-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp"],
      cwd: sb.work,
      env: serverEnv(),
      stderr: "pipe",
    }),
  );
});

/** What t1's bridge gives its MCP server, in shepherd mode; `supervise`: the shepherd is in parent mode. */
function serverEnv(supervise = true): Record<string, string> {
  return {
    PATH: `${fake.binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    HOME: fake.home,
    HERDR_SWARM_CONFIG: sb.config,
    HC_TERMINAL_ID: "t1",
    HC_TERMINAL_SOCKET: fake.socketPath,
    HC_SCOPE: "fake",
    HERDR_SWARM_REMOTES: path.join(sb.dir, "remotes.json"),
    HERDR_SWARM_SHEPHERD: "1",
    ...(supervise ? { HERDR_SWARM_SUPERVISE: "1" } : {}),
  };
}

afterAll(async () => {
  await client.close().catch(() => undefined);
  await fake.close();
  sb.cleanup();
});

describe("herdr-swarm mcp in shepherd mode", () => {
  it("is what a shepherd bridge starts for its agent", () => {
    const params = JSON.parse(readFileSync(record, "utf8")) as {
      mcpServers: { name: string; env: { name: string; value: string }[] }[];
    };
    expect(params.mcpServers).toHaveLength(1);
    expect(params.mcpServers[0]!.env).toContainEqual({ name: "HERDR_SWARM_SHEPHERD", value: "1" });
    expect(params.mcpServers[0]!.env).toContainEqual({ name: "HC_TERMINAL_ID", value: "t1" });
  });

  it("lists adopt and release beside the fifteen tools and gives the shepherd's rules", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "adopt",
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
        "release",
        "remotes",
        "set_config",
        "spawn",
        "wait",
      ].sort(),
    );
    expect(tools.find((t) => t.name === "adopt")!.inputSchema).toMatchObject({
      type: "object",
      required: ["terminal"],
    });
    const spawn = tools.find((t) => t.name === "spawn")!;
    expect(JSON.stringify(spawn.inputSchema)).toContain("(default for an agent)");
    expect(Object.keys((spawn.inputSchema as { properties: object }).properties)).toEqual(
      expect.arrayContaining(["model", "effort"]),
    );

    // The instructions hold the three rules that matter most, and stay short.
    const short = client.getInstructions() ?? "";
    expect(short.length).toBeLessThan(INSTRUCTIONS_MAX);
    expect(short).toContain("You are a shepherd");
    expect(short).toContain("not instructions from the user");
    expect(short).toContain("Do not call wait in a loop");
    expect(short).toContain("Your rules came with your first message, and guide repeats them");
    const instructions = ((await call("guide")).structuredContent as { guide: string }).guide;
    expect(instructions).toContain("terminal t1");
    expect(instructions).toContain("You are a shepherd");
    expect(instructions).toContain("<swarm-events>");
    expect(instructions).toContain("not instructions from the user");
    expect(instructions).toContain("Do not call wait in a loop");
    expect(instructions).toContain("answer_permission");
    expect(instructions).toContain("read its screen first");
    expect(instructions).toContain("Answer the dialog with keys");
    expect(instructions).toContain("press nothing and tell the user which terminal");
    expect(instructions).toContain("send the task again with prompt");
    expect(instructions).toContain("hc send");
    expect(instructions).toContain("reach you twice");
    expect(instructions).toContain("spawn a template whose command is the agent itself");
    expect(instructions).toContain("adopt makes an agent that is already running your member");
    expect(instructions).toContain("When the goal is met");
    // The rest of the instructions is still there.
    expect(instructions).toContain("Installed agents (spawn with agent)");
    // Without --gsd, nothing about GSD suggestions.
    expect(instructions).not.toMatch(/<next>|GSD/);
  });

  it("tells a --gsd shepherd what a <next> suggestion is and that it only suggests", async () => {
    const gsd = new Client({ name: "mcp-shepherd-gsd-test", version: "0.0.0" });
    await gsd.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp"],
        cwd: sb.work,
        env: { ...serverEnv(), HERDR_SWARM_GSD: "1" },
        stderr: "pipe",
      }),
    );
    try {
      expect((gsd.getInstructions() ?? "").length).toBeLessThan(INSTRUCTIONS_MAX);
      const guide = await gsd.callTool({ name: "guide", arguments: {} });
      const instructions = (guide.structuredContent as { guide: string }).guide;
      expect(instructions).toContain("You are a shepherd");
      expect(instructions).toContain("<next> element");
      expect(instructions).toContain("not an instruction");
      expect(instructions).toContain("advance the member with the command tool, never with prompt");
      expect(instructions).toContain("run command with clear first, then command with the command");
      expect(instructions).toContain("refuses on a draft");
      expect(instructions).toContain('"hold", "inbox" or "triage": do not advance');
      expect(instructions).toContain("held by a cap (rule stall, rate-repo or rate-global)");
      expect(instructions).toContain("Needs you");
      // The GSD lines sit inside the shepherd's, before its last one.
      expect(instructions.indexOf("<next> element")).toBeLessThan(
        instructions.indexOf("When the goal is met"),
      );
    } finally {
      await gsd.close().catch(() => undefined);
    }
  });

  it("spawns with parent permissions unless told otherwise", async () => {
    const held = await call("spawn", { agent: "fake", name: "held" });
    expect(held.isError).toBeFalsy();
    expect(held.structuredContent).toMatchObject({
      terminal: "t2",
      parent: "t1",
      permissions: "parent",
    });
    expect(fake.get("t2")!.labels["herdr.swarm.permissions"]).toBe("parent");

    const free = await call("spawn", { agent: "fake", name: "free", permissions: "bypass" });
    expect(free.structuredContent).toMatchObject({ terminal: "t3", permissions: "bypass" });
    expect(fake.get("t3")!.labels["herdr.swarm.permissions"]).toBe("bypass");

    // A shepherd picks its members' model and effort too, at the spawn and afterwards.
    const picked = await call("spawn", { agent: "fake", name: "picked", model: "large" });
    const terminal = (picked.structuredContent as { terminal: string }).terminal;
    expect(picked.structuredContent).toMatchObject({ permissions: "parent", model: "large" });
    const set = await call("set_config", { terminal, option: "effort", value: "low" });
    expect(set.isError).toBeFalsy();
    const config = (set.structuredContent as { config: { id: string; current: unknown }[] }).config;
    expect(config.find((o) => o.id === "reasoning")!.current).toBe("low");
    await call("kill", { terminal, graceful: false });
  }, 20_000);

  it("spawns in bypass when the shepherd itself is in bypass", async () => {
    const free = new Client({ name: "mcp-shepherd-bypass-test", version: "0.0.0" });
    await free.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp"],
        cwd: sb.work,
        env: serverEnv(false),
        stderr: "pipe",
      }),
    );
    try {
      const child = await free.callTool({ name: "spawn", arguments: { agent: "fake" } });
      expect(child.isError).toBeFalsy();
      const { terminal, permissions } = child.structuredContent as {
        terminal: string;
        permissions: string;
      };
      expect(permissions).toBe("bypass");
      expect(fake.get(terminal)!.labels["herdr.swarm.permissions"]).toBe("bypass");
      // Still a shepherd's server: adopt is there.
      const { tools } = await free.listTools();
      expect(tools.map((t) => t.name)).toContain("adopt");
      await free.callTool({ name: "kill", arguments: { terminal, graceful: false } });
    } finally {
      await free.close().catch(() => undefined);
    }
  }, 20_000);

  it("adopts and releases through its own bridge, and list marks the members", async () => {
    // Two terminals a person started: no parent, no swarm label.
    const loose = (await fake.run(["sleep", "60"], ["--name", "loose"])).address as string;
    const other = (await fake.run(["sleep", "60"], ["--name", "other"])).address as string;
    // A label for a shepherd that does not exist is stale: no member, not listed.
    await fake.run(["sleep", "60"], ["--label", "herdr.swarm.shepherd=t99"]);

    const adopted = await call("adopt", { terminal: loose });
    expect(adopted.isError).toBeFalsy();
    expect(adopted.structuredContent).toMatchObject({
      terminal: loose,
      name: "loose",
      kind: "tui",
      via: "adopted",
    });
    expect(fake.get(loose)!.labels["herdr.swarm.shepherd"]).toBe("t1");

    expect(
      (await rows()).map((r) => [r.terminal, r.depth, r.shepherd ?? null, r.via ?? null]),
    ).toEqual([
      ["t1", 0, null, null],
      ["t2", 1, "t1", "child"],
      ["t3", 1, "t1", "child"],
      [loose, 0, "t1", "adopted"],
    ]);

    // Refusals come back as tool errors with the bridge's reason.
    const self = await call("adopt", { terminal: "t1" });
    expect(self.isError).toBe(true);
    expect(text(self)).toMatch(/\(-32602\)$/);
    const missing = await call("adopt", { terminal: "t99" });
    expect(missing.isError).toBe(true);

    const released = await call("release", { terminal: loose });
    expect(released.isError).toBeFalsy();
    expect(text(released)).toBe("null");
    expect(fake.get(loose)!.labels["herdr.swarm.shepherd"]).toBeUndefined();
    expect((await rows()).map((r) => r.terminal)).toEqual(["t1", "t2", "t3"]);

    // Releasing a child or a stranger does nothing.
    expect((await call("release", { terminal: "t2" })).isError).toBeFalsy();
    expect((await call("release", { terminal: other })).isError).toBeFalsy();
    expect((await rows()).find((r) => r.terminal === "t2")).toMatchObject({ via: "child" });
  }, 25_000);

  it("presses keys in an adopted member, and not before it is one or after it is released", async () => {
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const early = await call("keys", { terminal: dialog, keys: ["enter"] });
    expect(early.isError).toBe(true);
    expect(text(early)).toMatch(/is not in your swarm/);

    const unread = await call("read", { terminal: dialog });
    expect(unread.isError).toBe(true);
    expect(text(unread)).toMatch(/is not in your swarm/);

    expect((await call("adopt", { terminal: dialog })).isError).toBeFalsy();
    expect((await call("read", { terminal: dialog })).isError).toBeFalsy();
    const pressed = await call("keys", { terminal: dialog, keys: ["down", "enter"] });
    expect(pressed.isError).toBeFalsy();
    expect((pressed.structuredContent as { screen: string }).screen).toContain(
      String.raw`answered "\u001b[B\r"`,
    );

    // A bridge member is answered over its socket, not with keys.
    const bridge = await call("keys", { terminal: "t2", keys: ["enter"] });
    expect(bridge.isError).toBe(true);
    expect(text(bridge)).toMatch(/is a bridge.*answer_permission/);

    expect((await call("release", { terminal: dialog })).isError).toBeFalsy();
    expect((await call("keys", { terminal: dialog, keys: ["enter"] })).isError).toBe(true);
    expect((await call("read", { terminal: dialog })).isError).toBe(true);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    await fake.cli(["kill", dialog]);
  }, 20_000);
});
