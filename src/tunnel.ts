/**
 * `herdr-swarm tunnel <machine>/<tX>`: a loopback port here that reaches the
 * socket of a bridge on another machine. hc forwards no ports, so each
 * connection is one `ssh <target> -W 127.0.0.1:<port>` to the machine's ssh
 * destination (`hc machine ls`), piped both ways. A client that must stream
 * (the `acp` pane) connects here as it would to a local bridge: the port is
 * in the `herdr.swarm.tunnel.port` label of the tunnel's own terminal, the
 * bridge's token in that terminal's token file. The tunnel ends with the
 * bridge's terminal, or when ssh fails `SSH_FAILURES` connections in a row
 * (exit 1, ssh's last line the last thing it prints). Every way out takes
 * both labels off its terminal: a shell that ran it is no tunnel afterwards.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { unlinkSync } from "node:fs";
import net from "node:net";

import { hcGet, hcJson, hcLabel, hcMachines, HcError, splitAddress } from "./hc.ts";
import { tokenFile } from "./paths.ts";
import { errorMessage, sleep, withTimeout, writePrivateFile } from "./util.ts";

/** The label that names the bridge a tunnel reaches: `<machine>/<tX>`. */
export const TUNNEL_LABEL = "herdr.swarm.tunnel";
/** The label with the tunnel's loopback port. Not `herdr.swarm.port`: a tunnel is no bridge. */
export const TUNNEL_PORT_LABEL = "herdr.swarm.tunnel.port";

/** How long the bridge gets to publish its port label. */
const PORT_WAIT_MS = 60_000;
const PORT_POLL_MS = 250;
/** How often the bridge's terminal is checked once the tunnel is up. */
const LIVE_POLL_MS = 2000;
/** This many checks in a row that hc could not answer (the machine is away) end the tunnel. */
const LIVE_FAILURES = 30;
/** ssh gives up on a machine that does not answer after this long, well inside a client's wait for `hello`. */
const SSH_CONNECT_SECONDS = 10;
/**
 * This many connections in a row whose ssh failed before it passed a byte
 * from the bridge end the tunnel: it cannot log in, or may not forward.
 */
export const SSH_FAILURES = 3;
/** Connections at one time, each of which is an ssh; one more is closed at once. */
export const MAX_CONNECTIONS = 8;
/** How long the exit waits for hc to take the labels off. */
const UNLABEL_MS = 3000;
/** This much of an ssh's stderr is kept, for its last line. */
const STDERR_TAIL = 2000;

/** What the tunnel prints once it listens, as one JSON line. */
export interface TunnelInfo {
  /** The bridge's terminal, `<machine>/<tX>`. */
  tunnel: string;
  /** The loopback port here. */
  port: number;
  /** The file here that holds the bridge's token. */
  tokenFile: string;
  /** The tunnel's own terminal, null outside hc. */
  terminal: string | null;
}

/**
 * The ssh arguments for one connection: stdio becomes a stream to
 * `127.0.0.1:<port>` on the target. hc's `host:2222` form becomes `-p`; the
 * destination comes after `--`, so it is never read as an option. It never
 * asks (`BatchMode`) and does not wait long for a machine that is away.
 */
