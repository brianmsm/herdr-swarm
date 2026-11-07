import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import readline from "node:readline";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type PermissionOption,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import { TerminalManager, readTextFile, writeTextFile } from "./handlers.ts";
import { hcLabel, hcPath } from "./hc.ts";
import { oscClear, oscReport, ptySafe, type Status } from "./osc.ts";
import { tokenDir, tokenFile } from "./paths.ts";
import { findOnPath, resolveAgent, type AgentEntry } from "./registry.ts";
import { RingBuffer } from "./ring.ts";
import { ERR, RpcError, RpcServer } from "./rpc-server.ts";
import { StateStore, type PermissionRequest } from "./state.ts";
import { VERSION } from "./version.ts";

export type Permissions = "bypass" | "parent";

export interface RunOptions {
  agent: string;
  cwd: string;
  permissions: Permissions;
  task?: string;
  mode?: string;
  name?: string;
}

export const PROTOCOL_VERSION_BRIDGE = "1";

interface QueuedTurn {
  turn: number;
  text: string;
  blocks: ContentBlock[];
  source: "stdin" | "socket" | "task";
}

interface PendingPermission {
  request: PermissionRequest;
  resolve: (outcome: RequestPermissionOutcome) => void;
}

interface PromptParams {
  text: string;
  images?: { mimeType: string; data: string }[];
}

const CLOSE_GRACE_MS = 3000;
const STDERR_CAP = 64 * 1024;

/** One `herdr-swarm run` process: an ACP client for one agent plus the control socket. */
export class Bridge {
  private readonly entry: AgentEntry;
  private readonly app: string;
  private readonly terminalId: string | null;
  private readonly tokenPath: string;
  private readonly token = randomBytes(24).toString("hex");
  private readonly stderr = new RingBuffer(STDERR_CAP);
  private readonly store = new StateStore();
  private readonly terminals: TerminalManager;
  private readonly server: RpcServer;

  private child: ChildProcess | null = null;
  private conn: ClientConnection | null = null;
  private sessionId: string | null = null;
  private supportsClose = false;
  private port = 0;

  private queue: QueuedTurn[] = [];
  private nextTurn = 1;
  private running: QueuedTurn | null = null;
  private pending = new Map<string, PendingPermission>();
  private nextRequestId = 1;
  private closing = false;
  private atLineStart = true;

  private readonly opts: RunOptions;

  constructor(opts: RunOptions) {
    this.opts = opts;
    this.entry = resolveAgent(opts.agent);
    this.app = this.entry.name;
    this.terminalId = process.env.HC_TERMINAL_ID || null;
    this.tokenPath = tokenFile(this.terminalId ?? String(process.pid));
    this.terminals = new TerminalManager(opts.cwd);
    this.server = new RpcServer({
      token: this.token,
      onHello: () => ({ bridge: this.bridgeInfo(), state: this.snapshot() }),
      handle: (method, params) => this.handle(method, params),
    });
  }

  /** Run until the bridge exits; the returned promise never resolves normally. */
  async run(): Promise<void> {
    process.on("SIGTERM", () => void this.close("SIGTERM"));
    process.on("SIGINT", () => void this.close("SIGINT"));
    process.on("SIGHUP", () => void this.close("SIGHUP"));
    // A PTY that went away makes stdout writes fail; without a listener Node would
    // exit 1 before finish() removes the token and sends `exit`.
    process.stdout.on("error", () => {
      /* writes are skipped once stdout is no longer writable */
    });

    this.writeToken();
    this.port = await this.server.listen();
    this.out(`herdr-swarm ${VERSION} · ${this.app} · ${this.opts.cwd} · port ${this.port}\n`);
    await this.label({
      "herdr.swarm": "acp",
      "herdr.swarm.agent": this.app,
      "herdr.swarm.port": String(this.port),
      "herdr.swarm.permissions": this.opts.permissions,
    });

    if (this.opts.task) this.enqueue(this.opts.task, undefined, "task");
    this.readStdin();

    try {
      await this.startAgent();
    } catch (err) {
      const reason = `${err instanceof Error ? err.message : String(err)}${this.stderrNote()}`;
      await this.fail(reason);
      return;
    }
    this.report({ state: "idle" });
    this.pump();
  }

