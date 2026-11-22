import { execFile } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { splitScreen } from "../src/gsd/policy.ts";
import type { State } from "../src/state.ts";
import {
  answerMenu,
  answerPermission,
  cancel,
  FINISHED_MAX,
  formatConfig,
  formatSwarm,
  formatTranscript,
  getConfig,
  isBridge,
  kill,
  listSwarm,
  pressKeys,
  requireInSwarm,
  prompt,
  read,
  sendCommand,
  setConfig,
  spawnChild,
  wait,
  whoami,
} from "../src/swarm.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import {
  CLI,
  DIALOG,
  inputBoxArgv,
  makeSandbox,
  menuArgv,
  sleep,
  type MenuQuestion,
  type Sandbox,
} from "./helpers.ts";

const execFileAsync = promisify(execFile);

let sb: Sandbox;
let fake: FakeHc;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  sb = makeSandbox();
  // `slow`: the fake agent with a 10 s session/set_mode, so its bridge reports no
  // status for that long after publishing its port.
  const registry = JSON.parse(readFileSync(sb.config, "utf8")) as {
    agents: Record<string, Record<string, unknown>>;
  };
  registry.agents.slow = { ...registry.agents.fake, env: { FAKE_SET_MODE_DELAY_MS: "10000" } };
  writeFileSync(sb.config, JSON.stringify(registry));
  fake = await startFakeHc(sb.dir, { env: sb.env });
  // A template whose program is the bridge with the fake agent.
  const templates = path.join(fake.home, ".config", "herdr-core", "templates");
  mkdirSync(templates, { recursive: true });
  writeFileSync(
    path.join(templates, "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews code\ncommand: herdr-swarm run fake\n---\nYou review code.\nReport findings.\n",
  );
  // The test process is the caller: it lives in t1, a bridge started under the fake hc.
  const parent = await fake.run(["herdr-swarm", "run", "fake"], ["--cwd", sb.work]);
  expect(parent.address).toBe("t1");
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("HC_")) delete process.env[key];
  process.env.PATH = `${fake.binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.HOME = fake.home;
  process.env.HERDR_SWARM_CONFIG = sb.config;
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = fake.socketPath;
  process.env.HC_SCOPE = "fake";
  await waitForPort("t1");
});

afterAll(async () => {
  process.env = savedEnv;
  await fake.close();
  sb.cleanup();
});

async function waitForPort(address: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (fake.get(address)?.labels["herdr.swarm.port"]) return;
    await sleep(100);
  }
  throw new Error(`${address} published no port`);
}

/** A bridge child of t1 whose fake agent sees `env` (the lib cannot set a child's env). */
async function bridgeWithEnv(env: Record<string, string>, args: string[] = []): Promise<string> {
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const line = `${assignments} exec herdr-swarm run fake ${args.join(" ")}`;
  const started = await fake.run(["sh", "-c", line], ["--no-notify", "--cwd", sb.work], "t1");
  const address = started.address as string;
  await waitForPort(address);
  for (let i = 0; i < 100 && !fake.get(address)?.status; i++) await sleep(100);
  return address;
}

async function readUntil(terminal: string, needle: string, ms = 5000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const { text } = await read(terminal, { turns: 5 });
    if (text.includes(needle) || Date.now() > deadline) return text;
    await sleep(100);
  }
}

describe("swarm library", () => {
  it("knows its own terminal and recognises bridges", async () => {
    expect(whoami()).toBe("t1");
    expect(isBridge({ address: "x", labels: { "herdr.swarm": "acp" } })).toBe(true);
    expect(isBridge({ address: "x", labels: {} })).toBe(false);
    const idle = await wait(["t1"], 5);
    expect(idle[0]).toMatchObject({ terminal: "t1", settled: true, reason: "idle", turn: 0 });
  });

  it("spawns a child bridge, prompts it, waits, reads and lists it under the caller", async () => {
    const child = await spawnChild({ agent: "fake", task: "ping", name: "worker", cwd: sb.work });
    expect(child).toEqual({
      terminal: "t2",
      agent: "fake",
      name: "worker",
      parent: "t1",
      cwd: sb.work,
      permissions: "bypass",
      // What the bridge's session runs on, read once it was ready.
      model: "medium",
      effort: "medium",
    });
    const t = fake.get("t2")!;
    expect(t.argv.slice(0, 3)).toEqual(["herdr-swarm", "run", "fake"]);
    expect(t.notify).toBe(false);
    expect(t.labels).toMatchObject({ "herdr.swarm": "acp", "herdr.swarm.agent": "fake" });

    const [done] = await wait(["t2"], 10);
    expect(done).toMatchObject({
      terminal: "t2",
      settled: true,
      reason: "turn_end",
      status: "done",
      stopReason: "end_turn",
      turn: 1,
      reply: "pong",
      pendingPermissions: [],
      exit: null,
    });

    const transcript = await read("t2");
    expect(transcript.text).toBe("> ping\npong\n[execute] Fake tool (completed)\n\n-- end_turn --");

    const res = await prompt("t2", "again");
    expect(res).toEqual({ turn: 2 });
    const [second] = await wait(["t2"], 10);
    expect(second).toMatchObject({ settled: true, reason: "turn_end", turn: 2, reply: "pong" });
    const two = await read("t2", { turns: 2 });
    expect(two.text).toContain("> ping\n");
    expect(two.text).toContain("> again\n");
    const small = await read("t2", { maxChars: 12 });
    expect(small.text).toMatch(/^\[truncated\]\n.{12}$/s);

    const members = await listSwarm();
    expect(members.map((m) => [m.terminal, m.parent, m.depth])).toEqual([
      ["t1", null, 0],
      ["t2", "t1", 1],
    ]);
    expect(members[1]).toMatchObject({
      agent: "fake",
      name: "worker",
      status: "done",
      permissions: "bypass",
      cwd: sb.work,
      state: "live",
      bridge: true,
    });
    expect(formatSwarm(members)).toBe(
      [
        `t1    fake  -       idle  bypass  ${sb.work}`,
        `  t2  fake  worker  done  bypass  ${sb.work}`,
      ].join("\n"),
    );
    const { stdout } = await execFileAsync(process.execPath, [CLI, "ls"], { env: process.env });
    expect(stdout).toBe(`${formatSwarm(members)}\n`);
    const json = await execFileAsync(process.execPath, [CLI, "ls", "--json"], { env: process.env });
    expect(JSON.parse(json.stdout)).toEqual(members);
  });

  it("races terminals, cancels a running turn, and kills gracefully then by force", async () => {
    // Far longer than the quick child needs even on a loaded machine: the race must
    // end because quick settled, not because slow finished its turn.
    const slow = await bridgeWithEnv({ FAKE_DELAY_MS: "20000" });
    const quick = await spawnChild({ agent: "fake", cwd: sb.work, task: "go" });
    await prompt(slow, "take your time");
    const results = await wait([slow, quick.terminal], 10);
    const byTerminal = Object.fromEntries(results.map((r) => [r.terminal, r]));
    expect(byTerminal[quick.terminal]).toMatchObject({ settled: true, reason: "turn_end" });
    expect(byTerminal[slow]).toMatchObject({
      settled: false,
      reason: "timeout",
      status: "working",
    });

    await cancel(slow);
    const [cancelled] = await wait([slow], 10);
    expect(cancelled).toMatchObject({ settled: true, reason: "turn_end", stopReason: "cancelled" });

    await kill(slow);
    expect(fake.get(slow)!.state).toBe("finished");
    expect(fake.get(slow)!.exit_code).toBe(0);

    await kill(quick.terminal, false);
    expect(fake.get(quick.terminal)!.state).toBe("finished");
    expect(fake.get(quick.terminal)!.exit_code).toBe(1);
    const [gone] = await wait([quick.terminal], 5);
    expect(gone).toMatchObject({ settled: true, reason: "exit", exit: { code: 1 } });
    // Killing a finished terminal is a no-op.
    await kill(quick.terminal);
  });

  it("holds a permission in parent mode and answers it", async () => {
    const terminal = await bridgeWithEnv({ FAKE_PERMISSION: "1" }, ["--permissions", "parent"]);
    expect(fake.get(terminal)!.labels["herdr.swarm.permissions"]).toBe("parent");
    await prompt(terminal, "ping");
    const blocked = (await wait([terminal], 10))[0]!;
    expect(blocked).toMatchObject({ settled: true, reason: "permission", status: "blocked" });
    expect(blocked.pendingPermissions).toHaveLength(1);
    const request = blocked.pendingPermissions[0]!;
    await answerPermission(terminal, request.requestId, "allow");
    const [after] = await wait([terminal], 10);
    expect(after).toMatchObject({ settled: true, reason: "turn_end", reply: "pong (allow)" });
    await expect(answerPermission("t1", "nope", "allow")).rejects.toThrow(/unknown_request/);
    await kill(terminal);
  });

  it("spawns a template and hc types the role body plus the task as the first prompt", async () => {
    const child = await spawnChild({ template: "reviewer", task: "look at src", cwd: sb.work });
    expect(child).toMatchObject({
      agent: "reviewer",
      template: "reviewer",
      parent: "t1",
      cwd: sb.work,
      permissions: "bypass",
      firstMessage: { sent: true },
    });
    const t = fake.get(child.terminal)!;
    expect(t.template).toBe("reviewer");
    const [done] = await wait([child.terminal], 10);
    expect(done).toMatchObject({ settled: true, reason: "turn_end", reply: "pong" });
    const text = (await read(child.terminal)).text;
    expect(text).toContain(
      '> <hc from="t1" reach="hc send t1 when done or stuck">You review code.\nReport findings.\n\nlook at src</hc>',
    );
    const members = await listSwarm();
    const row = members.find((m) => m.terminal === child.terminal)!;
    expect(row).toMatchObject({ template: "reviewer", agent: "fake", parent: "t1", depth: 1 });
    await kill(child.terminal);
  });

  it("drives a plain status-reporting terminal through hc", async () => {
    const tui = [
      'process.stdout.write("\\x1b]7501;state=idle:app=tui\\x1b\\\\");',
      'require("readline").createInterface({ input: process.stdin }).on("line", (line) => {',
      "  if (!line.trim()) return;",
      '  process.stdout.write("\\x1b]7501;state=working:app=tui\\x1b\\\\");',
      '  process.stdout.write("got: " + line + "\\n");',
      '  process.stdout.write("\\x1b]7501;state=done:app=tui\\x1b\\\\");',
      "});",
    ].join("\n");
    const plain = await fake.run([process.execPath, "-e", tui], [], "t1");
    const terminal = plain.address as string;
    // Ready once the program reported its first status; a fixed delay loses under load.
    for (let i = 0; i < 100 && !fake.get(terminal)?.status; i++) await sleep(100);
    const sent = await prompt(terminal, "hello");
    expect(sent).toMatchObject({ started: true });
    const done = (await wait([terminal], 5))[0]!;
    expect(done).toMatchObject({ settled: true, reason: "turn_end", status: "done", turn: 1 });
    expect(done.reply).toContain('got: <hc from="t1">hello</hc>');
    expect((await read(terminal)).text).toContain("got: ");
    const members = await listSwarm();
    expect(members.find((m) => m.terminal === terminal)).toMatchObject({
      agent: "tui",
      parent: "t1",
      bridge: false,
    });
    await cancel(terminal);
    await kill(terminal);
    const [gone] = await wait([terminal], 5);
    expect(gone).toMatchObject({ settled: true, reason: "exit" });
    // Started without --no-notify: hc types the exit note into t1, which runs it as a prompt.
    expect(await readUntil("t1", "exited (")).toContain(`> <hc>${terminal} exited (`);
  });

  it("sees a turn.end that arrives in the same chunk as the hello reply", async () => {
    // A scripted bridge: hello shows turn 1 running, and the same write carries its
    // turn.end; `state` afterwards has the finished turn. A client that listens
    // only after hello returns would miss the turn.end and wait out the timeout.
    const snapshot = (running: boolean): State => ({
      status: { state: running ? "working" : "done" },
      sessionId: "s",
      turn: 1,
      running,
      queued: 0,
      transcript: running
        ? [{ turn: 1, role: "user", text: "hi" }]
        : [
            { turn: 1, role: "user", text: "hi" },
            { turn: 1, role: "agent", text: "pong from the wire" },
          ],
      toolCalls: {},
      plan: null,
      modes: { available: [], current: null },
      config: [],
      commands: [],
      pendingPermissions: [],
      lastStopReason: running ? null : "end_turn",
      error: null,
      shepherd: null,
    });
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of chunk.split("\n").filter(Boolean)) {
          const req = JSON.parse(line) as { id: number; method: string };
          const reply = (result: unknown): string =>
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`;
          if (req.method === "hello") {
            const params = { turn: 1, stopReason: "end_turn" };
            const ended = { jsonrpc: "2.0", method: "turn.end", params };
            socket.write(
              `${reply({ bridge: {}, state: snapshot(true) })}${JSON.stringify(ended)}\n`,
            );
          } else if (req.method === "state") socket.write(reply(snapshot(false)));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    // Registered with hc as a bridge: the port label and a token file are all wait needs.
    const started = await fake.run(
      ["sleep", "60"],
      ["--no-notify", "--label", "herdr.swarm=acp", "--label", `herdr.swarm.port=${port}`],
      "t1",
    );
    const terminal = started.address as string;
    mkdirSync(path.join(fake.home, ".herdr", "swarm"), { recursive: true });
    writeFileSync(path.join(fake.home, ".herdr", "swarm", `${terminal}.token`), "scripted\n");
    try {
      const [result] = await wait([terminal], 5);
      expect(result).toMatchObject({
        terminal,
        settled: true,
        reason: "turn_end",
        status: "done",
        stopReason: "end_turn",
        turn: 1,
        reply: "pong from the wire",
      });
    } finally {
      await fake.cli(["kill", terminal]);
      server.close();
    }
  });

  it("kills through hc a bridge that takes the connection and never answers", async () => {
    // A stopped bridge process: the kernel still completes the connection.
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const started = await fake.run(
      ["sleep", "60"],
      ["--no-notify", "--label", "herdr.swarm=acp", "--label", `herdr.swarm.port=${port}`],
      "t1",
    );
    const terminal = started.address as string;
    mkdirSync(path.join(fake.home, ".herdr", "swarm"), { recursive: true });
    writeFileSync(path.join(fake.home, ".herdr", "swarm", `${terminal}.token`), "scripted\n");
    try {
      await kill(terminal, false);
      expect(fake.get(terminal)!.state).toBe("finished");
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }, 30_000);

  it("stops the other waiters when one of them fails", async () => {
    // A terminal that reports working for as long as it lives, driven through hc.
    const busy = [
      'process.stdout.write("\\x1b]7501;state=idle:app=busy\\x1b\\\\");',
      'require("readline").createInterface({ input: process.stdin }).on("line", (line) => {',
      '  if (line.trim()) process.stdout.write("\\x1b]7501;state=working:app=busy\\x1b\\\\");',
      "});",
    ].join("\n");
    const plain = await fake.run([process.execPath, "-e", busy], ["--no-notify"], "t1");
    const terminal = plain.address as string;
    // Ready once the program reported its first status; a fixed delay loses under load.
    for (let i = 0; i < 100 && !fake.get(terminal)?.status; i++) await sleep(100);
    expect(await prompt(terminal, "go")).toMatchObject({ started: true });

    // The unknown terminal rejects at once; the `hc wait` on the busy one must not run
    // on to its 600 s timeout. The fake hc drops a wait whose hc client went away, so
    // an orphan would still be pending there a second later.
    const started = Date.now();
    await expect(wait([terminal, "t99"], 600)).rejects.toThrow(/no terminal t99/);
    expect(Date.now() - started).toBeLessThan(2000);
    await sleep(1000);
    expect(fake.get(terminal)!.waiters.size).toBe(0);
    await kill(terminal, false);
  });

  it("rejects a spawn with both or neither of agent and template", async () => {
    await expect(spawnChild({ agent: "fake", template: "reviewer" })).rejects.toThrow(
      /exactly one/,
    );
    await expect(spawnChild({})).rejects.toThrow(/exactly one/);
    await expect(spawnChild({ agent: "nope" })).rejects.toThrow(/unknown agent/);
  });

  it("names a folder that is not there, before hc blames the program", async () => {
    const missing = path.join(sb.work, "not-made-yet");
    await expect(spawnChild({ agent: "fake", cwd: missing })).rejects.toThrow(
      `no such folder: ${missing}`,
    );
    await expect(spawnChild({ template: "reviewer", cwd: missing })).rejects.toThrow(
      /no such folder/,
    );
    // A file is not a folder either.
    const file = path.join(sb.work, "a-file");
    writeFileSync(file, "");
    await expect(spawnChild({ agent: "fake", cwd: file })).rejects.toThrow(/no such folder/);
  });

  it("spawns an agent on a model and an effort, and says when one was not set", async () => {
    const child = await spawnChild({ agent: "fake", model: "large", effort: "high" });
    expect(child).toMatchObject({ agent: "fake", model: "large", effort: "high" });
    expect(child.warnings).toBeUndefined();
    const argv = fake.get(child.terminal)!.argv;
    expect(argv.slice(0, 3)).toEqual(["herdr-swarm", "run", "fake"]);
    expect(argv).toEqual(expect.arrayContaining(["--model=large", "--effort=high"]));
    await kill(child.terminal, false);

    // A value the agent does not offer: it runs on its default and the result says so.
    const plain = await spawnChild({ agent: "fake", model: "huge" });
    expect(plain).toMatchObject({ model: "medium", effort: "medium" });
    expect(plain.warnings).toEqual([
      `model huge was not set (fake runs on medium); set_config on ${plain.terminal} lists what it offers`,
    ]);
    await kill(plain.terminal, false);

    // A template's command picks its own model: nothing is started.
    const runs = fake.state.commands.filter((c) => c[0] === "run").length;
    await expect(spawnChild({ template: "reviewer", model: "large" })).rejects.toThrow(
      /template "reviewer" picks its own model/,
    );
    await expect(spawnChild({ template: "reviewer", effort: "high" })).rejects.toThrow(
      /picks its own model/,
    );
    expect(fake.state.commands.filter((c) => c[0] === "run").length).toBe(runs);
  }, 20_000);

  it("reads and sets a running bridge's config, by alias, id or category", async () => {
    const { terminal } = await spawnChild({ agent: "fake", permissions: "parent" });
    const current = (r: { config: { id: string; current: string | boolean }[] }) =>
      Object.fromEntries(r.config.map((o) => [o.id, o.current]));
    const read0 = await getConfig(terminal);
    expect(read0.terminal).toBe(terminal);
    expect(current(read0)).toEqual({
      model: "medium",
      reasoning: "medium",
      mode: "normal",
      fast: false,
    });

    // `effort` is the option of category thought_level, whatever the agent calls it.
    expect(current(await setConfig(terminal, "effort", "low")).reasoning).toBe("low");
    expect(current(await setConfig(terminal, "model", "large")).model).toBe("large");
    expect(current(await setConfig(terminal, "reasoning", "high")).reasoning).toBe("high");
    expect(current(await setConfig(terminal, "thought_level", "medium")).reasoning).toBe("medium");
    // A boolean option takes text from a command line.
    expect(current(await setConfig(terminal, "fast", "on")).fast).toBe(true);
    expect(current(await setConfig(terminal, "fast", false)).fast).toBe(false);
    await expect(setConfig(terminal, "fast", "maybe")).rejects.toThrow(/true or false/);
    expect(current(await getConfig(terminal))).toEqual({
      model: "large",
      reasoning: "medium",
      mode: "normal",
      fast: false,
    });

    await expect(setConfig(terminal, "nope", "x")).rejects.toThrow(
      `${terminal} has no option nope (it has: model, reasoning, mode, fast)`,
    );
    await expect(setConfig(terminal, "model", "huge")).rejects.toThrow(
      /unknown value for model: huge \(offered: small, medium, large\)/,
    );

    expect(formatConfig((await getConfig(terminal)).config).split("\n")).toEqual([
      "OPTION     CATEGORY       CURRENT  VALUES",
      "model      model          large    small, medium, large",
      "reasoning  thought_level  medium   low, medium, high",
      "mode       mode           normal   normal, yolo",
      "fast       model_config   false    true, false",
    ]);
    expect(formatConfig([])).toBe("the agent offers no config options");
    await kill(terminal, false);

    // A plain terminal has no config options, and neither has a finished bridge.
    const tui = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    await expect(getConfig(tui)).rejects.toThrow(/is not a bridge/);
    await expect(setConfig(tui, "model", "large")).rejects.toThrow(
      /command line of a plain terminal agent picks its model/,
    );
    await fake.cli(["kill", tui]);
    await expect(getConfig(terminal)).rejects.toThrow(/has finished/);
  }, 20_000);

  it("reports a child that exits before its first status rather than calling it started", async () => {
    // A socket kill broadcasts `exit` at once; a SIGTERM runs the bridge's graceful
    // close, which must not report the session idle on its way out either. (The fake
    // hc's own `kill` would SIGKILL after 1 s, before that close is through.)
    const endings: [string, (address: string) => Promise<unknown>][] = [
      ["kill requested", (address) => kill(address, false)],
      ["SIGTERM", async (address) => process.kill(fake.get(address)!.pid!, "SIGTERM")],
    ];
    for (const [reason, end] of endings) {
      const pending = spawnChild({ agent: "slow", cwd: sb.work });
      pending.catch(() => undefined);
      let slow = null as ReturnType<FakeHc["get"]> | null;
      for (let i = 0; i < 100 && !slow; i++) {
        slow = [...fake.state.terminals.values()].find(
          (t) =>
            t.state === "live" &&
            t.labels["herdr.swarm.agent"] === "slow" &&
            Boolean(t.labels["herdr.swarm.port"]),
        );
        if (!slow) await sleep(100);
      }
      const address = slow!.address;
      // spawnChild connects as soon as the port label is up (it polls every 100 ms);
      // after a moment it is waiting for the first status, which is still 10 s away.
      await sleep(1000);
      expect(slow!.status).toBeNull();
      await end(address);
      await expect(pending).rejects.toThrow(
        new RegExp(
          `^${address}: the agent exited before it was ready \\(${reason}\\)\nherdr-swarm `,
        ),
      );
      // The failure names the terminal it left: an MCP server outside hc keeps it as its own.
      await expect(pending).rejects.toMatchObject({ terminal: address });
      for (let i = 0; i < 50 && fake.get(address)!.state !== "finished"; i++) await sleep(100);
      expect(fake.get(address)!.state).toBe("finished");
    }
  }, 30_000);

  it("refuses a template hc does not have instead of running it as a program", async () => {
    // A misspelt name must not reach `hc run`, which would start `reviewr <task>`.
    const before = fake.state.terminals.size;
    await expect(spawnChild({ template: "reviewr", task: "look" })).rejects.toThrow(
      'unknown template "reviewr" (known: reviewer)',
    );
    expect(fake.state.terminals.size).toBe(before);
  });

  it("lists every live terminal but fetches only the newest finished ones", async () => {
    // Fifty short-lived children of t1: more finished terminals than the cap.
    const spawned: string[] = [];
    for (let i = 0; i < 50; i++) {
      spawned.push((await fake.run(["true"], ["--no-notify"], "t1")).address as string);
    }
    const all = (): ReturnType<FakeHc["get"]>[] => spawned.map((a) => fake.get(a));
    for (let i = 0; i < 100 && all().some((t) => t?.state !== "finished"); i++) await sleep(100);
    expect(all().every((t) => t?.state === "finished")).toBe(true);

    const live = [...fake.state.terminals.values()].filter((t) => t.state === "live");
    const before = fake.state.commands.length;
    const members = await listSwarm({ all: true });
    const gets = fake.state.commands.slice(before).filter((c) => c[0] === "get");
    expect(gets).toHaveLength(live.length + FINISHED_MAX);
    for (const t of live) expect(members.map((m) => m.terminal)).toContain(t.address);
    const finished = members.filter((m) => m.state === "finished").map((m) => m.terminal);
    expect(finished).toHaveLength(FINISHED_MAX);
    // hc lists oldest first: the tail of the fifty is kept, the head dropped.
    expect(finished).toContain(spawned[49]);
    expect(finished).not.toContain(spawned[0]);
    expect((await listSwarm()).every((m) => m.state === "live")).toBe(true);
  }, 20_000);
});

