// `herdr-swarm tunnel <machine>/<tX>`: a real bridge on a fake machine, the
// tunnel as a terminal of the local fake core (and once outside hc), and a
// stand-in ssh that pipes its stdio to the loopback port `-W` names.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { sshArgs } from "../src/tunnel.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, makeSandbox, sleep, TestClient, type Sandbox } from "./helpers.ts";

/** ssh, as the tunnel uses it: its arguments go to a log, its stdio to `127.0.0.1:<port>` of `-W`. */
const FAKE_SSH = `
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + "\\n");
const to = args[args.indexOf("-W") + 1] || "";
const port = Number(to.split(":")[1]);
if (!to.startsWith("127.0.0.1:") || !port) {
  process.stderr.write("fake ssh: no -W 127.0.0.1:<port>\\n");
  process.exit(255);
}
const socket = net.connect({ host: "127.0.0.1", port });
socket.on("error", (err) => {
  process.stderr.write("fake ssh: " + err.message + "\\n");
  process.exit(255);
});
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
`;

let sb: Sandbox;
let fake: FakeHc;
let sshLog: string;
const children: ChildProcess[] = [];

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

/** A bridge with the fake agent in a terminal of the machine `lab`, once it has its port. */
async function bridgeOnLab(): Promise<string> {
  const res = await fake.run(["herdr-swarm", "run", "fake", "--cwd", sb.work], ["--on", "lab"]);
  const address = String(res.address);
  expect(address).toMatch(/^lab\/t\d+$/);
  await until(() => Boolean(fake.get(address)?.labels["herdr.swarm.port"]), `${address}'s port`);
  return address;
}

/** The tunnel's local token file and port, read as a client does. */
function endpoint(terminal: string): { port: number; tokenPath: string } {
  const port = Number(fake.get(terminal)?.labels["herdr.swarm.tunnel.port"]);
  return { port, tokenPath: path.join(fake.home, ".herdr", "swarm", `${terminal}.token`) };
}