  // ---- agent process and ACP session -------------------------------------

  private async startAgent(): Promise<void> {
    const command = findOnPath(this.entry.command) ?? this.entry.command;
    const child = spawn(command, this.entry.args ?? [], {
      cwd: this.opts.cwd,
      env: { ...process.env, ...(this.entry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr!.on("data", (chunk: Buffer) => this.stderr.append(chunk));
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.on("exit", (code, signal) => void this.onAgentExit(code, signal));
    await spawned;

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    );
    const app = client({ name: "herdr-swarm" })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.onUpdate(params.update, params.sessionId);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        this.onPermission(params, signal),
      )
      .onRequest(methods.client.fs.readTextFile, ({ params }) => readTextFile(params))
      .onRequest(methods.client.fs.writeTextFile, ({ params }) => writeTextFile(params))
      .onRequest(methods.client.terminal.create, ({ params }) => this.terminals.create(params))
      .onRequest(methods.client.terminal.output, ({ params }) => this.terminals.output(params))
      .onRequest(methods.client.terminal.waitForExit, ({ params }) =>
        this.terminals.waitForExit(params),
      )
      .onRequest(methods.client.terminal.kill, ({ params }) => this.terminals.kill(params))
      .onRequest(methods.client.terminal.release, ({ params }) => this.terminals.release(params));
    const conn = app.connect(stream);
    this.conn = conn;
    void conn.closed.then(() => this.onConnectionClosed());

    const init: InitializeResponse = await conn.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "herdr-swarm", version: VERSION },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    });
    this.supportsClose = Boolean(init.agentCapabilities?.sessionCapabilities?.close);

    const session = await conn.agent.request(methods.agent.session.new, {
      cwd: this.opts.cwd,
      mcpServers: [],
    });
    if (session.modes) {
      this.store.state.modes = {
        available: session.modes.availableModes,
        current: session.modes.currentModeId,
      };
    }
    await this.label({ "herdr.swarm.session": session.sessionId });

