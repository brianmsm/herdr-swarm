import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  TerminalExitStatus,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
} from "@agentclientprotocol/sdk";

import { RingBuffer } from "./ring.ts";

const DEFAULT_OUTPUT_LIMIT = 1024 * 1024;

function requireAbsolute(p: string): string {
  if (!path.isAbsolute(p))
    throw RequestError.invalidParams(undefined, `path must be absolute: ${p}`);
  return p;
}

/** `fs/read_text_file`: whole file, or `limit` lines from 1-based `line`. */
export function readTextFile(params: ReadTextFileRequest): ReadTextFileResponse {
  const file = requireAbsolute(params.path);
  let content = readFileSync(file, "utf8");
  if (params.line != null || params.limit != null) {
    const lines = content.split("\n");
    const start = Math.max(1, params.line ?? 1) - 1;
    const end = params.limit != null ? start + Math.max(0, params.limit) : lines.length;
    content = lines.slice(start, end).join("\n");
  }
  return { content };
}

/** `fs/write_text_file`: creates parent directories. */
export function writeTextFile(params: WriteTextFileRequest): Record<string, never> {
  const file = requireAbsolute(params.path);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, params.content, "utf8");
  return {};
}

interface Terminal {
  id: string;
  child: ChildProcess;
  /** The last `outputByteLimit` bytes of stdout and stderr. */
  output: RingBuffer;
  exit: TerminalExitStatus | null;
  /** When the command ended, its group still had members (`server & echo started`). */
  leftovers: boolean;
  exited: Promise<TerminalExitStatus>;
}

/** Terminals the agent asks for, run as plain child processes in the session cwd. */
export class TerminalManager {
  private terminals = new Map<string, Terminal>();
  private nextId = 1;

  private readonly defaultCwd: string;

  constructor(defaultCwd: string) {
    this.defaultCwd = defaultCwd;
    // Terminals are detached (their own process group) so a whole pipeline can be
    // killed at once; the cost is that they outlive a bridge that dies by SIGKILL.
    // Every other exit path reaches this synchronous hook.
    process.on("exit", () => this.killAll());
  }

  create(params: CreateTerminalRequest): CreateTerminalResponse {
    const id = `term-${this.nextId++}`;
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const v of params.env ?? []) env[v.name] = v.value;
    const child = spawn(params.command, params.args ?? [], {
      cwd: params.cwd ? requireAbsolute(params.cwd) : this.defaultCwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const term: Terminal = {
      id,
      child,
      output: new RingBuffer(params.outputByteLimit ?? DEFAULT_OUTPUT_LIMIT),
      exit: null,
      leftovers: false,
      exited: new Promise<TerminalExitStatus>((resolve) => {
        const done = (status: TerminalExitStatus): void => {
          term.exit = status;
          term.leftovers = groupAlive(child.pid);
          resolve(status);
        };
        child.on("error", (err) => {
          term.output.append(`${err.message}\n`);
          done({ exitCode: 127, signal: null });
        });
        child.on("exit", (code, signal) => done({ exitCode: code, signal: signal ?? null }));
      }),
    };
    child.stdout?.on("data", (d: Buffer) => term.output.append(d));
    child.stderr?.on("data", (d: Buffer) => term.output.append(d));
    this.terminals.set(id, term);
    return { terminalId: id };
  }

  output(params: TerminalOutputRequest): TerminalOutputResponse {
    const term = this.get(params.terminalId);
    const res: TerminalOutputResponse = {
      output: term.output.toString(),
      truncated: term.output.truncated,
    };
    if (term.exit) res.exitStatus = term.exit;
    return res;
  }

  async waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse> {
    const term = this.get(params.terminalId);
    const status = await term.exited;
    return { exitCode: status.exitCode ?? null, signal: status.signal ?? null };
  }

  kill(params: KillTerminalRequest): Record<string, never> {
    this.signal(this.get(params.terminalId), "SIGTERM");
    return {};
  }

  release(params: ReleaseTerminalRequest): Record<string, never> {
    const term = this.terminals.get(params.terminalId);
    if (term) {
      this.signal(term, "SIGKILL");
      this.terminals.delete(params.terminalId);
    }
    return {};
  }

  /** Kill every terminal still running; used when the bridge exits. */
  killAll(): void {
    for (const term of this.terminals.values()) this.signal(term, "SIGKILL");
    this.terminals.clear();
  }

  private get(id: string): Terminal {
    const term = this.terminals.get(id);
    if (!term) throw RequestError.resourceNotFound(id);
    return term;
  }

  private signal(term: Terminal, sig: NodeJS.Signals): void {
    if (term.exit) {
      // The command ended; what it left in its process group (`server & echo started`) has
      // not. Only a group that had members then is signalled, and once: an id whose group
      // is gone can become another process's.
      if (!term.leftovers) return;
      term.leftovers = false;
      try {
        if (term.child.pid) process.kill(-term.child.pid, sig);
      } catch {
        /* no member left */
      }
      return;
    }
    try {
      if (process.platform !== "win32" && term.child.pid) process.kill(-term.child.pid, sig);
      else term.child.kill(sig);
    } catch {
      try {
        term.child.kill(sig);
      } catch {
        /* already gone */
      }
    }
  }
}

/** Whether the process group `pid` leads has a member: asked as its leader ends. */
function groupAlive(pid: number | undefined): boolean {
  if (process.platform === "win32" || !pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