describe("spawn --template", () => {
  const dir = (): string => path.join(fake.home, ".config", "herdr-core", "templates");

  beforeAll(() => {
    writeFileSync(
      path.join(dir(), "lead.md"),
      "---\nname: lead\ndescription: Leads\ncommand: herdr-swarm run fake --permissions parent --model large\n---\nYou lead.\n",
    );
    writeFileSync(
      path.join(dir(), "tui.md"),
      "---\nname: tui\ndescription: A plain program\ncommand: sh -c 'sleep 30'\n---\nYou type.\n",
    );
    writeFileSync(path.join(dir(), "broken.md"), "---\nname: broken\n---\nNo command.\n");
  });

  async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, "spawn", ...args], {
        env: process.env,
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("runs the template's body on the agent given, its flags under spawn's", async () => {
    const res = await cli([
      "fake",
      "--template",
      "lead",
      "--permissions",
      "bypass",
      "--cwd",
      sb.work,
      "--task",
      "ship it",
    ]);
    expect(res).toMatchObject({ code: 0, stderr: "" });
    const terminal = (JSON.parse(res.stdout) as { address: string }).address;
    await waitForPort(terminal);
    const t = fake.get(terminal)!;
    expect(t.labels["herdr.swarm.agent"]).toBe("fake");
    // spawn's --permissions wins; the template's --model stays (same agent).
    expect(t.argv.slice(0, 3)).toEqual(["herdr-swarm", "run", "fake"]);
    expect(t.argv).toContain("--permissions=bypass");
    expect(t.argv).not.toContain("--permissions=parent");
    expect(t.argv).toContain("--model=large");
    const [done] = await wait([terminal], 10);
    expect(done).toMatchObject({ settled: true, reason: "turn_end" });
    expect((await read(terminal)).text).toContain(
      '> <hc from="t1" reach="hc send t1 when done or stuck">You lead.\n\nship it</hc>',
    );
    await kill(terminal);
  });

  it("drops the template agent's model for another agent", async () => {
    const res = await cli(["slow", "--template", "lead", "--cwd", sb.work]);
    expect(res.code).toBe(0);
    const terminal = (JSON.parse(res.stdout) as { address: string }).address;
    const t = fake.get(terminal)!;
    expect(t.argv.slice(0, 3)).toEqual(["herdr-swarm", "run", "slow"]);
    expect(t.argv).toContain("--permissions=parent");
    expect(t.argv.some((a) => a.startsWith("--model"))).toBe(false);
    await kill(terminal);
  });

  it("starts nothing for a template it cannot run", async () => {
    const before = fake.state.terminals.size;
    const cases: [string[], RegExp][] = [
      [["fake", "--template", "nope"], /unknown template "nope" \(known: .*lead.*\)/],
      [["fake", "--template", "broken"], /template "broken" cannot be used: .*missing command/],
      [["fake", "--template", "tui"], /runs `sh -c 'sleep 30'`, not a herdr-swarm bridge/],
      [
        ["fake", "--template", "lead", "--on", "vps"],
        /--template reads the template on this machine/,
      ],
      [["fake", "--template", "lead", "--gsd"], /^error: --gsd needs --shepherd\n$/],
      [["fake", "--template", ""], /--template needs a name/],
    ];
    for (const [args, message] of cases) {
      const res = await cli(args);
      expect(res.code, args.join(" ")).toBe(1);
      expect(res.stderr).toMatch(message);
      expect(res.stdout).toBe("");
    }
    expect(fake.state.terminals.size).toBe(before);
  });
});

