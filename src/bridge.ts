import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type NewSessionResponse,
  type McpServerStdio,
  type PermissionOption,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import { writeAgentCache } from "./agents.ts";
import { Golden, liveGoldenActs } from "./gsd/golden.ts";
import { nodeRunner } from "./gsd/io.ts";
import { makeBackend, specSummary, type TriageBackend } from "./gsd/triage.ts";
import { Caps, nextFor } from "./gsd/next.ts";
import { TerminalManager, readTextFile, writeTextFile } from "./handlers.ts";
import { hcLabel, hcPath } from "./hc.ts";
import { oscClear, oscReport, ptySafe, type Status } from "./osc.ts";
import { tokenFile } from "./paths.ts";
import { findCommand, resolveAgent, type AgentEntry } from "./registry.ts";
import { ERASE_LINE, MarkdownStream, STYLE, styled } from "./render.ts";
import { RingBuffer } from "./ring.ts";
import { ERR, RpcError, RpcServer } from "./rpc-server.ts";
import { ORIGIN_LABEL, originName } from "./membership.ts";
import { shepherdRules } from "./rules.ts";
import { assertSessionNotLive, lockSession } from "./sessions.ts";
import {
  AdoptRefused,
  formatEventPrompt,
  ROLE_LABEL,
  SHEPHERD_ROLE,
  Watcher,
  type GsdAdvisor,
  type InterruptResult,
  type Member,
  type SwarmEvent,
} from "./shepherd.ts";
import {
  AGENT_TURN_LINE,
  blockText,
  findConfigOption,
  isSessionModels,
  resolveSessionModel,
  SHEPHERD_EVENTS_CAP,
  StateStore,
  type ConfigOption,
  type PermissionRequest,
  type SessionLoaded,
  type ShepherdEvent,
  type TurnSource,
} from "./state.ts";
import { LineEditor, PASTE_OFF, PASTE_ON, PromptReader } from "./stdin.ts";
import { VERSION } from "./version.ts";
import { errorMessage, withTimeout, writePrivateFile } from "./util.ts";

export type Permissions = "bypass" | "parent";

export interface RunOptions {
  agent: string;
  cwd: string;
  permissions: Permissions;
  task?: string;
  resume?: string;
  additionalDirectories?: string[];
  mode?: string;
  /** A value of the agent's `model` option, set before the first turn. */
  model?: string;
  /** A value of the agent's `thought_level` option, set after the model. */
  effort?: string;
  name?: string;
  /** Inject the `herdr-swarm` MCP server into the session (default true). */
  swarmTools?: boolean;
  /** Shepherd mode: watch the members and run what happens to them as event turns. */
  shepherd?: boolean;
  /** With `shepherd`: a TUI member's `done` event carries the GSD rules' suggestion. */
  gsd?: boolean;
  /** With `gsd`: the bridge acts on the suggestion itself, on the golden path (`src/gsd/golden.ts`). */
  golden?: boolean;
  /** With `golden`: the triage backend that may veto an answer (`src/gsd/triage.ts`). */
  triage?: string;
}

/**
 * The environment the swarm MCP server needs; Codex passes the child nothing else. Every
 * variable the server's code reads belongs here: the remotes file its `remotes` and
 * `delegate` tools read, and the origin name by which it knows a shepherd's label on another
 * machine's terminal, as the bridge that wrote the label does.
 */
const MCP_ENV_KEYS = [
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "HC_SCOPE",
  "PATH",
  "HOME",
  "HERDR_SWARM_CONFIG",
  "HERDR_SWARM_REMOTES",
  "HERDR_SWARM_ORIGIN",
  "XDG_CONFIG_HOME",
];

/**
 * The `session/new` entry that starts `herdr-swarm mcp` from this same program.
 * `toolTimeoutSeconds` (the registry's `mcpToolTimeout`) tells the server how
 * long the agent lets a tool call run, so its `wait` answers before that.
 * `shepherd` gives the server its shepherd mode (`HERDR_SWARM_SHEPHERD=1`),
 * `gsd` the lines about the GSD rules' suggestions (`HERDR_SWARM_GSD=1`),
 * `golden` those about golden mode (`HERDR_SWARM_GOLDEN=1`). `supervise`
 * says the shepherd itself runs in `parent` mode (`HERDR_SWARM_SUPERVISE=1`),
 * so the agents it spawns default to `parent` too; a `bypass` shepherd's
 * default to `bypass`.
 */
export function swarmMcpServer(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  toolTimeoutSeconds?: number,
  shepherd = false,
  gsd = false,
  golden = false,
  supervise = false,
): McpServerStdio {
  const vars: { name: string; value: string }[] = [];
  for (const name of MCP_ENV_KEYS) {
    const value = env[name];
    if (value !== undefined && value !== "") vars.push({ name, value });
  }
  vars.push({ name: "HERDR_SWARM_PARENT_PORT", value: String(port) });
  if (toolTimeoutSeconds !== undefined && toolTimeoutSeconds > 0) {
    vars.push({ name: "HERDR_SWARM_TOOL_TIMEOUT", value: String(toolTimeoutSeconds) });
  }
  if (shepherd) vars.push({ name: "HERDR_SWARM_SHEPHERD", value: "1" });
  if (shepherd && supervise) vars.push({ name: "HERDR_SWARM_SUPERVISE", value: "1" });
  if (shepherd && gsd) vars.push({ name: "HERDR_SWARM_GSD", value: "1" });
  if (shepherd && gsd && golden) vars.push({ name: "HERDR_SWARM_GOLDEN", value: "1" });
  return {
    name: "herdr-swarm",
    command: process.execPath,
    args: [path.resolve(process.argv[1] ?? ""), "mcp"],
    env: vars,
  };
}

export const PROTOCOL_VERSION_BRIDGE = "1";

