import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { hcJson, hcPath, type HcTerminal } from "./hc.ts";
import { tokenDir } from "./paths.ts";
import { findCommand, resolveAgent } from "./registry.ts";
import { withTimeout } from "./util.ts";
import { VERSION } from "./version.ts";

export interface SessionPage {
  loadSession: boolean;
  sessions: {
    sessionId: string;
    cwd: string;
    title: string | null;
    updatedAt: string | null;
    additionalDirectories: string[];
  }[];
  nextCursor: string | null;
}

/** Query the chosen adapter's native session registry without creating a session or running a prompt. */
export async function listSessions(
  agentName: string,
  cwd: string,
  all: boolean,
  cursor?: string,
): Promise<SessionPage> {
  const entry = resolveAgent(agentName);
  const env = { ...process.env, ...(entry.env ?? {}) };
  const detached = process.platform !== "win32";
  const child = spawn(findCommand(entry.command, env) ?? entry.command, entry.args ?? [], {
    cwd,
    env,
    detached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const signalChild = (sig: NodeJS.Signals): void => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (detached) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        /* fall back to direct child signal */
      }
    }
    child.kill(sig);
  };
  // Drain stderr, but do not expose private paths/tokens from adapter diagnostics.
  child.stderr!.resume();
  const exit = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  try {
    await withTimeout(started, 10_000);
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    );
    const conn = client({ name: "herdr-swarm-session-list" }).connect(stream);
    // Disconnects are expected when the one-shot query is over.
    void conn.closed.catch(() => {});
    const init = await withTimeout(
      conn.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "herdr-swarm", version: VERSION },
        clientCapabilities: {},
      }),
      15_000,
    );
    if (!init.agentCapabilities?.sessionCapabilities?.list)
      throw new Error(`${agentName} does not advertise ACP session/list`);
    const page = await withTimeout(
      conn.agent.request(methods.agent.session.list, {
        ...(all ? {} : { cwd }),
        ...(cursor ? { cursor } : {}),
      }),
      20_000,
    );
    return {
      loadSession: init.agentCapabilities?.loadSession === true,
      sessions: page.sessions.map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title ?? null,
        updatedAt: s.updatedAt ?? null,
        additionalDirectories: s.additionalDirectories ?? [],
      })),
      nextCursor: page.nextCursor ?? null,
    };
  } finally {
    child.stdin?.end();
    signalChild("SIGTERM");
    await withTimeout(exit, 2000).catch(() => {
      signalChild("SIGKILL");
    });
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

/** Guard simultaneous resume attempts by this Swarm installation. No claim about outside clients. */
export function lockSession(_agent: string, id: string): () => void {
  mkdirSync(tokenDir(), { recursive: true, mode: 0o700 });
  const key = createHash("sha256").update(id).digest("hex");
  const file = path.join(tokenDir(), `resume-${key}.lock`);
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "Session already has a resume lock; reconnect to its running bridge, or inspect a stale lock: " +
          file,
        { cause: err },
      );
    throw err;
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(file);
    } catch {
      /* already removed */
    }
  };
  process.once("exit", release);
  return release;
}

/** Older Swarm bridges do not take a lock. Look for their live session label as well. */
export async function assertSessionNotLive(id: string): Promise<void> {
  if (!hcPath()) return;
  let live: { terminals: HcTerminal[] };
  try {
    live = await hcJson<{ terminals: HcTerminal[] }>([
      "ls",
      "--json",
      "--label",
      `herdr.swarm.session=${id}`,
    ]);
  } catch (err) {
    // Outside an hc terminal, an installed `hc` whose daemon is stopped must not block standalone `run --resume`.
    if (!process.env.HC_TERMINAL_ID) return;
    throw err;
  }
  const other = live.terminals.find(
    (t) => t.state === "live" && t.address !== process.env.HC_TERMINAL_ID,
  );
  if (other)
    throw new Error(`Session is already open in bridge ${other.address}; reconnect to it instead.`);
}
