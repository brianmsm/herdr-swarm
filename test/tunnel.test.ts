// `herdr-swarm tunnel <machine>/<tX>`: a real bridge on a fake machine, the
// tunnel as a terminal of the local fake core (and once outside hc), and a
// stand-in ssh that pipes its stdio to the loopback port `-W` names, or fails
// as ssh does while the file `FAKE_SSH_FAIL` names is there.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_CONNECTIONS, SSH_FAILURES, sshArgs } from "../src/tunnel.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { CLI, makeSandbox, sleep, TestClient, type Sandbox } from "./helpers.ts";

/**
 * ssh, as the tunnel uses it: its arguments go to a log, its pid to the file
 * `FAKE_SSH_PIDS` names, its stdio to `127.0.0.1:<port>` of `-W`. While the
 * file `FAKE_SSH_FAIL` names exists it prints that file to stderr and exits
 * 255, as an ssh that cannot log in.
 */
const FAKE_SSH = `
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + "\\n");
fs.appendFileSync(process.env.FAKE_SSH_PIDS, process.pid + "\\n");
if (fs.existsSync(process.env.FAKE_SSH_FAIL)) {
  process.stderr.write(fs.readFileSync(process.env.FAKE_SSH_FAIL, "utf8"));
  process.exit(255);
}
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
let sshPidLog: string;
let sshFail: string;
const children: ChildProcess[] = [];

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

/** The tunnel process's exit code; a tunnel that does not exit in time fails the test. */
async function exitCode(
  t: { exited: Promise<number | null> },
  what: string,
): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), 15_000);
  });
  try {
    return await Promise.race([t.exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The pids of every stand-in ssh started so far, in start order. */
function sshPids(): number[] {
  if (!existsSync(sshPidLog)) return [];
  return readFileSync(sshPidLog, "utf8").split("\n").filter(Boolean).map(Number);
}

/** Whether a process is still running (a zombie is gone; EPERM still means it is). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return !stat.startsWith("Z");
  } catch {
    return false;
  }
}

/** The local token files, by name: what the tunnel leaves in `~/.herdr/swarm`. */
function localTokens(): string[] {
  const dir = path.join(fake.home, ".herdr", "swarm");
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".token"))
        .sort()
    : [];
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

/** A tunnel to `bridge` as a terminal of the local core, once it has its port label. */
async function tunnelTerminal(bridge: string, argv?: string[]): Promise<string> {
  const run = await fake.run(argv ?? ["herdr-swarm", "tunnel", bridge]);
  const tunnel = String(run.address);
  await until(
    () => Boolean(fake.get(tunnel)?.labels["herdr.swarm.tunnel.port"]),
    "the tunnel's port label",
  );
  return tunnel;
}

/** How many times the stand-in ssh has been started. */
function sshCalls(): number {
  return existsSync(sshLog) ? readFileSync(sshLog, "utf8").trim().split("\n").length : 0;
}

/** A connection to the tunnel that says nothing: resolves once the tunnel has closed it. */
async function cutOff(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.on("error", reject);
    socket.on("close", () => resolve());
    socket.resume();
  });
}

/** `herdr-swarm tunnel <address>` outside hc: no `HC_TERMINAL_ID`, the fake hc on PATH. */
function tunnelProcess(
  address: string,
  extraEnv: NodeJS.ProcessEnv = {},
): {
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
      ...extraEnv,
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
  sshPidLog = path.join(sb.dir, "ssh.pids");
  sb.env.FAKE_SSH_PIDS = sshPidLog;
  sshFail = path.join(sb.dir, "ssh.fail");
  sb.env.FAKE_SSH_FAIL = sshFail;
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
      "-o",
      "ConnectTimeout=10",
      "-W",
      "127.0.0.1:4123",
      "--",
      "lab",
    ]);
    expect(sshArgs("can@10.0.0.7", 9)).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-W",
      "127.0.0.1:9",
      "--",
      "can@10.0.0.7",
    ]);
  });

  it("turns hc's host:port into -p", () => {
    expect(sshArgs("can@10.0.0.7:2222", 9).slice(6)).toEqual(["-p", "2222", "--", "can@10.0.0.7"]);
    expect(sshArgs("[::1]:2222", 9).slice(6)).toEqual(["-p", "2222", "--", "::1"]);
    // A bare IPv6 address has colons and no port.
    expect(sshArgs("fe80::1", 9).slice(6)).toEqual(["--", "fe80::1"]);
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

  it("ends with ssh's reason after three connections in a row that ssh failed", async () => {
    const bridge = await bridgeOnLab();
    const tunnel = await tunnelTerminal(bridge);
    const { port, tokenPath } = endpoint(tunnel);
    const token = readFileSync(tokenPath, "utf8");
    const hello = async (): Promise<void> => {
      const c = new TestClient();
      await c.connect(port);
      await c.call("hello", { token, client: "test" });
      c.end();
    };
    try {
      writeFileSync(sshFail, "Warning: added a host key\nlab: Permission denied (publickey).\n");
      for (let i = 1; i < SSH_FAILURES; i++) await cutOff(port);
      // A connection that reached the bridge: the count starts again.
      rmSync(sshFail);
      await hello();
      writeFileSync(sshFail, "channel 0: open failed: administratively prohibited\n");
      for (let i = 1; i < SSH_FAILURES; i++) await cutOff(port);
      await sleep(300);
      expect(fake.get(tunnel)!.state).toBe("live");
      await cutOff(port);
      await until(() => fake.get(tunnel)?.state === "finished", "the tunnel's exit");
    } finally {
      rmSync(sshFail, { force: true });
    }
    const t = fake.get(tunnel)!;
    expect(t.exit_code).toBe(1);
    // What the pane shows of a tunnel that ended: its last line.
    const lines = t.output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines.at(-1)).toBe("channel 0: open failed: administratively prohibited");
    expect(lines.at(-2)).toBe(
      "herdr-swarm tunnel: ssh to lab failed 3 connections in a row; its last line:",
    );
    expect(existsSync(tokenPath)).toBe(false);
    expect(t.labels["herdr.swarm.tunnel"]).toBeUndefined();
    expect(t.labels["herdr.swarm.tunnel.port"]).toBeUndefined();
    expect(fake.get(bridge)!.state).toBe("live");
    await fake.cli(["kill", bridge]);
  });

  it("takes its labels off a terminal that outlives it", async () => {
    const bridge = await bridgeOnLab();
    // As a person does: the tunnel in a shell, which is what the terminal runs.
    const shell = await tunnelTerminal(bridge, [
      "sh",
      "-c",
      'herdr-swarm tunnel "$1"; echo "left $?"; exec sleep 600',
      "sh",
      bridge,
    ]);
    expect(fake.get(shell)!.labels["herdr.swarm.tunnel"]).toBe(bridge);
    const { tokenPath } = endpoint(shell);
    expect(existsSync(tokenPath)).toBe(true);
    await fake.cli(["kill", bridge]);
    await until(() => fake.get(shell)!.output.includes("left 0"), "the tunnel's exit");
    const t = fake.get(shell)!;
    expect(t.state).toBe("live");
    expect(t.labels["herdr.swarm.tunnel"]).toBeUndefined();
    expect(t.labels["herdr.swarm.tunnel.port"]).toBeUndefined();
    expect(existsSync(tokenPath)).toBe(false);
    await fake.cli(["kill", shell]);
  });

  it("closes a connection over its cap at once, without an ssh", async () => {
    const bridge = await bridgeOnLab();
    const tunnel = await tunnelTerminal(bridge);
    const { port, tokenPath } = endpoint(tunnel);
    const token = readFileSync(tokenPath, "utf8");
    const before = sshCalls();
    const held: TestClient[] = [];
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      const c = new TestClient();
      await c.connect(port);
      held.push(c);
    }
    expect(MAX_CONNECTIONS).toBe(8);
    await cutOff(port);
    await until(() => sshCalls() >= before + MAX_CONNECTIONS, "an ssh per held connection");
    await Promise.all(held.map((c) => c.call("hello", { token, client: "test" })));
    expect(sshCalls()).toBe(before + MAX_CONNECTIONS);
    expect(fake.get(tunnel)!.state).toBe("live");
    // One leaves: there is room for one more.
    held.pop()!.end();
    let again = new TestClient();
    for (let i = 0; ; i++) {
      await again.connect(port);
      const ok = await again.call("hello", { token, client: "test" }).then(
        () => true,
        () => false,
      );
      if (ok) break;
      if (i >= 100) throw new Error("no room after a connection left");
      await sleep(50);
      again = new TestClient();
    }
    expect(await again.call("ping")).toBeDefined();
    expect(held.every((c) => !c.closed)).toBe(true);
    await fake.cli(["kill", bridge]);
    await until(() => fake.get(tunnel)?.state === "finished", "the tunnel's exit");
  });

  it("ends after three connections whose ssh cannot run, each failure counted once", async () => {
    const bridge = await bridgeOnLab();
    const missing = path.join(sb.dir, "no-such-ssh");
    const t = tunnelProcess(bridge, { HERDR_SWARM_SSH: missing });
    await until(() => t.out().includes("\n") || t.child.exitCode !== null, "the tunnel's line");
    const { port } = JSON.parse(t.out()) as { port: number };

    await cutOff(port);
    await cutOff(port);
    const failures = () =>
      t
        .err()
        .split("\n")
        .filter((line) => line.includes("cannot run")).length;
    await until(() => failures() >= SSH_FAILURES - 1, "two ssh spawn errors");
    // Two failures must not end it: a double count would exit here, early.
    expect(failures()).toBe(SSH_FAILURES - 1);
    expect(t.child.exitCode).toBeNull();
    await cutOff(port);
    expect(await exitCode(t, "the tunnel's exit after ssh cannot run")).toBe(1);

    const lines = t.err().trim().split("\n");
    expect(lines.filter((l) => l.includes("cannot run"))).toHaveLength(SSH_FAILURES + 1);
    expect(lines.some((l) => l.includes("exited with"))).toBe(false);
    expect(lines.at(-1)).toMatch(new RegExp(`^cannot run ${missing}: `));
    expect(lines.at(-2)).toBe(
      `herdr-swarm tunnel: ssh to lab failed ${SSH_FAILURES} connections in a row; its last line:`,
    );
    expect(t.out().split("\n").filter(Boolean)).toHaveLength(1);
    await fake.cli(["kill", bridge]);
  });

  it("refuses a bridge whose token is missing or empty, leaving no token file here", async () => {
    const bridge = await bridgeOnLab();
    const bare = bridge.slice("lab/".length);
    const remoteToken = path.join(fake.machine("lab").home, ".herdr", "swarm", `${bare}.token`);
    const original = readFileSync(remoteToken, "utf8");
    const before = localTokens();
    try {
      rmSync(remoteToken);
      const missing = tunnelProcess(bridge);
      expect(await exitCode(missing, "the tunnel with no token file")).toBe(1);
      expect(missing.out()).toBe("");
      expect(missing.err()).toMatch(/^error: hc file read failed: .*"kind":"not_found"/);

      writeFileSync(remoteToken, " \n");
      const empty = tunnelProcess(bridge);
      expect(await exitCode(empty, "the tunnel with an empty token")).toBe(1);
      expect(empty.out()).toBe("");
      expect(empty.err()).toBe(`error: no token in ~/.herdr/swarm/${bare}.token on lab\n`);
    } finally {
      writeFileSync(remoteToken, original);
    }
    expect(localTokens()).toEqual(before);
    expect(fake.get(bridge)!.state).toBe("live");
    await fake.cli(["kill", bridge]);
  });

  it("SIGTERM with a forwarded connection open ends its ssh, and the bridge stays live", async () => {
    const bridge = await bridgeOnLab();
    const before = sshPids().length;
    const t = tunnelProcess(bridge);
    await until(() => t.out().includes("\n") || t.child.exitCode !== null, "the tunnel's line");
    const info = JSON.parse(t.out()) as { port: number; tokenFile: string };
    const token = readFileSync(info.tokenFile, "utf8");
    const c = new TestClient();
    await c.connect(info.port);
    await c.call("hello", { token, client: "test" });
    await until(() => sshPids().length > before, "the active connection's ssh");
    const active = sshPids().slice(before);
    expect(active.every(alive)).toBe(true);

    t.child.kill("SIGTERM");
    expect(await exitCode(t, "the tunnel's exit on SIGTERM")).toBe(0);
    for (const pid of active) await until(() => !alive(pid), `ssh ${pid} gone`);
    expect(existsSync(info.tokenFile)).toBe(false);
    await until(() => c.closed, "the client's socket closing");
    expect(fake.get(bridge)!.state).toBe("live");
    await fake.cli(["kill", bridge]);
  });

  it("refuses a machine reached through a command", async () => {
    const t = tunnelProcess("box/t1");
    expect(await t.exited).toBe(1);
    expect(t.err()).toBe("error: machine box is reached through a command, not ssh: no tunnel\n");
    expect(t.out()).toBe("");
  });

  it("is refused by the mods in its own words, before an agent starts", async () => {
    // What the pane and the dialog read: `hc machine ls --json`.
    const listing: unknown = JSON.parse((await fake.cli(["machine", "ls", "--json"])).stdout);
    const { noTunnel } = (await import(
      pathToFileURL(path.resolve(import.meta.dirname, "..", "mods", "acp", "bridge.js")).href
    )) as { noTunnel: (machine: string, listing: unknown) => string | null };
    expect(noTunnel("lab", listing)).toBeNull();
    for (const machine of ["box", "nope"]) {
      const t = tunnelProcess(`${machine}/t1`);
      expect(await t.exited).toBe(1);
      expect(t.err()).toBe(`error: ${noTunnel(machine, listing)}\n`);
    }
    expect(noTunnel("lab", { machines: [{ name: "lab", target: "", via: null }] })).toBe(
      "hc machine ls names no ssh target for lab: no tunnel",
    );
    expect(noTunnel("lab", { machines: [{ name: "lab", target: "sh -c", via: "sh -c" }] })).toBe(
      "machine lab is reached through a command, not ssh: no tunnel",
    );
    expect(noTunnel("lab", {})).toBe("unknown machine lab (hc machine ls: none): no tunnel");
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