interface QueuedTurn {
  turn: number;
  text: string;
  blocks: ContentBlock[];
  source: TurnSource;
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
/**
 * `--golden`: one suggestion and the acts on it (a router of up to 20 s, then
 * `/clear` and a command, or a menu of several questions, a key at a time).
 */
const GOLDEN_TIMEOUT_MS = 180_000;
/** What a shepherd reports after `shepherd.stop`, until its next turn starts. */
const STOPPED: Status = { state: "idle", msg: "stopped" };
const STDERR_CAP = 64 * 1024;
/**
 * How long a turn the agent runs by itself (`source: "agent"`) may be quiet, with no tool
 * call or permission request of its own open, before the bridge ends it. An agent that ends
 * one with a `usage_update` that carries `cost`, as Claude's adapter does, ends it sooner.
 */
const AGENT_TURN_QUIET_MS = 30_000;
/** Trailing chunks still buffered in the pipe after cancelling an agent turn are drained, not made a new turn. */
const AGENT_TURN_DRAIN_MS = 500;
/** The ACP statuses of a tool call still at work; one with no status is pending. */
const OPEN_TOOL_STATUS = new Set(["pending", "in_progress"]);

/** One `herdr-swarm run` process: an ACP client for one agent plus the control socket. */
export class Bridge {
  private readonly entry: AgentEntry;
  private readonly app: string;
  /** `--triage`: the backend golden mode asks before it answers. */
  private readonly triage: TriageBackend | null = null;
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
  private replaying = false;
  private replayUser = false;
  private replayStore: StateStore | null = null;
  private postLoadUpdates: Array<{ update: SessionUpdate; sessionId: string }> | null = null;
  private releaseResumeLock: (() => void) | undefined;
  private port = 0;

  private queue: QueuedTurn[] = [];
  private nextTurn = 1;
  private running: QueuedTurn | null = null;
  /** A shepherd's rules went out with its first prompt. */
  private rulesSent = false;
  private pending = new Map<string, PendingPermission>();
  /** The keyboard's line editor, on a real terminal. */
  private editor: LineEditor | null = null;
  private nextRequestId = 1;
  private closing = false;
  private atLineStart = true;
  /**
   * The terminal is a real one: agent text is styled and wrapped
   * (`render.ts`) and an idle bridge shows a prompt mark. Off for a pipe,
   * with `NO_COLOR`, and with `HERDR_SWARM_PLAIN=1`: the plain transcript.
   */
  private readonly pretty =
    process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.HERDR_SWARM_PLAIN !== "1";
  private readonly md = new MarkdownStream(() => (process.stdout.columns || 80) - 1);
  /** `pretty`: the prompt mark is the last thing on the screen. */
  private promptShown = false;
  /** Ends a turn the agent runs by itself once it has been quiet (`armAgentTurnEnd`). */
  private agentTurnTimer: NodeJS.Timeout | null = null;
  /** `AGENT_TURN_QUIET_MS`, which tests shorten with `HERDR_SWARM_AGENT_QUIET_MS`. */
  private readonly agentTurnQuietMs =
    Number(process.env.HERDR_SWARM_AGENT_QUIET_MS) > 0
      ? Number(process.env.HERDR_SWARM_AGENT_QUIET_MS)
      : AGENT_TURN_QUIET_MS;
  /** A turn the agent runs by itself has printed none of its text yet. */
  private agentTurnFresh = false;
  /** Suppresses trailing pipe updates right after an agent-owned turn is cancelled. */
  private agentTurnDraining = false;
  private agentTurnDrainTimer: NodeJS.Timeout | null = null;
  /** stdin is a terminal in raw mode: the bridge echoes input itself, and gives the mode back at exit. */
  private rawInput = false;

  private readonly shepherd: boolean;
  private watcher: Watcher | null = null;
  /** Shepherd: events waiting for a turn, apart from the turn queue. */
  private buffer: ShepherdEvent[] = [];
  private nextEventId = 1;
  /** Shepherd: what the last turn's end reports once the subtree is quiet. */
  private endReport: Status | null = null;
  /** Shepherd: the standing report is `waiting on N agents`. */
  private waiting = false;
  private recheckQueued = false;
  /** Shepherd: `shepherd.stop` ran and no turn has started since. */
  private stopped = false;
  /** Shepherd: `shepherd.stop` requests still at work; the last one makes the report. */
  private stopping = 0;
  /** When the exit under way must be over. */
  private closeDeadline = 0;
  /** Shepherd: the adopted members being interrupted and released on the way out. */
  private cleanup: Promise<void> = Promise.resolve();

  private readonly opts: RunOptions;

  constructor(opts: RunOptions) {
    this.opts = opts;
    this.entry = resolveAgent(opts.agent);
    this.app = this.entry.name;
    this.terminalId = process.env.HC_TERMINAL_ID || null;
    this.shepherd = opts.shepherd === true;
    if (opts.gsd && !this.shepherd) throw new Error("--gsd needs --shepherd");
    if (opts.golden && !opts.gsd) throw new Error("--golden needs --gsd");
    if (opts.triage !== undefined && !opts.golden) throw new Error("--triage needs --golden");
    // A bad spec fails here, at start, not at the first menu.
    if (opts.triage !== undefined) this.triage = makeBackend(opts.triage, nodeRunner);
    if (this.shepherd && !this.terminalId) {
      throw new Error(
        "--shepherd needs a herdr-core terminal (HC_TERMINAL_ID is not set): " +
          "start it with `herdr-swarm spawn <agent> --shepherd` or under `hc run`",
      );
    }
    if (this.shepherd) {
      this.store.state.shepherd = { paused: false, members: [], pending: 0, events: [] };
    }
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
    this.line(
      `herdr-swarm ${VERSION} · ${this.app} · ${this.opts.cwd} · port ${this.port}`,
      STYLE.dim,
    );
    // hc pastes template bodies and `hc send` text as one bracketed block.
    this.raw(PASTE_ON);
    // Queue the task before the port label goes out: a parent that waits for the
    // label and then calls `wait` must never see an idle agent with nothing queued.
    if (this.opts.task) this.enqueue(this.opts.task, undefined, "task");
    await this.label({
      "herdr.swarm": "acp",
      "herdr.swarm.agent": this.app,
      "herdr.swarm.port": String(this.port),
      "herdr.swarm.permissions": this.opts.permissions,
      ...(this.shepherd ? { [ROLE_LABEL]: SHEPHERD_ROLE, [ORIGIN_LABEL]: originName() } : {}),
    });

    this.readStdin();

    try {
      await this.startAgent();
    } catch (err) {
      // An agent that died during startup closes the connection first; its exit
      // event carries the better reason and usually follows within a tick, so
      // give onAgentExit the same chance onConnectionClosed gives it.
      const child = this.child;
      // A child that never spawned (ENOENT) gets no exit event: nothing to wait for.
      if (child && child.pid !== undefined) {
        await settle(() => child.exitCode !== null || child.signalCode !== null, 500);
      }
      if (this.closing) return;
      const reason = `${errorMessage(err)}${this.stderrNote()}`;
      await this.fail(reason);
      return;
    }
    // A close or kill that arrived during startup is already ending the process
    // (it rejected the pending request, which startAgent may have swallowed): the
    // session must not be reported idle or pumped on the way out.
    if (this.closing) return;
    this.startWatcher();
    if (this.opts.resume) {
      // Replay is a completed historical snapshot, not an active prompt.
      this.server.broadcast("session.loaded", { state: this.snapshot() } satisfies SessionLoaded);
      const trailing = this.postLoadUpdates ?? [];
      this.postLoadUpdates = null;
      for (const item of trailing) this.onUpdate(item.update, item.sessionId);
    }
    if (!this.running) this.report({ state: "idle" });
    this.pump();
  }