describe("formatTranscript", () => {
  const state: State = {
    status: { state: "done" },
    sessionId: "s",
    turn: 2,
    running: false,
    queued: 0,
    transcript: [
      { turn: 1, role: "user", text: "first" },
      { turn: 1, role: "thought", text: "hmm" },
      { turn: 1, role: "agent", text: "one" },
      { turn: 2, role: "user", text: "second" },
      { turn: 2, role: "agent", text: "two" },
      { turn: 2, role: "tool", text: "Run ls", toolCallId: "tc" },
      { turn: 2, role: "agent", text: " more" },
    ],
    toolCalls: {
      tc: { toolCallId: "tc", title: "Run ls", kind: "execute", status: "failed", turn: 2 },
    },
    plan: null,
    modes: { available: [], current: null },
    config: [],
    commands: [],
    pendingPermissions: [],
    lastStopReason: "end_turn",
    error: null,
    shepherd: null,
  };

  it("prints the last turn like the PTY, without thoughts", () => {
    expect(formatTranscript(state)).toBe(
      "> second\ntwo\n[execute] Run ls (failed)\n more\n\n-- end_turn --",
    );
  });

  it("prints several turns separated by blank lines and caps the tail", () => {
    expect(formatTranscript(state, 2)).toBe(
      "> first\none\n\n> second\ntwo\n[execute] Run ls (failed)\n more\n\n-- end_turn --",
    );
    expect(formatTranscript(state, 2, 10)).toBe("[truncated]\nnd_turn --");
    expect(formatTranscript({ ...state, running: true }, 1)).not.toContain("-- end_turn --");
  });
});

