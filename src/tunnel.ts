/**
 * `herdr-swarm tunnel <machine>/<tX>`: a loopback port here that reaches the
 * socket of a bridge on another machine. hc forwards no ports, so each
 * connection is one `ssh <target> -W 127.0.0.1:<port>` to the machine's ssh
 * destination (`hc machine ls`), piped both ways. A client that must stream
 * (the `acp` pane) connects here as it would to a local bridge: the port is
 * in the `herdr.swarm.tunnel.port` label of the tunnel's own terminal, the
 * bridge's token in that terminal's token file. The tunnel ends with the
 * bridge's terminal.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { unlinkSync } from "node:fs";
import net from "node:net";

import { hcGet, hcJson, hcLabel, hcMachines, HcError, splitAddress } from "./hc.ts";
import { tokenFile } from "./paths.ts";
import { errorMessage, sleep, writePrivateFile } from "./util.ts";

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
 * destination comes after `--`, so it is never read as an option.
 */
export function sshArgs(target: string, port: number): string[] {
  const args = ["-o", "BatchMode=yes", "-W", `127.0.0.1:${port}`];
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
  const server = net.createServer((socket) => {
    const child = spawn(ssh, sshArgs(target, remotePort), { stdio: ["pipe", "pipe", "pipe"] });
    sockets.add(socket);
    children.add(child);
    let over = false;
    const end = (): void => {
      if (over) return;
      over = true;
      sockets.delete(socket);
      children.delete(child);
      socket.destroy();
      child.kill("SIGTERM");
    };
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.on("error", (err) => {
      process.stderr.write(`herdr-swarm tunnel: cannot run ${ssh}: ${err.message}\n`);
      end();
    });
    child.on("close", end);
    child.stdin.on("error", end);
    child.stdout.on("error", end);
    socket.on("error", end);
    socket.on("close", end);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as net.AddressInfo).port;

  const terminalId = process.env.HC_TERMINAL_ID || null;
  const tokenPath = tokenFile(terminalId ?? String(process.pid));
  let closed = false;
  let done: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => (done = resolve));
  /** Every way out: the port, the connections, the token. */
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
    server.close(() => done(code));
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => close(0));
  }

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