  // ---- agent process and ACP session -------------------------------------

  private async startAgent(): Promise<void> {
    // The PATH the agent itself gets (the entry's `env` may set one), then the usual
    // install directories: under hc (and on a machine) the login-session PATH may not
    // reach the adapter.
    const env = { ...process.env, ...(this.entry.env ?? {}) };
    const command = findCommand(this.entry.command, env) ?? this.entry.command;
    const child = spawn(command, this.entry.args ?? [], {
      cwd: this.opts.cwd,
      env,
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

    const sessionParams = {
      cwd: this.opts.cwd,
      mcpServers: this.swarmToolsEnabled()
        ? [
            swarmMcpServer(
              this.port,
              process.env,
              this.entry.mcpToolTimeout,
              this.shepherd,
              this.opts.gsd === true,
              this.opts.golden === true,
              this.opts.permissions === "parent",
            ),
          ]
        : [],
    };
    let session: NewSessionResponse | import("@agentclientprotocol/sdk").LoadSessionResponse;
    let sessionId: string;
    let replayed: StateStore | null = null;
    if (this.opts.resume) {
      if (!init.agentCapabilities?.loadSession)
        throw new Error(
          `${this.app} does not advertise ACP session/load; cannot resume with history`,
        );
      if (
        this.opts.additionalDirectories?.length &&
        !init.agentCapabilities.sessionCapabilities?.additionalDirectories
      )
        throw new Error("The agent cannot restore the session's additional directories");
      replayed = new StateStore();
      this.replayStore = replayed;
      this.replayUser = false;
      this.replaying = true;
      try {
        session =
          (await withTimeout(
            conn.agent.request(methods.agent.session.load, {
              ...sessionParams,
              sessionId: this.opts.resume,
              ...(this.opts.additionalDirectories?.length
                ? { additionalDirectories: this.opts.additionalDirectories }
                : {}),
            }),
            120_000,
          )) ?? {};
        this.postLoadUpdates = [];
      } finally {
        this.replaying = false;
        this.replayStore = null;
      }
      if (replayed.state.config.length) this.store.state.config = replayed.state.config;
      if (replayed.state.modes.available.length || replayed.state.modes.current) {
        this.store.state.modes = replayed.state.modes;
      }
      sessionId = this.opts.resume;
    } else {
      session = await conn.agent.request(methods.agent.session.new, sessionParams);
      sessionId = (session as NewSessionResponse).sessionId;
    }
    if (session.modes) {
      this.store.state.modes = {
        available: session.modes.availableModes,
        current: session.modes.currentModeId,
      };
    }
    if (session.configOptions != null || !this.opts.resume)
      this.store.setConfig(session.configOptions);
    // Some agents list their models as ACP session models instead of a config option (Hermes).
    const models = (session as { models?: unknown }).models;
    if (isSessionModels(models)) this.store.setSessionModels(models);
    if (!this.opts.resume || this.store.state.config.length > 0) {
      try {
        // What this agent offers, for callers that choose before a session exists.
        writeAgentCache(this.app, init.agentInfo?.version ?? null, this.store.state.config);
      } catch {
        /* the record is a convenience: the session does not depend on it */
      }
    }
    await this.label({ "herdr.swarm.session": sessionId });

    // The model first: the efforts an agent offers can depend on it.
    await this.startOption(sessionId, "model", this.opts.model);
    await this.startOption(sessionId, "effort", this.opts.effort);

    const wanted =
      this.opts.mode ?? (this.opts.permissions === "bypass" ? this.entry.bypassMode : undefined);
    if (wanted) {
      const listed = this.store.state.modes.available.some((m) => m.id === wanted);
      if (listed || this.opts.mode) {
        try {
          await conn.agent.request(methods.agent.session.setMode, {
            sessionId,
            modeId: wanted,
          });
          this.store.setMode(wanted);
        } catch (err) {
          this.stderr.append(`herdr-swarm: session/set_mode ${wanted} failed: ${String(err)}\n`);
        }
      }
    }
    if (replayed) {
      this.store.state.turn = replayed.state.turn;
      this.store.state.transcript = replayed.state.transcript;
      this.store.state.toolCalls = replayed.state.toolCalls;
      this.store.state.plan = replayed.state.plan;
      if (replayed.state.commands.length) this.store.state.commands = replayed.state.commands;
      this.nextTurn = this.store.state.turn + 1;
      // Tasks and PTY input queued before loading finished belong after the replay.
      for (const queued of this.queue) queued.turn = this.nextTurn++;
    }
    // Publish the session only now, so a `hello` never sees it before its mode is set.
    this.sessionId = sessionId;
    this.store.state.sessionId = sessionId;
  }

  /**
   * `--model` or `--effort`: set the option before the session is published.
   * A value the agent does not offer, or a request it refuses, leaves the
   * agent on its default; the start goes on.
   */
  private async startOption(
    sessionId: string,
    key: "model" | "effort",
    value: string | undefined,
  ): Promise<void> {
    if (value === undefined) return;
    const option = findConfigOption(this.store.state.config, key);
    let problem: string;
    if (option && option === this.store.sessionModels) {
      const { modelId, listed } = resolveSessionModel(option, value);
      try {
        await this.setConfigOption(sessionId, option, modelId);
        if (!listed) {
          this.line(
            `herdr-swarm: --${key} ${value}: not in ${this.app}'s list; asked for it anyway`,
            STYLE.dim,
          );
        }
        return;
      } catch (err) {
        problem = `session/set_model ${modelId} failed: ${String(err)}`;
      }
    } else if (!option || option.type !== "select") {
      problem = `${this.app} offers no ${key} option`;
    } else if (!option.options.some((v) => v.value === value)) {
      const offered = option.options.map((v) => v.value).join(", ");
      problem = `${this.app} does not offer it (offered: ${offered})`;
    } else {
      try {
        await this.setConfigOption(sessionId, option, value);
        return;
      } catch (err) {
        problem = `session/set_config_option ${option.id} failed: ${String(err)}`;
      }
    }
    this.stderr.append(`herdr-swarm: --${key} ${value}: ${problem}\n`);
    this.line(`herdr-swarm: --${key} ${value} not set: ${problem}`);
  }

  /** Send `session/set_config_option` and take the agent's answer, the full list, as the new config. */
  private async setConfigOption(
    sessionId: string,
    option: ConfigOption,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    if (option === this.store.sessionModels && typeof value === "string") {
      // ACP's session models: `session/set_model`, which the SDK lists but does not type.
      await this.conn!.agent.request("session/set_model", { sessionId, modelId: value });
      this.store.setSessionModel(value);
      this.server.broadcast("config", { config: this.store.state.config });
      return this.store.state.config;
    }
    const res = await this.conn!.agent.request(
      methods.agent.session.setConfigOption,
      typeof value === "boolean"
        ? { sessionId, configId: option.id, type: "boolean", value }
        : { sessionId, configId: option.id, value },
    );
    this.store.setConfig(res.configOptions);
    this.server.broadcast("config", { config: this.store.state.config });
    return this.store.state.config;
  }

  private onUpdate(update: SessionUpdate, sessionId: string): void {
    if (this.replaying) {
      const target = this.replayStore ?? this.store;
      if (sessionId !== this.opts.resume) return;
      if (update.sessionUpdate === "user_message_chunk") {
        if (!this.replayUser) target.state.turn++;
        this.replayUser = true;
      } else if (
        ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(
          update.sessionUpdate,
        )
      ) {
        if (target.state.turn === 0) target.state.turn = 1;
        this.replayUser = false;
      }
      target.apply(update, target.state.turn);
      return;
    }
    if (this.postLoadUpdates !== null) {
      if (sessionId === this.opts.resume) this.postLoadUpdates.push({ update, sessionId });
      return;
    }
    if (this.agentTurnDraining && !this.running) {
      if (update.sessionUpdate === "usage_update" && update.cost) {
        this.clearAgentTurnDrain();
      } else if (this.startsWork(update) || update.sessionUpdate === "tool_call_update") {
        this.armAgentTurnDrain();
        return;
      }
    }
    // The agent at work with no turn running: Claude Code goes on by itself when a background
    // task it started ends, and its adapter streams that outside any prompt. It is a turn of
    // the agent's own, so the status, the transcript and a shepherd's events show it.
    if (
      !this.running &&
      !this.closing &&
      this.stopping === 0 &&
      this.sessionId &&
      this.startsWork(update)
    ) {
      this.beginAgentTurn();
    }
    const turn = this.running?.turn ?? this.store.state.turn;
    // Either update can change the config: a mode change moves the `mode` option.
    const tracked =
      update.sessionUpdate === "config_option_update" ||
      update.sessionUpdate === "current_mode_update";
    const before = tracked ? JSON.stringify(this.store.state.config) : "";
    const printed = this.store.apply(update, turn);
    this.server.broadcast("update", { sessionId, update });
    if (tracked && JSON.stringify(this.store.state.config) !== before) {
      this.server.broadcast("config", { config: this.store.state.config });
    }
    if (printed !== null) {
      if (update.sessionUpdate === "agent_message_chunk") {
        // The first text of a turn of its own starts a line: a space that would join it to
        // text before it goes.
        const fresh = this.running?.source === "agent" && this.agentTurnFresh;
        this.agentTurnFresh &&= !fresh;
        this.say(fresh ? printed.trimStart() : printed);
      } else this.line(printed, STYLE.dim);
    }
    if (this.running?.source !== "agent") return;
    // Claude's adapter ends a model cycle, its own ones too, with the usage that has a cost.
    if (
      update.sessionUpdate === "usage_update" &&
      update.cost &&
      !this.agentTurnBusy(this.running.turn)
    ) {
      this.endAgentTurn("end_turn");
    } else this.armAgentTurnEnd();
  }

  /**
   * An update that says the agent is at work: text, thought, a plan, or a tool call not seen
   * before. Not the updates that come between turns: usage, commands, modes, config, session
   * info, or a tool call of an earlier turn finishing in the background.
   */
  private startsWork(update: SessionUpdate): boolean {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return blockText(update.content) !== "";
      case "plan":
        return true;
      case "tool_call":
        return !(update.toolCallId in this.store.state.toolCalls);
      default:
        return false;
    }
  }

  private agentTurnBusy(turn: number): boolean {
    return (
      this.pending.size > 0 ||
      Object.values(this.store.state.toolCalls).some(
        (c) => c.turn === turn && OPEN_TOOL_STATUS.has(c.status ?? "pending"),
      )
    );
  }

  private armAgentTurnDrain(): void {
    this.agentTurnDraining = true;
    if (this.agentTurnDrainTimer) clearTimeout(this.agentTurnDrainTimer);
    this.agentTurnDrainTimer = setTimeout(() => {
      this.agentTurnDrainTimer = null;
      this.agentTurnDraining = false;
    }, AGENT_TURN_DRAIN_MS);
    this.agentTurnDrainTimer.unref();
  }

  private clearAgentTurnDrain(): void {
    this.agentTurnDraining = false;
    if (this.agentTurnDrainTimer) clearTimeout(this.agentTurnDrainTimer);
    this.agentTurnDrainTimer = null;
  }

  /** A turn of the agent's own begins, with no prompt: `source: "agent"`. */
  private beginAgentTurn(): void {
    this.agentTurnFresh = true;
    this.beginTurn({ turn: this.nextTurn++, text: "", blocks: [], source: "agent" });
    this.armAgentTurnEnd();
  }

  /** (Re)start the wait for a turn of the agent's own to fall quiet. */
  private armAgentTurnEnd(): void {
    if (this.agentTurnTimer) clearTimeout(this.agentTurnTimer);
    this.agentTurnTimer = setTimeout(() => {
      this.agentTurnTimer = null;
      const running = this.running;
      if (running?.source !== "agent" || this.closing) return;
      // Still at work while a tool call of its own runs or it waits on a permission.
      if (this.agentTurnBusy(running.turn)) this.armAgentTurnEnd();
      else this.endAgentTurn("end_turn");
    }, this.agentTurnQuietMs);
    this.agentTurnTimer.unref();
  }

  private endAgentTurn(stopReason: string): void {
    const running = this.running;
    if (running?.source !== "agent") return;
    if (this.agentTurnTimer) clearTimeout(this.agentTurnTimer);
    this.agentTurnTimer = null;
    this.endTurn(running, stopReason);
  }

  private async onPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<{ outcome: RequestPermissionOutcome }> {
    if (this.replaying) return { outcome: { outcome: "cancelled" } };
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
      const title = permissionTitle(params.toolCall);
      this.line(`[permission] ${title} (request ${requestId})`);
      this.reportHeld();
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
    if (!this.running || this.closing) return true;
    // Still blocked on another request: the status names that one, not the one answered.
    if (this.pending.size === 0) this.report({ state: "working" });
    else this.reportHeld();
    return true;
  }

  /**
   * Blocked on the oldest request held, with how many more: the message changes whenever the
   * set does, so a watcher that compares messages hears of a second request with the same title.
   */
  private reportHeld(): void {
    const held = this.store.state.pendingPermissions;
    const first = held[0];
    if (!first) return;
    const more = held.length > 1 ? ` (+${held.length - 1} more)` : "";
    this.report({
      state: "blocked",
      kind: "permission",
      msg: permissionTitle(first.toolCall) + more,
    });
  }

  private cancelPending(): void {
    for (const id of [...this.pending.keys()]) this.answer(id, null);
  }

  // ---- turns --------------------------------------------------------------

  private enqueue(
    text: string,
    images: PromptParams["images"] | undefined,
    source: Exclude<TurnSource, "event">,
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
    // Prompts first: events are delivered only once nothing is queued.
    const next = this.queue.shift() ?? this.flushEvents();
    if (!next) {
      this.showPrompt();
      return;
    }
    this.setQueued();
    void this.runTurn(next);
  }

  /**
   * A shepherd's first prompt, whatever its source, starts with its rules:
   * the MCP server's instructions do not reach every agent. The transcript
   * and the clients see the prompt as it was given.
   */
  private withRules(blocks: ContentBlock[]): ContentBlock[] {
    if (!this.shepherd || this.rulesSent) return blocks;
    this.rulesSent = true;
    return [
      {
        type: "text",
        text: `${shepherdRules(this.opts.gsd === true, this.opts.golden === true)}\n\n`,
      },
      ...blocks,
    ];
  }

  private async runTurn(turn: QueuedTurn): Promise<void> {
    this.beginTurn(turn);
    let stopReason: string;
    try {
      const res = await this.conn!.agent.request(methods.agent.session.prompt, {
        sessionId: this.sessionId!,
        prompt: this.withRules(turn.blocks),
      });
      stopReason = res.stopReason;
    } catch (err) {
      stopReason = "error";
      this.store.state.error = errorMessage(err);
    }
    this.endTurn(turn, stopReason);
  }

  /** A turn starts: a prompt's, or one the agent runs by itself (`source: "agent"`). */
  private beginTurn(turn: QueuedTurn): void {
    if (turn.source !== "agent") this.clearAgentTurnDrain();
    this.running = turn;
    this.store.state.turn = turn.turn;
    this.store.state.running = true;
    this.store.state.error = null;
    this.waiting = false;
    this.stopped = false;
    this.store.addUserTurn(turn.turn, turn.text, turn.source);
    if (turn.source === "agent") this.line(AGENT_TURN_LINE, STYLE.dim);
    else if (turn.source !== "stdin") this.line(`> ${turn.text}`, STYLE.dim);
    else this.typed();
    this.report({ state: "working" });
    this.server.broadcast("turn.start", {
      turn: turn.turn,
      text: turn.text,
      source: turn.source,
    });
  }

  private endTurn(turn: QueuedTurn, stopReason: string): void {
    this.cancelPending();
    this.running = null;
    this.store.state.running = false;
    this.store.state.lastStopReason = stopReason;
    this.server.broadcast("turn.end", { turn: turn.turn, stopReason });
    if (this.pretty) {
      // The prompt mark that follows says the turn is over; only another ending is spelled out.
      this.line(stopReason === "end_turn" ? "" : `-- ${stopReason} --`, STYLE.dim);
    } else {
      if (!this.atLineStart) this.out("\n");
      this.out(`\n-- ${stopReason} --\n`);
    }

    if (this.closing) return;
    const failed = stopReason === "error";
    const msg = stopReason === "end_turn" || stopReason === "cancelled" ? undefined : stopReason;
    const end: Status = failed
      ? { state: "error", msg: this.store.state.error ?? "prompt failed" }
      : msg
        ? { state: "done", msg }
        : { state: "done" };
    if (this.queue.length > 0) {
      if (failed) this.report(end);
    } else if (this.stopped) {
      // The turn `shepherd.stop` cancelled: a stop still at work reports when it is through.
      if (this.stopping === 0) this.report(STOPPED);
    } else if (this.shepherd) this.reportShepherdTurnEnd(end);
    else this.report(end);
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
    // A turn of the agent's own has no prompt whose answer would end it; drain any chunks already in flight.
    if (this.running?.source === "agent") {
      this.armAgentTurnDrain();
      this.endAgentTurn("cancelled");
    }
    this.cancelPending();
  }

  // ---- shepherd -----------------------------------------------------------

  /** Follow the members once the session accepts prompts. */
  private startWatcher(): void {
    if (!this.shepherd || !this.terminalId) return;
    const caps = new Caps();
    this.watcher = new Watcher(this.terminalId, {
      onEvent: (event) => this.onSwarmEvent(event),
      onMembers: (members) => this.onMembers(members),
      ...(this.opts.gsd ? { gsd: this.gsdAdvisor(caps) } : {}),
    });
    this.watcher.start();
  }

  /** `--gsd`: the rules' suggestion; with `--golden` they act on it too. */
  private gsdAdvisor(caps: Caps): GsdAdvisor {
    if (!this.opts.golden) {
      return { caps, next: (info, screenText) => nextFor(info, { screenText, caps }) };
    }
    const golden = new Golden({
      caps,
      acts: liveGoldenActs(),
      // Stop pauses; a closing bridge releases its adopted members: no key goes in after either.
      halted: () => this.closing || this.store.state.shepherd?.paused === true,
      closing: () => this.closing,
      self: this.terminalId,
      // Tests shorten the S2 re-check's poll; nothing else sets it.
      ...(Number(process.env.HERDR_SWARM_RECHECK_MS) > 0
        ? { recheckPollMs: Number(process.env.HERDR_SWARM_RECHECK_MS) }
        : {}),
      ...(this.triage ? { triage: this.triage } : {}),
    });
    return {
      caps,
      blocked: true,
      timeoutMs: GOLDEN_TIMEOUT_MS,
      next: (info, screenText, signal) => golden.next(info, screenText, signal),
      forget: (terminal) => golden.forget(terminal),
      attach: (note) => golden.attach(note),
    };
  }

  /**
   * Buffered events that need the agent. A handled one (`SwarmEvent.handled`)
   * is a note: it waits in the buffer for one of these and goes with it.
   */
  private due(): boolean {
    return this.buffer.some((event) => !event.handled);
  }

  /** An event goes into the buffer, never the turn queue; a flush takes the whole buffer. */
  private onSwarmEvent(event: SwarmEvent): void {
    const shepherd = this.store.state.shepherd;
    if (!shepherd || this.closing) return;
    const { type, at, terminal, name, agent, kind, via, ...details } = event;
    const entry: ShepherdEvent = {
      id: this.nextEventId++,
      at,
      type,
      terminal,
      name,
      agent,
      kind,
      via,
      batch: null,
      ...details,
    };
    this.buffer.push(entry);
    shepherd.events.push(entry);
    if (shepherd.events.length > SHEPHERD_EVENTS_CAP) {
      shepherd.events.splice(0, shepherd.events.length - SHEPHERD_EVENTS_CAP);
    }
    shepherd.pending = this.buffer.length;
    this.server.broadcast("shepherd.event", { event: entry });
    this.pump();
    this.queueRecheck();
  }

  private onMembers(members: Member[]): void {
    const shepherd = this.store.state.shepherd;
    if (!shepherd || this.closing) return;
    shepherd.members = members;
    this.server.broadcast("shepherd.members", { members });
    this.queueRecheck();
  }

  /** Every buffered event as one turn, when delivery is not paused. */
  private flushEvents(): QueuedTurn | undefined {
    const shepherd = this.store.state.shepherd;
    if (!shepherd || shepherd.paused || !this.due()) return undefined;
    const events = this.buffer;
    this.buffer = [];
    const turn = this.nextTurn++;
    for (const event of events) event.batch = turn;
    shepherd.pending = 0;
    const text = formatEventPrompt(events);
    return { turn, text, blocks: [{ type: "text", text }], source: "event" };
  }

  /** No member works, and no event is buffered or on its way. */
  private quiet(): boolean {
    if (this.due()) return false;
    return !this.watcher || (this.watcher.working() === 0 && !this.watcher.settling());
  }

  private waitingStatus(): Status {
    const n = this.watcher?.working() ?? 0;
    return { state: "working", msg: n === 1 ? "waiting on 1 agent" : `waiting on ${n} agents` };
  }

  /**
   * A shepherd's turn ended with nothing queued: `end` (what a plain bridge
   * reports) goes out only when the subtree is quiet; until then the report
   * is `working`, `waiting on N agents`.
   */
  private reportShepherdTurnEnd(end: Status): void {
    this.endReport = end;
    if (this.due() && !this.store.state.shepherd?.paused) {
      // Events to deliver: the flush that follows starts a turn, which reports
      // `working`. A failure is said first, as it is with prompts queued behind it.
      if (end.state === "error") this.report(end);
      return;
    }
    if (this.quiet()) this.report(end);
    else {
      this.waiting = true;
      this.report(this.waitingStatus());
    }
  }

  /**
   * Look at the waiting report again, after the watcher's current step: it
   * announces a member list before the event that belongs to it, and a
   * subtree is not quiet in between.
   */
  private queueRecheck(): void {
    if (this.recheckQueued) return;
    this.recheckQueued = true;
    queueMicrotask(() => {
      this.recheckQueued = false;
      this.recheckWaiting();
    });
  }

  /** While waiting: a new N, or the last turn's report once the subtree is quiet. */
  private recheckWaiting(): void {
    if (!this.waiting || this.running || this.closing || this.queue.length > 0) return;
    if (this.quiet()) {
      this.waiting = false;
      this.report(this.endReport ?? { state: "done" });
      return;
    }
    // An event on its way starts a turn: the count it leaves behind is not worth a report.
    if (this.watcher?.settling()) return;
    const status = this.waitingStatus();
    if (status.msg !== this.store.state.status.msg) this.report(status);
  }

  /** Hold or restart the delivery of events; resuming lets the buffer flush. */
  private setPaused(paused: boolean): void {
    const shepherd = this.store.state.shepherd;
    if (!shepherd || shepherd.paused === paused) return;
    shepherd.paused = paused;
    this.server.broadcast("shepherd.paused", { paused });
    if (!paused) this.pump();
  }

  /**
   * The soft killswitch: pause, cancel the turn and the queue, clear the
   * buffer, interrupt every member, report `idle`, `stopped`. Nothing ends.
   */
  private async stop(): Promise<InterruptResult> {
    this.stopping++;
    try {
      this.stopped = true;
      this.setPaused(true);
      try {
        await this.cancel();
      } catch {
        /* an agent that cannot be told must not keep the members from being stopped */
      }
      this.waiting = false;
      this.endReport = null;
      for (const event of this.buffer) event.dropped = true;
      this.buffer = [];
      const shepherd = this.store.state.shepherd;
      if (shepherd) shepherd.pending = 0;
      return this.watcher ? await this.watcher.interruptAll() : { interrupted: [], failed: [] };
    } finally {
      this.stopping--;
      // A turn still running is the cancelled one, whose end makes this report;
      // a turn started since (a prompt runs while stopped) has taken it over, and
      // of several stops at work the last one reports.
      if (this.stopping === 0 && this.stopped && !this.running && !this.closing) {
        this.report(STOPPED);
      }
    }
  }

  /**
   * On the way out: adopted members are not hc children, so nothing else ends
   * or frees them. The role label goes too: a terminal that outlives its
   * bridge (a shell that ran it) is no shepherd any more.
   */
  private async leave(): Promise<void> {
    const clear: Record<string, string> = {};
    if (this.sessionId) clear["herdr.swarm.session"] = "";
    if (this.shepherd) {
      clear[ROLE_LABEL] = "";
      clear[ORIGIN_LABEL] = "";
    }
    const watcher = this.watcher;
    // Both take their list of members now, so the release does not hide them from the interrupt.
    await Promise.allSettled([
      ...(this.shepherd ? [watcher?.interruptAll("adopted"), watcher?.releaseAll(true)] : []),
      ...(Object.keys(clear).length ? [this.label(clear)] : []),
    ]);
  }

  /** Every exit path starts here: no more turns or events, and the cleanup that must fit the budget. */
  private beginClose(): void {
    this.closing = true;
    this.closeDeadline = Date.now() + CLOSE_GRACE_MS;
    this.cleanup = this.leave();
  }

  // ---- control socket -----------------------------------------------------

  private async handle(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "hello":
        return { bridge: this.bridgeInfo(), state: this.snapshot() };
      case "state":
        return this.snapshot();
      case "ping":
        return null;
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
        this.setModeState(p.modeId);
        return null;
      }
      case "config.set": {
        this.requireSession();
        if (typeof p.id !== "string" || p.id === "") {
          throw new RpcError(ERR.invalidParams, "id required");
        }
        const option = this.store.state.config.find((o) => o.id === p.id);
        if (!option) {
          const known = this.store.state.config.map((o) => o.id).join(", ") || "none";
          throw new RpcError(ERR.invalidParams, `unknown option: ${p.id} (known: ${known})`);
        }
        let value: unknown = p.value;
        if (option === this.store.sessionModels && typeof value === "string" && value !== "") {
          // Session models: a listed id, a bare id under its provider, or an id the list leaves out.
          value = resolveSessionModel(option, value).modelId;
        } else if (option.type === "boolean") {
          if (typeof value !== "boolean") {
            throw new RpcError(ERR.invalidParams, `${option.id} takes true or false`);
          }
        } else if (typeof value !== "string" || !option.options.some((v) => v.value === value)) {
          const offered = option.options.map((v) => v.value).join(", ");
          throw new RpcError(
            ERR.invalidParams,
            `unknown value for ${option.id}: ${String(value)} (offered: ${offered})`,
          );
        }
        const config = await this.setConfigOption(
          this.sessionId!,
          option,
          value as string | boolean,
        );
        if (option.category === "mode" && typeof value === "string") {
          this.store.state.modes.current = value;
        }
        return { config };
      }
      case "close":
        setImmediate(() => void this.close("close requested"));
        return null;
      case "kill":
        setImmediate(() => void this.kill("kill requested"));
        return null;
      case "shepherd.pause":
      case "shepherd.resume":
        this.requireShepherd();
        this.setPaused(method === "shepherd.pause");
        return null;
      case "shepherd.stop":
        this.requireShepherd();
        this.requireSession();
        return this.stop();
      case "shepherd.adopt": {
        const watcher = this.requireWatcher();
        const terminal = terminalParam(p);
        try {
          return await watcher.adopt(terminal);
        } catch (err) {
          if (err instanceof AdoptRefused) throw new RpcError(ERR.invalidParams, err.message);
          throw err;
        }
      }
      case "shepherd.release": {
        const watcher = this.requireWatcher();
        await watcher.release(terminalParam(p));
        return null;
      }
      default:
        throw new RpcError(ERR.methodNotFound, `unknown method: ${method}`);
    }
  }