describe("wait with queued turns", () => {
  it("settles after the last queued turn, not when the first one ends", async () => {
    // Two prompts queue two turns; the wait connects during the first. Between
    // the turns the bridge sends queue 0, then its working report, then
    // turn.start: the report alone must not read as "nothing running".
    const terminal = await bridgeWithEnv({ FAKE_DELAY_MS: "700" });
    expect(await prompt(terminal, "one")).toEqual({ turn: 1 });
    expect(await prompt(terminal, "two")).toEqual({ turn: 2 });
    const [done] = await wait([terminal], 10);
    expect(done).toMatchObject({ settled: true, reason: "turn_end", turn: 2, status: "done" });
    await kill(terminal, false);
  });
});

describe("wait with a caller's signal", () => {
  it("leaves no abort listener behind once it returns", async () => {
    const controller = new AbortController();
    for (let i = 0; i < 15; i++) {
      const [idle] = await wait(["t1"], 1, { signal: controller.signal });
      // Settled at once: t1 is idle, or its last turn (an exit note) has ended.
      expect(idle).toMatchObject({ terminal: "t1", settled: true });
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("command", () => {
  /** What the program got: each `submitted` line on its screen. */
  async function submitted(terminal: string): Promise<string[]> {
    const text = fake.get(terminal)!.output;
    return [...text.matchAll(/^submitted (.*)$/gm)].map((m) => JSON.parse(m[1]!) as string);
  }

  it("types a slash command untagged into an empty box and sees the turn start", async () => {
    const t = (await fake.run(inputBoxArgv(), ["--no-notify"], "t1")).address as string;
    await sleep(200);
    const res = await sendCommand(t, "/gsd-progress --next");
    expect(res).toMatchObject({
      terminal: t,
      command: "/gsd-progress --next",
      sent: true,
      started: true,
    });
    expect(res.suggestion).toBeUndefined();
    // As typed, not wrapped in <hc from=...>: the agent runs it as a command.
    expect(await submitted(t)).toEqual(["/gsd-progress --next"]);
    expect(fake.get(t)!.keys).toEqual([]);
    await fake.cli(["kill", t]);
  });

  it("finds the box of a session started with --name (the claude-tui template's)", async () => {
    const t = (
      await fake.run(
        inputBoxArgv("/gsd-progress --next", true, "swarm-worker"),
        ["--no-notify"],
        "t1",
      )
    ).address as string;
    await sleep(200);
    const res = await sendCommand(t, "/gsd-progress --next");
    expect(res).toMatchObject({ started: true, suggestion: "/gsd-progress --next" });
    expect(await submitted(t)).toEqual(["/gsd-progress --next"]);
    await fake.cli(["kill", t]);
  });

  it("types over Claude Code's suggestion after probing it, and /clear starts no turn", async () => {
    const t = (await fake.run(inputBoxArgv("/gsd-progress --next", true), ["--no-notify"], "t1"))
      .address as string;
    await sleep(200);
    const cleared = await sendCommand(t, "/clear");
    expect(cleared).toMatchObject({
      sent: true,
      started: false,
      suggestion: "/gsd-progress --next",
    });
    expect(fake.get(t)!.keys).toEqual(["x", "backspace"]);
    const res = await sendCommand(t, "/gsd-progress --next");
    expect(res).toMatchObject({ started: true });
    expect(await submitted(t)).toEqual(["/clear", "/gsd-progress --next"]);
    await fake.cli(["kill", t]);
  }, 20_000);

  it("refuses over a draft, leaving it as it was, and sends nothing", async () => {
    const t = (await fake.run(inputBoxArgv("half a thought"), ["--no-notify"], "t1"))
      .address as string;
    await sleep(200);
    await expect(sendCommand(t, "/clear")).rejects.toThrow(
      /holds an unsent draft, nothing sent: half a thought/,
    );
    expect(fake.get(t)!.keys).toEqual(["x", "backspace"]);
    expect(splitScreen(fake.get(t)!.output).input).toBe("half a thought");
    expect(await submitted(t)).toEqual([]);
    await fake.cli(["kill", t]);
  });

  it("refuses what is no slash command, a busy terminal, and what keys refuses", async () => {
    const t = (await fake.run(inputBoxArgv(), ["--no-notify"], "t1")).address as string;
    await sleep(200);
    await expect(sendCommand(t, "run the tests")).rejects.toThrow(/starts with \//);
    await expect(sendCommand(t, "/clear\n/exit")).rejects.toThrow(/one line/);
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    await expect(sendCommand(dialog, "/clear")).rejects.toThrow(/not reporting a status/);
    const stranger = (await fake.run(inputBoxArgv(), ["--no-notify"])).address as string;
    await expect(sendCommand(stranger, "/clear")).rejects.toThrow(/is not in your swarm: command/);
    await fake.cli(["label", t, "shepherd=auto"]);
    await expect(sendCommand(t, "/clear")).rejects.toThrow(/driven by the GSD supervisor/);
    expect(await submitted(t)).toEqual([]);
    for (const x of [t, dialog, stranger]) await fake.cli(["kill", x]);
  });
});

describe("keys", () => {
  it("presses keys in a plain terminal of its own swarm and returns the screen", async () => {
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    const pressed = await pressKeys(dialog, ["down", "enter"]);
    expect(pressed).toMatchObject({ terminal: dialog, keys: ["down", "enter"], turn: 0 });
    expect(pressed.status).toBeNull();
    // What the program got, on the screen read after the keys.
    expect(pressed.screen).toContain("Do you trust the files in this folder?");
    expect(pressed.screen).toContain(String.raw`answered "\u001b[B\r"`);
    expect(pressed.screenError).toBeUndefined();
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    expect(fake.state.commands.filter((c) => c[0] === "keys").at(-1)).toEqual([
      "keys",
      dialog,
      "--json",
      "--",
      "down",
      "enter",
    ]);

    // A descendant further down is in the swarm too.
    const deep = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], dialog))
      .address as string;
    expect((await pressKeys(deep, ["enter"])).screen).toContain(String.raw`answered "\r"`);

    // hc refuses a key it does not know, and presses none of the call's keys.
    await expect(pressKeys(dialog, ["down", "bogus"])).rejects.toThrow(/unknown key .*bogus/);
    expect(fake.get(dialog)!.keys).toEqual(["down", "enter"]);
    await expect(pressKeys(dialog, [])).rejects.toThrow(/at least one key/);
    await expect(pressKeys(dialog, ["enter", " "])).rejects.toThrow(/key name is empty/);
    await fake.cli(["kill", dialog]);
  });

  it("tells the caller's swarm from every other terminal", async () => {
    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const child = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    const grandchild = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], child))
      .address as string;
    await expect(requireInSwarm(child, "prompt")).resolves.toBeUndefined();
    await expect(requireInSwarm(grandchild, "prompt")).resolves.toBeUndefined();
    await expect(requireInSwarm(stranger, "prompt")).rejects.toThrow(
      /is not in your swarm: prompt reaches only/,
    );
    await expect(requireInSwarm("t1", "kill")).rejects.toThrow(/your own terminal/);
    await expect(requireInSwarm("t99", "kill")).rejects.toThrow(/no terminal t99/);
    // What the caller started itself is its own, whatever hc says of its parent.
    await expect(
      requireInSwarm(stranger, "prompt", { own: new Set([stranger]) }),
    ).resolves.toBeUndefined();
    // Outside an hc terminal that is all there is.
    await expect(requireInSwarm(child, "read", { caller: null })).rejects.toThrow(
      /HC_TERMINAL_ID is not set\) read reaches only the terminals you spawned/,
    );
    await expect(
      requireInSwarm(child, "read", { caller: null, own: new Set([child]) }),
    ).resolves.toBeUndefined();

    // A terminal the GSD supervisor drives: nothing types into it, own or not; reading,
    // waiting and killing stay allowed.
    await fake.cli(["label", child, "shepherd=auto"]);
    for (const tool of ["prompt", "cancel", "answer_permission", "keys"]) {
      await expect(requireInSwarm(child, tool), tool).rejects.toThrow(
        new RegExp(`${child} is driven by the GSD supervisor.*shepherd optout ${child}`),
      );
      await expect(
        requireInSwarm(child, tool, { caller: null, own: new Set([child]) }),
        tool,
      ).rejects.toThrow(/driven by the GSD supervisor/);
    }
    for (const tool of ["read", "wait", "kill"]) {
      await expect(requireInSwarm(child, tool), tool).resolves.toBeUndefined();
    }
    await fake.cli(["label", child, "shepherd="]);
    await expect(requireInSwarm(child, "prompt")).resolves.toBeUndefined();
    for (const t of [grandchild, child, stranger]) await fake.cli(["kill", t]);
  });

  it("refuses keys outside the caller's swarm, in a bridge and in its own terminal", async () => {
    const before = fake.state.commands.filter((c) => c[0] === "keys").length;
    // A terminal somebody else started: no parent chain to t1.
    const stranger = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"]))
      .address as string;
    const below = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], stranger))
      .address as string;
    for (const terminal of [stranger, below]) {
      await expect(pressKeys(terminal, ["enter"])).rejects.toThrow(/is not in your swarm/);
    }
    await expect(pressKeys("t1", ["enter"])).rejects.toThrow(/your own terminal/);
    await expect(pressKeys("t99", ["enter"])).rejects.toThrow(/no terminal t99/);
    // Without a terminal of its own the caller has no swarm.
    await expect(pressKeys(stranger, ["enter"], null)).rejects.toThrow(/HC_TERMINAL_ID/);

    // The shepherd label counts only for a live shepherd: t1 is none.
    await fake.cli(["label", stranger, "herdr.swarm.shepherd=t1"]);
    await expect(pressKeys(stranger, ["enter"])).rejects.toThrow(/is not in your swarm/);
    await fake.cli(["label", "t1", "herdr.swarm.role=shepherd"]);
    try {
      // An adopted member of the shepherd t1; what runs under it is not adopted.
      expect((await pressKeys(stranger, ["enter"])).screen).toContain("answered");
      await expect(pressKeys(below, ["enter"])).rejects.toThrow(/is not in your swarm/);
    } finally {
      await fake.cli(["label", "t1", "herdr.swarm.role="]);
    }

    // A terminal the GSD supervisor drives gets no keys and no menu answer, in the swarm
    // or not, not even a dry run.
    const driven = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    await fake.cli(["label", driven, "shepherd=auto"]);
    await expect(pressKeys(driven, ["enter"])).rejects.toThrow(
      /driven by the GSD supervisor.*shepherd optout/,
    );
    for (const dryRun of [false, true]) {
      await expect(answerMenu(driven, { dryRun })).rejects.toThrow(
        /driven by the GSD supervisor.*shepherd optout/,
      );
    }
    expect(fake.get(driven)!.keys ?? []).toEqual([]);
    await fake.cli(["kill", driven]);

    // A bridge has no dialogs: its permissions go over its socket.
    const bridge = await bridgeWithEnv({});
    await expect(pressKeys(bridge, ["enter"])).rejects.toThrow(
      /is a bridge.*answer_permission.*prompt/,
    );
    await kill(bridge, false);
    await expect(pressKeys(bridge, ["enter"])).rejects.toThrow(/has finished/);

    expect(fake.get(below)!.keys).toEqual([]);
    expect(fake.get(stranger)!.keys).toEqual(["enter"]);
    expect(fake.state.commands.filter((c) => c[0] === "keys")).toHaveLength(before + 1);
    await fake.cli(["kill", stranger]);
  });
});