/** `herdr-swarm tunnel <address>` outside hc: no `HC_TERMINAL_ID`, the fake hc on PATH. */
function tunnelProcess(address: string): {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
} {
  const child = spawn(process.execPath, [CLI, "tunnel", address], {
    env: {
      ...sb.env,
      HOME: fake.home,
      PATH: `${fake.binDir}${path.delimiter}${sb.env.PATH ?? ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, out: () => out, err: () => err, exited };
}

beforeAll(async () => {
  sb = makeSandbox();
  const script = path.join(sb.dir, "fake-ssh.cjs");
  const ssh = path.join(sb.dir, "ssh");
  sshLog = path.join(sb.dir, "ssh.log");
  writeFileSync(script, FAKE_SSH);
  writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  sb.env.HERDR_SWARM_SSH = ssh;
  sb.env.FAKE_SSH_LOG = sshLog;
  fake = await startFakeHc(sb.dir, {
    env: sb.env,
    machines: { lab: {}, box: { via: true } },
  });
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await fake.close();
  sb.cleanup();
});

describe("the ssh command of a connection", () => {
  it("forwards stdio to the bridge's loopback port, the destination last", () => {
    expect(sshArgs("lab", 4123)).toEqual([
      "-o",
      "BatchMode=yes",
      "-W",
      "127.0.0.1:4123",
      "--",
      "lab",
    ]);
    expect(sshArgs("can@10.0.0.7", 9)).toEqual([
      "-o",
      "BatchMode=yes",
      "-W",
      "127.0.0.1:9",
      "--",
      "can@10.0.0.7",
    ]);
  });

  it("turns hc's host:port into -p", () => {
    expect(sshArgs("can@10.0.0.7:2222", 9).slice(4)).toEqual(["-p", "2222", "--", "can@10.0.0.7"]);
    expect(sshArgs("[::1]:2222", 9).slice(4)).toEqual(["-p", "2222", "--", "::1"]);
    // A bare IPv6 address has colons and no port.
    expect(sshArgs("fe80::1", 9).slice(4)).toEqual(["--", "fe80::1"]);
  });
});

describe("herdr-swarm tunnel", () => {
  it("reaches a bridge on a machine: hello through the tunnel", async () => {
    const bridge = await bridgeOnLab();
    const bare = bridge.slice("lab/".length);
    const run = await fake.run(["herdr-swarm", "tunnel", bridge]);
    const tunnel = String(run.address);
    await until(
      () => Boolean(fake.get(tunnel)?.labels["herdr.swarm.tunnel.port"]),
      "the tunnel's port label",
    );
    const labels = fake.get(tunnel)!.labels;
    expect(labels["herdr.swarm.tunnel"]).toBe(bridge);
    // Not a bridge: the board and the shepherd console must not take it for one.
    expect(labels["herdr.swarm.port"]).toBeUndefined();
    expect(labels["herdr.swarm"]).toBeUndefined();

    const { port, tokenPath } = endpoint(tunnel);
    expect(port).not.toBe(Number(fake.get(bridge)!.labels["herdr.swarm.port"]));
    const token = readFileSync(tokenPath, "utf8");
    expect(token).toBe(
      readFileSync(path.join(fake.machine("lab").home, ".herdr", "swarm", `${bare}.token`), "utf8"),
    );
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    // The token was read on the machine, from its home.
    expect(fake.state.commands).toContainEqual([
      "file",
      "read",
      "--on",
      "lab",
      "--json",
      `.herdr/swarm/${bare}.token`,
    ]);

    const c = new TestClient();
    await c.connect(port);
    const hello = (await c.call("hello", { token, client: "test" })) as {
      bridge: { agent: string; terminal: string | null; port: number };
    };
    expect(hello.bridge.agent).toBe("fake");
    expect(hello.bridge.terminal).toBe(bare);
    expect(hello.bridge.port).toBe(Number(fake.get(bridge)!.labels["herdr.swarm.port"]));
    // A second client at the same time: one ssh each.
    const d = new TestClient();
    await d.connect(port);
    await expect(d.call("hello", { token: "wrong", client: "test" })).rejects.toThrow();
    d.end();
    expect(await c.call("ping")).toBeDefined();
    const calls = readFileSync(sshLog, "utf8").trim().split("\n");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(calls[0]!)).toEqual(
      sshArgs("lab", Number(fake.get(bridge)!.labels["herdr.swarm.port"])),
    );

    // The bridge ends: the tunnel follows, its client is cut off and its token goes.
    await fake.cli(["kill", bridge]);
    await until(() => fake.get(tunnel)?.state === "finished", "the tunnel's exit");
    expect(fake.get(tunnel)!.exit_code).toBe(0);
    expect(existsSync(tokenPath)).toBe(false);
    await until(() => c.closed, "the client's socket closing");
  });

  it("outside hc prints its port and token file, and a signal ends it cleanly", async () => {
    const bridge = await bridgeOnLab();
    const t = tunnelProcess(bridge);
    await until(() => t.out().includes("\n") || t.child.exitCode !== null, "the tunnel's line");
    const info = JSON.parse(t.out()) as {
      tunnel: string;
      port: number;
      tokenFile: string;
      terminal: string | null;
    };
    expect(info).toMatchObject({ tunnel: bridge, terminal: null });
    expect(info.tokenFile).toBe(path.join(fake.home, ".herdr", "swarm", `${t.child.pid}.token`));
    const token = readFileSync(info.tokenFile, "utf8");
    const c = new TestClient();
    await c.connect(info.port);
    const hello = (await c.call("hello", { token, client: "test" })) as {
      bridge: { agent: string };
    };
    expect(hello.bridge.agent).toBe("fake");
    t.child.kill("SIGTERM");
    expect(await t.exited).toBe(0);
    expect(existsSync(info.tokenFile)).toBe(false);
    await until(() => c.closed, "the client's socket closing");
    // The bridge is not the tunnel's to end.
    expect(fake.get(bridge)!.state).toBe("live");
    await fake.cli(["kill", bridge]);
  });

  it("refuses a machine reached through a command", async () => {
    const t = tunnelProcess("box/t1");
    expect(await t.exited).toBe(1);
    expect(t.err()).toBe("error: machine box is reached through a command, not ssh: no tunnel\n");
    expect(t.out()).toBe("");
  });

  it("refuses an unknown machine, a local address and a terminal that is not live", async () => {
    const unknown = tunnelProcess("nope/t1");
    expect(await unknown.exited).toBe(1);
    expect(unknown.err()).toMatch(/^error: unknown machine nope \(hc machine ls: lab, box\)/);

    const local = tunnelProcess("t1");
    expect(await local.exited).toBe(1);
    expect(local.err()).toMatch(/^error: tunnel takes <machine>\/<terminal>, not t1/);

    const done = await fake.run(["true"], ["--on", "lab"]);
    await until(() => fake.get(String(done.address))?.state === "finished", "true's exit");
    const ended = tunnelProcess(String(done.address));
    expect(await ended.exited).toBe(1);
    expect(ended.err()).toMatch(/is not live \(finished\): no bridge to reach/);
    expect(existsSync(path.join(fake.home, ".herdr", "swarm", `${ended.child.pid}.token`))).toBe(
      false,
    );
  });
});