export function sshArgs(target: string, port: number): string[] {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${SSH_CONNECT_SECONDS}`,
    "-W",
    `127.0.0.1:${port}`,
  ];
  const m = /^(.+):(\d+)$/.exec(target);
  // `[::1]:22` and `host:22` carry a port; a bare IPv6 address does not.
  if (m && (m[1]!.endsWith("]") || !m[1]!.includes(":"))) {
    args.push("-p", m[2]!, "--", m[1]!.replace(/^\[(.*)\]$/, "$1"));
  } else {
    args.push("--", target);
  }
  return args;
}

/** The ssh destination of `machine`; a machine hc does not have, or reaches by a command, throws. */
async function sshTarget(machine: string): Promise<string> {
  const machines = await hcMachines();
  const found = machines.find((m) => m.name === machine);
  if (!found) {
    const names = machines.map((m) => m.name).join(", ") || "none";
    throw new Error(`unknown machine ${machine} (hc machine ls: ${names}): no tunnel`);
  }
  const via = found.via;
  if (via !== undefined && via !== null && via !== false) {
    throw new Error(`machine ${machine} is reached through a command, not ssh: no tunnel`);
  }
  if (typeof found.target !== "string" || !found.target) {
    throw new Error(`hc machine ls names no ssh target for ${machine}: no tunnel`);
  }
  return found.target;
}

/** The bridge's port, once its terminal carries the label; a terminal that is not live throws. */
async function bridgePort(address: string): Promise<number> {
  const deadline = Date.now() + PORT_WAIT_MS;
  for (;;) {
    const t = await hcGet(address);
    if (t.state !== undefined && t.state !== "live") {
      throw new Error(`${address} is not live (${t.state}): no bridge to reach`);
    }
    const port = Number(t.labels?.["herdr.swarm.port"]);
    if (Number.isInteger(port) && port > 0) return port;
    if (Date.now() >= deadline) {
      throw new Error(
        `${address} has no herdr.swarm.port label after ${PORT_WAIT_MS / 1000} s: not a bridge`,
      );
    }
    await sleep(PORT_POLL_MS);
  }
}

/** The bridge's token, read on its machine: hc starts a relative path at that machine's home. */
async function bridgeToken(machine: string, terminal: string): Promise<string> {
  const file = `.herdr/swarm/${terminal}.token`;
  const res = await hcJson<{ text?: unknown }>(["file", "read", "--on", machine, "--json", file]);
  const token = typeof res.text === "string" ? res.text.trim() : "";
  if (!token) throw new Error(`no token in ~/${file} on ${machine}`);
  return token;
}

/** Whether the bridge's terminal is still live; null when hc could not say. */
async function bridgeLive(address: string): Promise<boolean | null> {
  try {
    const t = await hcGet(address);
    return t.state === undefined || t.state === "live";
  } catch (err) {
    if (err instanceof HcError && err.kind === "not_found") return false;
    return null;
  }
}

/** Run the tunnel until the bridge's terminal ends or a signal arrives. Resolves with the exit code. */
export async function runTunnel(address: string): Promise<number> {
  const { machine, terminal } = splitAddress(address);
  if (machine === null || !machine || !terminal) {
    throw new Error(`tunnel takes <machine>/<terminal>, not ${address}: a local bridge needs none`);
  }
  const target = await sshTarget(machine);
  const remotePort = await bridgePort(address);
  const token = await bridgeToken(machine, terminal);
  const ssh = process.env.HERDR_SWARM_SSH || "ssh";

  const sockets = new Set<net.Socket>();
  const children = new Set<ChildProcess>();
  const server = net.createServer();
  const terminalId = process.env.HC_TERMINAL_ID || null;
  const tokenPath = tokenFile(terminalId ?? String(process.pid));
  let closed = false;
  let done: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => (done = resolve));
  /** Every way out: the port, the connections, the token, the labels. */
  const close = (code: number): void => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    for (const child of children) child.kill("SIGTERM");
    try {
      unlinkSync(tokenPath);
    } catch {
      /* already gone */
    }
    // A terminal that outlives the tunnel (a shell that ran it) must not look like one:
    // a pane would adopt it and wait for a token that is gone.
    const unlabelled = terminalId
      ? withTimeout(
          hcLabel(terminalId, { [TUNNEL_LABEL]: "", [TUNNEL_PORT_LABEL]: "" }),
          UNLABEL_MS,
        ).catch(() => null)
      : Promise.resolve(null);
    const unbound = new Promise<void>((resolve) => server.close(() => resolve()));
    void Promise.all([unlabelled, unbound]).then(() => done(code));
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => close(0));
  }

  /** Connections in a row whose ssh failed before a byte came from the bridge. */
  let failures = 0;
  /** One more such connection; at `SSH_FAILURES` the tunnel ends, ssh's reason its last line. */
  const sshFailed = (reason: string): void => {
    if (closed || ++failures < SSH_FAILURES) return;
    process.stderr.write(
      `herdr-swarm tunnel: ssh to ${target} failed ${SSH_FAILURES} connections in a row; its last line:\n${reason}\n`,
    );
    close(1);
  };
  server.on("connection", (socket) => {
    if (closed || sockets.size >= MAX_CONNECTIONS) {
      socket.on("error", () => {});
      socket.destroy();
      return;
    }
    const child = spawn(ssh, sshArgs(target, remotePort), { stdio: ["pipe", "pipe", "pipe"] });
    sockets.add(socket);
    children.add(child);
    let over = false;
    /** ssh exited or closed its stdout before the client socket hung up. */
    let sshEnded = false;
    /** The client socket dropped before ssh ended: nothing is known about ssh. */
    let clientLeft = false;
    let counted = false;
    /** A byte came from the bridge: ssh logged in and forwarded. */
    let passed = false;
    let tail = "";
    const countFailure = (reason: string): void => {
      if (counted || clientLeft || passed) return;
      counted = true;
      sshFailed(reason);
    };
    const end = (): void => {
      if (over) return;
      over = true;
      sockets.delete(socket);
      children.delete(child);
      socket.destroy();
      if (!sshEnded) child.kill("SIGTERM");
    };
    const onClientLeft = (): void => {
      if (!sshEnded) clientLeft = true;
      end();
    };
    child.once("exit", () => {
      sshEnded = true;
    });
    child.stdout.once("end", () => {
      sshEnded = true;
    });
    child.stdout.once("close", () => {
      sshEnded = true;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      tail = (tail + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    child.stdout.once("data", () => {
      passed = true;
      failures = 0;
    });
    child.on("error", (err) => {
      sshEnded = true;
      const reason = `cannot run ${ssh}: ${err.message}`;
      process.stderr.write(`herdr-swarm tunnel: ${reason}\n`);
      end();
      countFailure(reason);
    });
    child.on("close", (code, signal) => {
      sshEnded = true;
      end();
      if (code === 0) return;
      const last = tail
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .pop();
      countFailure(last ?? `${ssh} exited with ${code ?? signal ?? "no code"} and said nothing`);
    });
    child.stdin.on("error", () => {
      if (sshEnded) return;
      end();
    });
    child.stdout.on("error", end);
    socket.on("error", onClientLeft);
    socket.on("close", onClientLeft);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as net.AddressInfo).port;

  try {
    // The token before the labels: a client reads the port first, then the token.
    writePrivateFile(tokenPath, token);
    if (terminalId) {
      const err = await hcLabel(terminalId, {
        [TUNNEL_LABEL]: address,
        [TUNNEL_PORT_LABEL]: String(port),
      });
      if (err) throw err;
    }
  } catch (err) {
    close(1);
    await finished;
    throw err;
  }
  const info: TunnelInfo = { tunnel: address, port, tokenFile: tokenPath, terminal: terminalId };
  process.stdout.write(`${JSON.stringify(info)}\n`);

  void (async () => {
    let failures = 0;
    while (!closed) {
      await sleep(LIVE_POLL_MS);
      if (closed) return;
      const live = await bridgeLive(address).catch((err: unknown) => {
        process.stderr.write(`herdr-swarm tunnel: ${errorMessage(err)}\n`);
        return null;
      });
      if (live === false) return close(0);
      failures = live === null ? failures + 1 : 0;
      if (failures >= LIVE_FAILURES) {
        process.stderr.write(`herdr-swarm tunnel: hc cannot say whether ${address} is live\n`);
        return close(1);
      }
    }
  })();
  return finished;
}