describe("answer_menu", () => {
  const FRUIT: MenuQuestion = {
    header: "Pick",
    question: "Which fruit?",
    options: ["Apple", "Banana (Recommended)", "Cherry"],
  };
  const AREAS: MenuQuestion = {
    header: "Areas",
    question: "Which areas do you want to discuss for the prod cutover phase?",
    multi: true,
    options: ["Token trust rules", "Rollback plan", "Layout"],
  };

  async function menu(questions: MenuQuestion[], parent = "t1"): Promise<string> {
    const t = (await fake.run(menuArgv(questions), ["--no-notify"], parent)).address as string;
    for (let i = 0; i < 50 && fake.get(t)?.status?.state !== "blocked"; i++) await sleep(50);
    return t;
  }

  const picked = (screen: string | undefined) =>
    JSON.parse(/picked (\{.*\})/.exec(screen ?? "")?.[1] ?? "null") as {
      chosen: (string | null)[];
      ticked: number[][];
      esc: number;
    } | null;

  it("answers a two-question dialog on the golden path, one checked key at a time", async () => {
    const t = await menu([FRUIT, AREAS]);
    const before = fake.state.commands.filter((c) => c[0] === "keys").length;
    const res = await answerMenu(t);
    expect(res).toMatchObject({ terminal: t, answered: true });
    expect(res.stopped).toBeUndefined();
    // The area menu names prod and tokens, but it chooses what to discuss (D13b).
    expect(res.picks).toEqual([
      { question: FRUIT.question, chosen: ["Banana (Recommended)"] },
      { question: AREAS.question, chosen: AREAS.options },
    ]);
    expect(res.trace).toEqual([
      "down",
      "enter:2",
      "space:1",
      "down",
      "space:2",
      "down",
      "space:3",
      "right",
      "enter:submit",
    ]);
    expect(picked(res.screen)).toEqual({
      chosen: ["Banana (Recommended)", null],
      ticked: [[], [0, 1, 2]],
      esc: 0,
    });
    expect(fake.get(t)!.status?.state).toBe("working");
    // One key per hc call, and only the screen is read, without history.
    const keys = fake.state.commands.filter((c) => c[0] === "keys").slice(before);
    expect(keys.map((c) => c.slice(4))).toEqual(
      ["down", "enter", "space", "down", "space", "down", "space", "right", "enter"].map((k) => [
        k,
      ]),
    );
    expect(fake.get(t)!.keys).not.toContain("esc");
    expect(fake.state.commands).toContainEqual(["read", t, "--json", "--lines", "0"]);
    await fake.cli(["kill", t]);
  }, 30_000);

  it("plans without pressing anything, and refuses what the owner decides", async () => {
    const t = await menu([FRUIT]);
    const dry = await answerMenu(t, { dryRun: true });
    expect(dry).toMatchObject({
      terminal: t,
      answered: false,
      dryRun: true,
      plan: "choose 2. Banana (Recommended)",
      picks: [],
      trace: [],
    });
    expect(dry.stopped).toBeUndefined();
    expect(dry.screen).toContain("Which fruit?");

    const none = await menu([{ ...FRUIT, options: ["Apple", "Cherry"] }]);
    const two = await menu([
      { ...FRUIT, options: ["Apple (Recommended)", "Cherry (Recommended)"] },
    ]);
    const prod = await menu([
      {
        header: "Deploy",
        question: "Deploy to production now?",
        options: ["Yes (Recommended)", "No"],
      },
    ]);
    const force = await menu([
      {
        header: "Next",
        question: "What next?",
        options: ["Force push (Recommended)", "Open a PR"],
      },
    ]);
    const cases: [string, RegExp][] = [
      [none, /no single recommended option; the owner decides/],
      [two, /more than one option is marked recommended/],
      [prod, /question touches a never-auto area \(Deploy\)/],
      [force, /recommended option touches a never-auto area \(Force\)/],
    ];
    for (const [terminal, reason] of cases) {
      const planned = await answerMenu(terminal, { dryRun: true });
      expect(planned.stopped, terminal).toBe(true);
      expect(planned.reason).toMatch(reason);
      const res = await answerMenu(terminal);
      expect(res).toMatchObject({ answered: false, stopped: true, trace: [] });
      expect(res.reason).toMatch(reason);
      expect(fake.get(terminal)!.keys).toEqual([]);
    }
    expect(fake.get(t)!.keys).toEqual([]);

    // A trust dialog is not a question menu: nothing to answer.
    const dialog = (await fake.run([process.execPath, "-e", DIALOG], ["--no-notify"], "t1"))
      .address as string;
    await sleep(200);
    expect(await answerMenu(dialog)).toMatchObject({
      answered: false,
      stopped: true,
      reason: "no recognizable dialog on screen",
      trace: [],
    });
    expect(fake.get(dialog)!.keys).toEqual([]);
    for (const x of [t, none, two, prod, force, dialog]) await fake.cli(["kill", x]);
  }, 30_000);

  it("has the scope of keys", async () => {
    const before = fake.state.commands.filter((c) => c[0] === "keys").length;
    const stranger = (await fake.run(menuArgv([FRUIT]), ["--no-notify"])).address as string;
    await expect(answerMenu(stranger)).rejects.toThrow(
      /is not in your swarm: answer_menu reaches only/,
    );
    await expect(answerMenu(stranger, { dryRun: true })).rejects.toThrow(/is not in your swarm/);
    await expect(answerMenu("t1")).rejects.toThrow(/your own terminal/);
    await expect(answerMenu(stranger, {}, null)).rejects.toThrow(
      /answer_menu works only from inside a herdr-core terminal/,
    );
    const bridge = await bridgeWithEnv({});
    await expect(answerMenu(bridge)).rejects.toThrow(/is a bridge/);
    await kill(bridge, false);
    await expect(answerMenu(bridge)).rejects.toThrow(/has finished/);
    expect(fake.state.commands.filter((c) => c[0] === "keys")).toHaveLength(before);
    await fake.cli(["kill", stranger]);
  }, 30_000);
});
