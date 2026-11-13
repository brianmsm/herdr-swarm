import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildA2aStartArgs,
  formatRemotes,
  formatResult,
  normalizeServeArgs,
  parseSendArgs,
  parseServeArgs,
} from "../src/a2a.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, makeSandbox, sleep, type Sandbox } from "./helpers.ts";

const execFileAsync = promisify(execFile);

describe("a2a serve flags", () => {
  it("parses the design's flags with their defaults", () => {
    expect(parseServeArgs([])).toEqual({
      host: "127.0.0.1",
      port: 7510,
      idleTimeoutSeconds: 1800,
      taskTimeoutSeconds: 3600,
    });
    expect(
      parseServeArgs([
        "--host",
        "0.0.0.0",
        "--port",
        "0",
        "--public-url",
        "https://swarm.example/a2a",
        "--name",
        "lab swarm",
        "--agent",
        "fake",
        "--idle-timeout",
        "0.5",
        "--task-timeout",
        "12",
        "--token-file",
        "tok",
      ]),
    ).toEqual({
      host: "0.0.0.0",
      port: 0,
      publicUrl: "https://swarm.example/a2a",
      name: "lab swarm",
      agent: "fake",
      idleTimeoutSeconds: 0.5,
      taskTimeoutSeconds: 12,
      tokenFile: path.resolve("tok"),
    });
    expect(parseServeArgs(["--legacy"]).legacy).toBe(true);
    expect(parseServeArgs([]).legacy).toBeUndefined();
    expect(() => parseServeArgs(["--port", "x"])).toThrow(/--port must be a port number/);
    expect(() => parseServeArgs(["--port", "70000"])).toThrow(/--port/);
    expect(() => parseServeArgs(["--idle-timeout", "-1"])).toThrow(/--idle-timeout/);
    expect(() => parseServeArgs(["--task-timeout", "soon"])).toThrow(/--task-timeout/);
    expect(() => parseServeArgs(["--bogus"])).toThrow(/bogus/);
  });
});

describe("a2a start", () => {
  it("makes --token-file absolute against the caller's cwd before hc runs the daemon", () => {
    const absolute = path.resolve("a2a.token");
    expect(normalizeServeArgs(["--token-file", "a2a.token", "--port", "0"])).toEqual([
      "--token-file",
      absolute,
      "--port",
      "0",
    ]);
    expect(normalizeServeArgs(["--token-file=a2a.token"])).toEqual([`--token-file=${absolute}`]);
    expect(normalizeServeArgs(["--agent", "fake", "--token-file", "/t/x.token"])).toEqual([
      "--agent",
      "fake",
      "--token-file",
      "/t/x.token",
    ]);
    const args = buildA2aStartArgs(normalizeServeArgs(["--token-file", "rel.token"]));
    expect(args.slice(-2)).toEqual(["--token-file", path.resolve("rel.token")]);
  });

  it("builds the hc run command line for the daemon terminal", () => {
    expect(
      buildA2aStartArgs(["--port", "7511", "--agent", "fake"], ["/usr/bin/node", "/opt/hs.js"]),
    ).toEqual([
      "run",
      "--bg",
      "--json",
      "--keep",
      "--no-notify",
      "--outlive-parent",
      "--name",
      "a2a",
      "--label",
      "herdr.swarm=a2a",
      "--",
      "/usr/bin/node",
      "/opt/hs.js",
      "a2a",
      "serve",
      "--port",
      "7511",
      "--agent",
      "fake",
    ]);
    // By default the daemon runs this very program under the running node.
    const args = buildA2aStartArgs([]);
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      process.execPath,
      path.resolve(process.argv[1] ?? ""),
      "a2a",
      "serve",
    ]);
  });
});