    const wanted =
      this.opts.mode ?? (this.opts.permissions === "bypass" ? this.entry.bypassMode : undefined);
    if (wanted) {
      const listed = this.store.state.modes.available.some((m) => m.id === wanted);
      if (listed || this.opts.mode) {
        try {
          await conn.agent.request(methods.agent.session.setMode, {
            sessionId: session.sessionId,
            modeId: wanted,
          });
          this.store.state.modes.current = wanted;
        } catch (err) {
          this.stderr.append(`herdr-swarm: session/set_mode ${wanted} failed: ${String(err)}\n`);
        }
      }
    }
    // Publish the session only now, so a `hello` never sees it before its mode is set.
    this.sessionId = session.sessionId;
    this.store.state.sessionId = session.sessionId;
  }

  private onUpdate(update: SessionUpdate, sessionId: string): void {
    const turn = this.running?.turn ?? this.store.state.turn;
    const printed = this.store.apply(update, turn);
    this.server.broadcast("update", { sessionId, update });
    if (printed === null) return;
    if (update.sessionUpdate === "agent_message_chunk") this.out(printed);
    else this.line(printed);
  }

  private async onPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<{ outcome: RequestPermissionOutcome }> {
    if (this.opts.permissions === "bypass") {
      const option = pickBypassOption(params.options);
      if (!option) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: option.optionId } };
    }

    const requestId = String(this.nextRequestId++);
    const request: PermissionRequest = {
      requestId,
      toolCall: params.toolCall,
      options: params.options,
    };
    const outcome = await new Promise<RequestPermissionOutcome>((resolve) => {
      this.pending.set(requestId, { request, resolve });
      this.store.state.pendingPermissions.push(request);
      this.server.broadcast("permission.request", request);
      const title = params.toolCall.title ?? params.toolCall.toolCallId;
      this.line(`[permission] ${title} (request ${requestId})`);
      this.report({ state: "blocked", kind: "permission", msg: title });
      signal.addEventListener("abort", () => this.answer(requestId, null), { once: true });
    });
    return { outcome };
  }

  /** Resolve a pending permission; `optionId` null means cancelled. Returns false when unknown. */
  private answer(requestId: string, optionId: string | null): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    this.store.state.pendingPermissions = this.store.state.pendingPermissions.filter(
      (p) => p.requestId !== requestId,
    );
    if (optionId === null) {
      entry.resolve({ outcome: "cancelled" });
      this.server.broadcast("permission.answered", { requestId, cancelled: true });
    } else {
      entry.resolve({ outcome: "selected", optionId });
      this.server.broadcast("permission.answered", { requestId, optionId });
    }
    if (this.pending.size === 0 && this.running && !this.closing) this.report({ state: "working" });
    return true;
  }

  private cancelPending(): void {
    for (const id of [...this.pending.keys()]) this.answer(id, null);
  }

  // ---- turns --------------------------------------------------------------

  private enqueue(
    text: string,
    images: PromptParams["images"] | undefined,
    source: QueuedTurn["source"],
  ): number {
    const turn = this.nextTurn++;
    const blocks: ContentBlock[] = [{ type: "text", text }];
    for (const img of images ?? [])
      blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
    this.queue.push({ turn, text, blocks, source });
    this.setQueued();
    this.pump();
    return turn;
  }

  /** Keep `state.queued` current and tell clients when it changes. */
  private setQueued(): void {
    const queued = this.queue.length;
    if (this.store.state.queued === queued) return;
    this.store.state.queued = queued;
    this.server.broadcast("queue", { queued });
  }

  private pump(): void {
    if (this.running || this.closing || !this.sessionId || !this.conn) return;
    const next = this.queue.shift();
    if (!next) return;
    this.setQueued();
    void this.runTurn(next);
  }

  private async runTurn(turn: QueuedTurn): Promise<void> {
    this.running = turn;
    this.store.state.turn = turn.turn;
    this.store.state.running = true;
    this.store.state.error = null;
    this.store.addUserTurn(turn.turn, turn.text);
    if (turn.source !== "stdin") this.line(`> ${turn.text}`);
    this.report({ state: "working" });
    this.server.broadcast("turn.start", { turn: turn.turn, text: turn.text });

    let stopReason: string;
    try {
      const res = await this.conn!.agent.request(methods.agent.session.prompt, {
        sessionId: this.sessionId!,
        prompt: turn.blocks,
      });
      stopReason = res.stopReason;
    } catch (err) {
      stopReason = "error";
      this.store.state.error = err instanceof Error ? err.message : String(err);
    }

    this.cancelPending();
    this.running = null;
    this.store.state.running = false;
    this.store.state.lastStopReason = stopReason;
    this.server.broadcast("turn.end", { turn: turn.turn, stopReason });
    if (!this.atLineStart) this.out("\n");
    this.out(`\n-- ${stopReason} --\n`);

    if (this.closing) return;
    if (stopReason === "error") {
      this.report({ state: "error", msg: this.store.state.error ?? "prompt failed" });
    } else if (this.queue.length === 0) {
      const msg = stopReason === "end_turn" || stopReason === "cancelled" ? undefined : stopReason;
      this.report(msg ? { state: "done", msg } : { state: "done" });
    }
    this.pump();
  }

  private async cancel(): Promise<void> {
    // Queued turns end first, in order; the running turn ends when the agent answers.
    const dropped = this.queue;
    this.queue = [];
    this.setQueued();
    for (const turn of dropped) {
      this.server.broadcast("turn.end", { turn: turn.turn, stopReason: "cancelled" });
    }
    if (this.running && this.conn && this.sessionId) {
      await this.conn.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
    }
    this.cancelPending();
  }

  // ---- control socket -----------------------------------------------------

  private async handle(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "hello":
        return { bridge: this.bridgeInfo(), state: this.snapshot() };
      case "state":
        return this.snapshot();
      case "prompt": {
        this.requireSession();
        if (typeof p.text !== "string")
          throw new RpcError(ERR.invalidParams, "text must be a string");
        const images = p.images;
        if (images !== undefined && !isImageList(images)) {
          throw new RpcError(ERR.invalidParams, "images must be [{mimeType, data}]");
        }
        return { turn: this.enqueue(p.text, images as PromptParams["images"], "socket") };
      }
      case "cancel":
        this.requireSession();
        await this.cancel();
        return null;
      case "answer_permission": {
        if (typeof p.requestId !== "string" && typeof p.requestId !== "number") {
          throw new RpcError(ERR.invalidParams, "requestId required");
        }
        if (typeof p.optionId !== "string")
          throw new RpcError(ERR.invalidParams, "optionId required");
        const id = String(p.requestId);
        const entry = this.pending.get(id);
        if (!entry) throw new RpcError(ERR.unknownRequest, `unknown_request: ${id}`);
        if (!entry.request.options.some((o) => o.optionId === p.optionId)) {
          throw new RpcError(ERR.invalidParams, `unknown optionId: ${p.optionId}`);
        }
        this.answer(id, p.optionId);
        return null;
      }
      case "set_mode": {
        this.requireSession();
        if (typeof p.modeId !== "string") throw new RpcError(ERR.invalidParams, "modeId required");
        await this.conn!.agent.request(methods.agent.session.setMode, {
          sessionId: this.sessionId!,
          modeId: p.modeId,
        });
        this.store.state.modes.current = p.modeId;
        return null;
      }
      case "close":
        setImmediate(() => void this.close("close requested"));
        return null;
      case "kill":
        setImmediate(() => void this.kill("kill requested"));
        return null;
      default:
        throw new RpcError(ERR.methodNotFound, `unknown method: ${method}`);
    }
  }

  private requireSession(): void {
    if (!this.sessionId || this.closing) throw new RpcError(ERR.noSession, "no_session");
  }

  private bridgeInfo(): Record<string, unknown> {
    return {
      version: VERSION,
      protocol: PROTOCOL_VERSION_BRIDGE,
      terminal: this.terminalId,
      agent: this.app,
      cwd: this.opts.cwd,
      permissions: this.opts.permissions,
      pid: process.pid,
      port: this.port,
    };
  }

  private snapshot(): ReturnType<StateStore["snapshot"]> {
    this.store.state.queued = this.queue.length;
    this.store.state.running = this.running !== null;
    return this.store.snapshot();
  }

  // ---- PTY ----------------------------------------------------------------

  private readStdin(): void {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line) => {
      const text = line.trim();
      if (text && !this.closing) this.enqueue(text, undefined, "stdin");
    });
    rl.on("error", () => {
      /* stdin gone; the socket still works */
    });
  }

  /** Write agent-supplied text to the PTY with control characters removed, so an agent
   *  cannot forge OSC 7501 reports or move the cursor. Newlines and tabs stay. */
  private out(raw: string): void {
    const text = ptySafe(raw);
    if (text === "" || !process.stdout.writable) return;
    process.stdout.write(text);
    this.atLineStart = text.endsWith("\n");
  }

  /** Print one line, starting on a fresh line. */
  private line(text: string): void {
    if (!this.atLineStart) this.out("\n");
    this.out(`${text}\n`);
  }

  private report(status: Status): void {
    this.store.state.status = status;
    if (process.stdout.writable) process.stdout.write(oscReport(status, this.app));
    this.server.broadcast("status", status);
  }

  // ---- lifecycle ----------------------------------------------------------

  private writeToken(): void {
    mkdirSync(tokenDir(), { recursive: true, mode: 0o700 });
    writeFileSync(this.tokenPath, this.token, { mode: 0o600 });
    chmodSync(this.tokenPath, 0o600);
  }

  private removeToken(): void {
    try {
      unlinkSync(this.tokenPath);
    } catch {
      /* already gone */
    }
  }

  private async label(labels: Record<string, string>): Promise<void> {
    if (!this.terminalId || !hcPath()) return;
    const err = await hcLabel(this.terminalId, labels);
    if (err) this.stderr.append(`herdr-swarm: ${err.message}\n`);
  }

  private stderrNote(): string {
    const tail = this.stderr.tail();
    return tail ? `\n${tail}` : "";
  }

  private async onAgentExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (this.closing) return;
    const why = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
    await this.fail(`agent exited (${why})${this.stderrNote()}`);
  }

  private async onConnectionClosed(): Promise<void> {
    if (this.closing) return;
    // The exit event usually follows within a tick and carries the better reason.
    const child = this.child;
    await settle(() => !child || child.exitCode !== null || child.signalCode !== null, 500);
    if (this.closing) return;
    await this.fail(`agent closed the connection${this.stderrNote()}`);
  }

  /** Unexpected agent death or protocol error: report, let the turn settle, exit 1. */
  private async fail(reason: string): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.store.state.error = reason;
    this.cancelPending();
    this.conn?.close(new Error(reason));
    await settle(() => this.running === null, 500);
    this.report({ state: "error", msg: reason });
    this.line(`herdr-swarm: ${reason}`);
    await this.endChild(CLOSE_GRACE_MS - 500);
    await this.finish(1, reason);
  }

  /** Graceful shutdown: cancel, session/close, end the agent, exit 0. */
  private async close(reason: string): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const deadline = Date.now() + CLOSE_GRACE_MS;
    try {
      await withTimeout(this.cancel(), 500);
    } catch {
      /* best effort */
    }
    if (this.supportsClose && this.sessionId && this.conn) {
      try {
        await withTimeout(
          this.conn.agent.request(methods.agent.session.close, { sessionId: this.sessionId }),
          1000,
        );
      } catch {
        /* the agent may already be gone */
      }
    }
    this.conn?.close();
    await this.endChild(Math.max(500, deadline - Date.now()));
    await this.finish(0, reason);
  }

  private async kill(reason: string): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.cancelPending();
    this.conn?.close();
    this.child?.kill("SIGKILL");
    await this.finish(1, reason);
  }

  /** Close stdin, then SIGTERM, then SIGKILL, within `budgetMs`. */
  private async endChild(budgetMs: number): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const step = Math.max(200, Math.floor(budgetMs / 3));
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    if (
      await withTimeout(exited, step).then(
        () => true,
        () => false,
      )
    )
      return;
    child.kill("SIGTERM");
    if (
      await withTimeout(exited, step).then(
        () => true,
        () => false,
      )
    )
      return;
    child.kill("SIGKILL");
    await withTimeout(exited, step).catch(() => undefined);
  }

  private async finish(code: number, reason: string): Promise<void> {
    this.terminals.killAll();
    this.server.broadcast("exit", { code, reason });
    if (process.stdout.writable) process.stdout.write(oscClear());
    await this.server.close();
    this.removeToken();
    await flushStdout();
    process.exit(code);
  }
}

export async function runBridge(opts: RunOptions): Promise<void> {
  const bridge = new Bridge(opts);
  await bridge.run();
  await new Promise<never>(() => {
    /* the bridge exits through process.exit */
  });
}

/** Bypass picks `allow_always`, else `allow_once`; with no allow option the request is cancelled. */
function pickBypassOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once")
  );
}

function isImageList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (v) =>
        v &&
        typeof v === "object" &&
        typeof (v as { mimeType?: unknown }).mimeType === "string" &&
        typeof (v as { data?: unknown }).data === "string",
    )
  );
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Poll until `done()` or the time runs out. */
function settle(done: () => boolean, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = (): void => {
      if (done() || Date.now() - start > ms) resolve();
      else setTimeout(tick, 10);
    };
    tick();
  });
}

function flushStdout(): Promise<void> {
  return new Promise((resolve) => {
    if (!process.stdout.writable) return resolve();
    process.stdout.write("", () => resolve());
  });
}