  /** A mode set by request: the state, and `config` when the `mode` option moved with it. */
  private setModeState(modeId: string): void {
    const before = JSON.stringify(this.store.state.config);
    this.store.setMode(modeId);
    if (JSON.stringify(this.store.state.config) !== before) {
      this.server.broadcast("config", { config: this.store.state.config });
    }
  }

  private requireSession(): void {
    if (!this.sessionId || this.closing) throw new RpcError(ERR.noSession, "no_session");
  }

  private requireShepherd(): void {
    if (!this.shepherd) throw new RpcError(ERR.invalidParams, "not a shepherd");
  }

  /** The watcher, which exists once the session accepts prompts. */
  private requireWatcher(): Watcher {
    this.requireShepherd();
    this.requireSession();
    if (!this.watcher) throw new RpcError(ERR.noSession, "no_session");
    return this.watcher;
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
      shepherd: this.shepherd,
      // A shepherd's modes, for the console and Shepherd.app: a golden one types into members.
      gsd: this.opts.gsd === true,
      golden: this.opts.golden === true,
      triage: this.opts.triage ? specSummary(this.opts.triage) : null,
    };
  }

  private snapshot(): ReturnType<StateStore["snapshot"]> {
    this.store.state.queued = this.queue.length;
    this.store.state.running = this.running !== null;
    return this.store.snapshot();
  }

  // ---- PTY ----------------------------------------------------------------

  /** Off with `--no-swarm-tools`, a registry entry `mcp: false`, or `HERDR_SWARM_NO_MCP=1`. */
  private swarmToolsEnabled(): boolean {
    if (this.opts.swarmTools === false) return false;
    if (this.entry.mcp === false) return false;
    return process.env.HERDR_SWARM_NO_MCP !== "1";
  }

  private readStdin(): void {
    const reader = new PromptReader((text) => {
      if (!this.closing) this.enqueue(text, undefined, "stdin");
    });
    // On a real terminal the bridge echoes what is typed itself (raw mode): the tty would
    // print a paste's marks, `^[[200~`, around every prompt hc sends.
    if (this.pretty && process.stdin.isTTY) {
      const editor = (this.editor = new LineEditor());
      process.stdin.setRawMode(true);
      this.rawInput = true;
      process.stdin.on("data", (chunk: Buffer) => {
        const { echo, cooked, interrupt } = editor.feed(chunk);
        if (echo && !this.closing && process.stdout.writable) process.stdout.write(echo);
        // Enter on an empty prompt sends nothing: the mark is drawn again on the new line.
        if (this.promptShown && /^\n+$/.test(cooked)) {
          this.promptShown = false;
          this.atLineStart = true;
          this.showPrompt();
        }
        if (cooked) reader.feed(cooked);
        if (interrupt) void this.close("SIGINT");
      });
    } else {
      process.stdin.on("data", (chunk: Buffer) => reader.feed(chunk));
    }
    process.stdin.on("end", () => reader.end());
    process.stdin.on("error", () => {
      /* stdin gone; the socket still works */
    });
  }

  /** Write a terminal control sequence to the PTY unchanged. */
  private raw(seq: string): void {
    if (process.stdout.writable) process.stdout.write(seq);
  }

  /** Write agent-supplied text to the PTY with control characters removed, so an agent
   *  cannot forge OSC 7501 reports or move the cursor. Newlines and tabs stay. */
  private out(raw: string): void {
    const text = ptySafe(raw);
    if (text === "" || !process.stdout.writable) return;
    this.endAgentText();
    process.stdout.write(text);
    this.atLineStart = text.endsWith("\n");
  }

  /**
   * Print one line, starting on a fresh line. `style` (SGR codes) applies
   * on a real terminal only, and is the bridge's own: the text is stripped
   * of control characters first.
   */
  private line(text: string, style?: string): void {
    if (!this.pretty || !style) {
      if (!this.atLineStart) this.out("\n");
      this.out(`${text}\n`);
      return;
    }
    if (!process.stdout.writable) return;
    this.endAgentText();
    const safe = ptySafe(text);
    process.stdout.write(`${this.atLineStart ? "" : "\n"}${safe ? styled(style, safe) : ""}\n`);
    this.atLineStart = true;
  }

  /** A chunk of the agent's reply: as it is, or on a real terminal styled and wrapped. */
  private say(raw: string): void {
    if (!this.pretty) {
      this.out(raw);
      return;
    }
    if (!process.stdout.writable) return;
    this.clearPrompt();
    const text = this.md.push(ptySafe(raw));
    if (text) process.stdout.write(text);
    this.atLineStart = this.md.atLineStart;
  }

  /** `pretty`: what the markdown stream held back goes out, before anything that is not agent text. */
  private endAgentText(): void {
    if (!this.pretty) return;
    this.clearPrompt();
    const text = this.md.end();
    if (text) {
      process.stdout.write(text);
      this.atLineStart = this.md.atLineStart;
    }
    this.md.restart();
  }

  /** `pretty`, idle: a prompt mark, so what is typed or sent reads as a prompt. */
  private showPrompt(): void {
    if (!this.pretty || this.promptShown || this.closing || !process.stdout.writable) return;
    this.endAgentText();
    // With what was typed before a turn's output took the line: it is still the line under way.
    const draft = this.editor?.text ?? "";
    process.stdout.write(`${this.atLineStart ? "" : "\n"}${styled(STYLE.prompt, "❯")} ${draft}`);
    this.promptShown = true;
    this.atLineStart = false;
  }

  /** Output is about to follow the prompt mark: the mark goes. */
  private clearPrompt(): void {
    if (!this.promptShown) return;
    this.promptShown = false;
    process.stdout.write(ERASE_LINE);
    this.atLineStart = true;
  }

  /** A prompt came from the keyboard: it was echoed after the mark, and its Enter ended the line. */
  private typed(): void {
    this.promptShown = false;
    this.atLineStart = true;
  }

  private report(status: Status): void {
    this.store.state.status = status;
    if (process.stdout.writable) process.stdout.write(oscReport(status, this.app));
    this.server.broadcast("status", status);
  }

  // ---- lifecycle ----------------------------------------------------------

  private writeToken(): void {
    writePrivateFile(this.tokenPath, this.token);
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
    this.beginClose();
    this.store.state.error = reason;
    this.clearAgentTurnDrain();
    this.cancelPending();
    this.endAgentTurn("error");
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
    this.beginClose();
    const deadline = this.closeDeadline;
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
    this.beginClose();
    this.cancelPending();
    this.conn?.close();
    this.child?.kill("SIGKILL");
    await this.finish(1, reason);
  }

  /** Close stdin, then SIGTERM, then SIGKILL, within `budgetMs`. */
  private async endChild(budgetMs: number): Promise<void> {
    const child = this.child;
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
      return;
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
    // A shepherd's adopted members, interrupted and released since the exit began:
    // what is left of the close budget is theirs.
    await withTimeout(this.cleanup, Math.max(0, this.closeDeadline - Date.now())).catch(
      () => undefined,
    );
    // Ends the `hc events` processes; nothing of the members is announced any more.
    this.watcher?.close();
    this.terminals.killAll();
    this.server.broadcast("exit", { code, reason });
    this.raw(PASTE_OFF);
    if (this.rawInput) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        /* the terminal is gone */
      }
    }
    this.raw(oscClear());
    await this.server.close();
    this.removeToken();
    this.releaseResumeLock?.();
    await flushStdout();
    process.exit(code);
  }

  setResumeLockRelease(release: (() => void) | undefined): void {
    this.releaseResumeLock = release;
  }
}