describe("a2a serve, as a process", () => {
  it("ends on its first SIGTERM while its stdin stays open", async () => {
    const sb = makeSandbox();
    const fake = await startFakeHc(sb.dir, { env: sb.env });
    const child = spawn(process.execPath, [CLI, "a2a", "serve", "--port", "0", "--agent", "fake"], {
      env: {
        ...sb.env,
        PATH: `${fake.binDir}${path.delimiter}${sb.env.PATH ?? ""}`,
        HOME: fake.home,
        HC_TERMINAL_SOCKET: fake.socketPath,
        HC_SCOPE: "fake",
      },
      cwd: sb.work,
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      for (let i = 0; i < 100 && !out.includes(" · a2a · "); i++) await sleep(100);
      expect(out).toContain(" · a2a · ");
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const code = await Promise.race([exited, sleep(5000).then(() => "still running")]);
      expect(code).toBe(0);
    } finally {
      child.kill("SIGKILL");
      await fake.close();
      sb.cleanup();
    }
  }, 30_000);
});

describe("a2a send", () => {
  it("parses the target, the text and the flags", () => {
    expect(parseSendArgs(["dev", "fix", "the", "bug"])).toEqual({
      target: "dev",
      text: "fix the bug",
      wait: true,
      json: false,
      timeoutSeconds: 600,
      opts: {},
    });
    expect(
      parseSendArgs([
        "https://x/reviewer",
        "look",
        "--context",
        "c1",
        "--task",
        "t1",
        "--no-wait",
        "--timeout",
        "5",
        "--token",
        "tok",
        "--json",
      ]),
    ).toEqual({
      target: "https://x/reviewer",
      text: "look",
      wait: false,
      json: true,
      timeoutSeconds: 5,
      opts: { token: "tok", contextId: "c1", taskId: "t1" },
    });
    expect(parseSendArgs(["dev", "--", "-n is text"]).text).toBe("-n is text");
    expect(() => parseSendArgs(["dev"])).toThrow(/send takes a target and the text/);
    expect(() => parseSendArgs([])).toThrow(/send takes a target and the text/);
    expect(() => parseSendArgs(["dev", "x", "--timeout", "0"])).toThrow(/--timeout/);
  });

  it("formats a result like a turn, and remotes as a table", () => {
    expect(
      formatResult({
        remote: "dev",
        taskId: "t1",
        contextId: "c1",
        state: "COMPLETED",
        settled: true,
        reply: "done\nreally",
      }),
    ).toBe("done\nreally\n-- COMPLETED: task t1, context c1 --");
    expect(
      formatResult({
        remote: "dev",
        taskId: "t2",
        contextId: "c1",
        state: "FAILED",
        settled: true,
        reply: null,
        message: "no",
      }),
    ).toBe("[failed] no\n-- FAILED: task t2, context c1 --");
    expect(
      formatResult({
        remote: "dev",
        taskId: "t3",
        contextId: null,
        state: "WORKING",
        settled: false,
        reply: null,
      }),
    ).toBe("-- WORKING (still running): task t3, context - --");
    expect(
      formatRemotes([
        {
          name: "dev",
          url: "http://a:1",
          header: "Authorization",
          token: true,
          card: { name: "dev swarm", description: "mine", version: "1", skills: [] },
        },
        { name: "lab", url: "http://b:2", header: "X-API-Key", token: false, error: "refused" },
      ]),
    ).toBe(
      [
        "REMOTE  URL         AUTH    CARD",
        "dev     http://a:1  bearer  dev swarm: mine",
        "lab     http://b:2  none    error: refused",
      ].join("\n"),
    );
  });
});

describe("a2a start, status and stop under hc", () => {
  let sb: Sandbox;
  let fake: FakeHc;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    sb = makeSandbox();
    fake = await startFakeHc(sb.dir, { env: sb.env });
    // The caller's terminal, so the daemon has a parent to outlive.
    const parent = await fake.run(["sleep", "600"]);
    env = {
      ...sb.env,
      PATH: `${fake.binDir}${path.delimiter}${sb.env.PATH ?? ""}`,
      HOME: fake.home,
      HC_TERMINAL_ID: parent.address as string,
      HC_TERMINAL_SOCKET: fake.socketPath,
      HC_SCOPE: "fake",
    };
  });

  afterAll(async () => {
    await fake.close();
    sb.cleanup();
  });

  const a2a = (...args: string[]) =>
    execFileAsync(process.execPath, [CLI, "a2a", ...args], { env, cwd: sb.work });

  it("starts one daemon as a kept, labelled hc terminal, reports it, refuses a second, stops it", async () => {
    const tokenFile = path.join(sb.dir, "a2a.token");
    const started = await a2a(
      "start",
      "--port",
      "0",
      "--agent",
      "fake",
      "--token-file",
      tokenFile,
      "--json",
    );
    const info = JSON.parse(started.stdout) as { terminal: string; url: string; tokenFile: string };
    expect(info).toEqual({
      terminal: "t2",
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      tokenFile,
    });
    const daemon = fake.get("t2")!;
    expect(daemon.name).toBe("a2a");
    expect(daemon.labels).toMatchObject({
      "herdr.swarm": "a2a",
      "herdr.a2a.url": info.url,
      "herdr.a2a.token": tokenFile,
    });
    expect(daemon.labels["herdr.a2a.port"]).toBe(new URL(info.url).port);
    expect(daemon.outlive).toBe(true);
    expect(daemon.notify).toBe(false);
    expect(daemon.argv.slice(0, 1)).toEqual([process.execPath]);
    expect(daemon.argv.slice(2, 4)).toEqual(["a2a", "serve"]);
    const run = fake.state.commands.filter((c) => c[0] === "run")[1]!;
    expect(run.slice(0, 11)).toEqual([
      "run",
      "--bg",
      "--json",
      "--keep",
      "--no-notify",
      "--outlive-parent",
      "--name",
      "a2a",
      "--label",
      "herdr.swarm=a2a",
      "--",
    ]);
    for (let i = 0; i < 50 && !daemon.status; i++) await sleep(100);
    expect(daemon.status).toEqual({ state: "idle", app: "a2a", msg: "0 tasks" });
    expect(readFileSync(tokenFile, "utf8").trim()).toMatch(/^[0-9a-f]{48}$/);

    const status = await a2a("status", "--json");
    expect(JSON.parse(status.stdout)).toMatchObject({
      terminal: "t2",
      url: info.url,
      tokenFile,
      agent: "fake",
      tasks: [],
      children: [],
    });
    const text = await a2a("status");
    expect(text.stdout).toContain(`a2a daemon in t2: ${info.url}`);
    expect(text.stdout).toContain(`token: ${tokenFile}`);

    // status dials the URL the daemon published, not 127.0.0.1 plus the port: a
    // canned server on another port, named by the label, answers instead.
    const seen: string[] = [];
    const canned = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          name: "canned",
          version: "0",
          url: "http://elsewhere",
          tokenFile,
          terminal: null,
          agent: "fake",
          roles: [],
          uptimeSeconds: 1,
          tasks: [],
          children: [],
        }),
      );
    });
    await new Promise<void>((resolve) => canned.listen(0, "127.0.0.1", resolve));
    const cannedUrl = `http://127.0.0.1:${(canned.address() as { port: number }).port}`;
    try {
      await fake.cli(["label", "t2", `herdr.a2a.url=${cannedUrl}`]);
      const viaLabel = await a2a("status", "--json");
      expect(JSON.parse(viaLabel.stdout)).toMatchObject({ name: "canned", terminal: "t2" });
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(seen).toEqual([`GET /status Bearer ${token}`]);
    } finally {
      canned.close();
      await fake.cli(["label", "t2", `herdr.a2a.url=${info.url}`]);
    }

    await expect(a2a("start", "--agent", "fake")).rejects.toThrow(/already running in t2/);
    expect(fake.state.commands.filter((c) => c[0] === "run")).toHaveLength(2);

    const stopped = await a2a("stop");
    expect(stopped.stdout).toBe("stopped the a2a daemon in t2\n");
    for (let i = 0; i < 50 && daemon.state !== "finished"; i++) await sleep(100);
    expect(daemon.state).toBe("finished");
    await expect(a2a("stop")).rejects.toThrow(/no a2a daemon is running/);
    await expect(a2a("status")).rejects.toThrow(/no a2a daemon is running/);
  }, 20_000);
});