export async function runBridge(opts: RunOptions): Promise<void> {
  const release = opts.resume ? lockSession(opts.agent, opts.resume) : undefined;
  const onPreflightSignal = (sig: NodeJS.Signals): void => {
    release?.();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  if (release) for (const sig of signals) process.on(sig, onPreflightSignal);
  try {
    if (opts.resume) await assertSessionNotLive(opts.resume);
    const bridge = new Bridge(opts);
    bridge.setResumeLockRelease(release);
    if (release) for (const sig of signals) process.off(sig, onPreflightSignal);
    await bridge.run();
  } catch (error) {
    if (release) for (const sig of signals) process.off(sig, onPreflightSignal);
    release?.();
    throw error;
  }
  await new Promise<never>(() => {
    /* the bridge exits through process.exit */
  });
}

/** What a permission request is called in the terminal and in the blocked status. */
function permissionTitle(toolCall: RequestPermissionRequest["toolCall"]): string {
  return toolCall.title ?? toolCall.toolCallId;
}

/** Bypass picks `allow_always`, else `allow_once`; with no allow option the request is cancelled. */
function pickBypassOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once")
  );
}

function terminalParam(p: Record<string, unknown>): string {
  if (typeof p.terminal !== "string" || p.terminal === "") {
    throw new RpcError(ERR.invalidParams, "terminal must be an address");
  }
  return p.terminal;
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
