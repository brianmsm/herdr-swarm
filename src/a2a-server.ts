/**
 * `herdr-swarm a2a serve`: the A2A daemon. One Agent Card per role (the swarm
 * card at `/`, one card per installed template at `/<role>`), JSON-RPC over
 * node:http with the @a2a-js/sdk core handlers, one bearer token, and tasks
 * mapped onto child terminals through swarm.ts: a contextId is one child,
 * a task is one of its turns.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import {
  AgentCard,
  formatSSEErrorEvent,
  formatSSEEvent,
  Role,
  SSE_HEADERS,
  TaskState,
  type Artifact,
  type Message,
  type Part,
} from "@a2a-js/sdk";
import {
  AgentEvent,
  DefaultExecutionEventBusManager,
  DefaultRequestHandler,
  defaultServerCallContextBuilder,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  validateVersion,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
  type ServerCallContext,
  type User,
} from "@a2a-js/sdk/server";
import { LegacyJsonRpcTransportHandler } from "@a2a-js/sdk/compat/v0_3/server";

import { defaultAgent } from "./agents.ts";
import { hcGet, hcLabel, hcPath, hcTemplates, type HcTemplate } from "./hc.ts";
import { oscClear, oscReport, type Status } from "./osc.ts";
import { a2aTokenFile } from "./paths.ts";
import { resolveAgent } from "./registry.ts";
import { cancel, kill, lastAgentText, prompt, spawnChild, wait, whoami } from "./swarm.ts";
import { stateName } from "./a2a-client.ts";
import { errorMessage, sleep, tokenMatches, writePrivateFile } from "./util.ts";
import { VERSION } from "./version.ts";

export const A2A_DEFAULTS = {
  host: "127.0.0.1",
  port: 7510,
  idleTimeoutSeconds: 30 * 60,
  taskTimeoutSeconds: 60 * 60,
} as const;

/** The spec: a request without `A2A-Version` is a 0.3 request. */
const LEGACY_VERSION = "0.3";
const PROTOCOL_VERSION = "1.0";
const BINDING = "JSONRPC";
const CARD_PATH = ".well-known/agent-card.json";
const CARD_MAX_AGE = 300;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const INVALID_PARAMS = -32602;
const REAP_TICK_MAX_MS = 30_000;
const REAP_TICK_MIN_MS = 50;
const ROLE_REFRESH_MIN_MS = 5000;
/** A child found idle (turn not started yet) is waited for again after this long. */
const IDLE_RECHECK_MS = 250;
/** How long a failed turn's error status may take to reach hc after the turn's end. */
const ERROR_STATUS_TRIES = 5;
const ERROR_STATUS_POLL_MS = 100;
const OSC_APP = "a2a";
const TOKEN_DESCRIPTION = "The daemon token (a2a.token)";

export interface A2aServeOptions {
  host?: string;
  /** 0 picks a free port. */
  port?: number;
  /** The URL written into the cards when a proxy sits in front. */
  publicUrl?: string;
  /** The swarm card's name; default `<hostname> swarm`. */
  name?: string;
  /** What the swarm card spawns; default the first installed registry agent. */
  agent?: string;
  idleTimeoutSeconds?: number;
  taskTimeoutSeconds?: number;
  tokenFile?: string;
  /** Also serve A2A 0.3 at the same paths (older SDKs, ADK); a request without `A2A-Version` is 0.3. */
  legacy?: boolean;
  /** Receives what the daemon reports over OSC 7501: `working` with `<n> tasks`, else `idle`. */
  onStatus?: (status: Status) => void;
}

export interface A2aTaskInfo {
  taskId: string;
  contextId: string;
  role: string | null;
  terminal: string | null;
  state: string;
  startedAt: string;
  seconds: number;
}

export interface A2aChildInfo {
  contextId: string;
  terminal: string;
  role: string | null;
  agent: string;
  busy: boolean;
  idleSeconds: number;
}

/** What `GET /status` answers. */
export interface A2aStatus {
  name: string;
  version: string;
  url: string;
  tokenFile: string;
  terminal: string | null;
  agent: string;
  roles: string[];
  uptimeSeconds: number;
  tasks: A2aTaskInfo[];
  children: A2aChildInfo[];
}

export interface A2aServer {
  port: number;
  url: string;
  tokenFile: string;
  token: string;
  status(): A2aStatus;
  /** Stop listening and end every child. */
  close(): Promise<void>;
}

// ---- token ----------------------------------------------------------------------

/** Read the daemon token, creating the file (mode 0600) when it is missing. */
export function loadOrCreateToken(file: string): string {
  try {
    const token = readFileSync(file, "utf8").trim();
    if (token) return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const token = randomBytes(24).toString("hex");
  writePrivateFile(file, `${token}\n`);
  return token;
}

/** The token a request carries: `Authorization: Bearer <t>` or `X-API-Key: <t>`. */
export function requestToken(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers.authorization;
  const bearer = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() : undefined;
  if (bearer) return bearer;
  const key = headers["x-api-key"];
  const value = Array.isArray(key) ? key[0] : key;
  return value?.trim() || null;
}

/** Every authenticated request is this user: one scope in the task store. */
class TokenUser implements User {
  get isAuthenticated(): boolean {
    return true;
  }
  get userName(): string {
    return "a2a";
  }
}

// ---- cards ------------------------------------------------------------------------

export interface CardOptions {
  name: string;
  baseUrl: string;
  agent: string;
  legacy: boolean;
}

function skillOf(id: string, name: string, description: string, tag: string) {
  return {
    id,
    name,
    description,
    tags: [tag],
    examples: [],
    inputModes: [],
    outputModes: [],
    securityRequirements: [],
  };
}

/** The swarm card (`role` null) or a role card. */
export function makeCard(
  opts: CardOptions,
  role: string | null,
  templates: HcTemplate[],
): AgentCard {
  const url = role ? `${opts.baseUrl}/${role}` : opts.baseUrl;
  const template = role ? templates.find((t) => t.name === role) : undefined;
  const skills = role
    ? [skillOf(role, role, template?.description ?? "", "role")]
    : [
        ...templates.map((t) => skillOf(t.name, t.name, t.description ?? "", "role")),
        skillOf(
          "agent",
          opts.agent,
          `A message to this card runs ${opts.agent} without a role prompt.`,
          "agent",
        ),
      ];
  const description = role
    ? template?.description ||
      `The ${role} role of ${opts.name}: a message spawns ${role} in a herdr-core terminal.`
    : `${opts.name}: herdr-swarm agents in herdr-core terminals. A message spawns ${opts.agent}; the role cards at /<role> spawn a template.`;
  const interfaces = [
    { url, protocolBinding: BINDING, protocolVersion: PROTOCOL_VERSION, tenant: "" },
  ];
  if (opts.legacy)
    interfaces.push({ url, protocolBinding: BINDING, protocolVersion: LEGACY_VERSION, tenant: "" });
  return {
    name: role ? `${opts.name}: ${role}` : opts.name,
    description,
    supportedInterfaces: interfaces,
    provider: undefined,
    version: VERSION,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [],
    },
    securitySchemes: {
      bearer: {
        scheme: {
          $case: "httpAuthSecurityScheme",
          value: { description: TOKEN_DESCRIPTION, scheme: "bearer", bearerFormat: "" },
        },
      },
      apiKey: {
        scheme: {
          $case: "apiKeySecurityScheme",
          value: { description: TOKEN_DESCRIPTION, location: "header", name: "X-API-Key" },
        },
      },
    },
    securityRequirements: [
      { schemes: { bearer: { list: [] } } },
      { schemes: { apiKey: { list: [] } } },
    ],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills,
    signatures: [],
  };
}

/** `0.3`, anything below 1.0, or no version at all: a legacy (0.3) request. */
export function isLegacyVersion(version: string | undefined): boolean {
  if (!version) return true;
  const major = Number.parseInt(version, 10);
  return Number.isFinite(major) && major < 1;
}

/**
 * The 0.3 shape of a card (the SDK's converter is not exported): `url` and
 * `preferredTransport` instead of interfaces, JSON-schema security schemes.
 */
export function legacyCard(card: AgentCard): Record<string, unknown> {
  const primary =
    card.supportedInterfaces.find((i) => i.protocolVersion === LEGACY_VERSION) ??
    card.supportedInterfaces[0];
  return {
    name: card.name,
    description: card.description,
    version: card.version,
    url: primary?.url ?? "",
    preferredTransport: BINDING,
    protocolVersion: LEGACY_VERSION,
    capabilities: {
      streaming: card.capabilities?.streaming ?? false,
      pushNotifications: card.capabilities?.pushNotifications ?? false,
    },
    supportsAuthenticatedExtendedCard: false,
    defaultInputModes: card.defaultInputModes,
    defaultOutputModes: card.defaultOutputModes,
    skills: card.skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      tags: s.tags,
    })),
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", description: TOKEN_DESCRIPTION },
      apiKey: { type: "apiKey", in: "header", name: "X-API-Key", description: TOKEN_DESCRIPTION },
    },
    security: [{ bearer: [] }, { apiKey: [] }],
    supportedInterfaces: card.supportedInterfaces.map((i) => ({
      url: i.url,
      protocolBinding: i.protocolBinding,
      protocolVersion: i.protocolVersion,
    })),
  };
}

// ---- messages and parts ------------------------------------------------------------

function textPart(text: string): Part {
  return {
    content: { $case: "text", value: text },
    metadata: undefined,
    filename: "",
    mediaType: "text/plain",
  };
}

function agentMessage(taskId: string, contextId: string, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts: [textPart(text)],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function textArtifact(text: string): Artifact {
  return {
    artifactId: randomUUID(),
    name: "reply",
    description: "",
    parts: [textPart(text)],
    metadata: undefined,
    extensions: [],
  };
}

/** Text parts joined with blank lines; any other part is an error. */
export function messageText(message: Message): string {
  const texts: string[] = [];
  for (const [i, part] of message.parts.entries()) {
    if (part.content?.$case !== "text") {
      throw new Error(`part ${i} is not text; only text parts are supported`);
    }
    texts.push(part.content.value);
  }
  return texts.join("\n\n");
}

/** The 1.0 and the 0.3 names of the two methods that carry a message. */
const SEND_METHODS = new Set<unknown>([
  "SendMessage",
  "SendStreamingMessage",
  "message/send",
  "message/stream",
]);

/**
 * The reason a wire request must be refused before the SDK sees it: a message
 * part that is not `{text}` (the SDK would otherwise fail the task instead of
 * answering InvalidParams). Null when the request is fine.
 */
export function rejectNonTextParts(request: unknown): string | null {
  const req = request as { method?: unknown; params?: { message?: { parts?: unknown } } };
  if (!SEND_METHODS.has(req?.method)) return null;
  const parts = req.params?.message?.parts;
  if (!Array.isArray(parts)) return null;
  for (const [i, part] of parts.entries()) {
    const p = part as Record<string, unknown> | null;
    if (!p || typeof p !== "object" || typeof p.text !== "string") {
      const kind = ["raw", "url", "data", "file"].find((k) => p && k in p) ?? "unknown";
      return `message part ${i} is ${kind}; only text parts are supported`;
    }
  }
  return null;
}

// ---- the daemon ----------------------------------------------------------------------

interface Child {
  contextId: string;
  terminal: string;
  role: string | null;
  agent: string;
  busy: boolean;
  lastActive: number;
}

interface RunningTask {
  taskId: string;
  contextId: string;
  role: string | null;
  terminal: string | null;
  state: string;
  startedAt: number;
  cancelled: boolean;
  abort: AbortController;
  /** The bus of the request that started the task: where its final state goes. */
  bus: ExecutionEventBus;
  /** The child's terminal once the turn is on its way; null when it never got there. */
  started: Promise<string | null>;
  setStarted: (terminal: string | null) => void;
  done: Promise<void>;
  finish: () => void;
}

interface RoleEntry {
  role: string | null;
  card: AgentCard;
  handler: DefaultRequestHandler;
  rpc: JsonRpcTransportHandler;
  /** With `--legacy`: answers 0.3 requests. */
  legacyRpc: LegacyJsonRpcTransportHandler | null;
}

type TurnOutcome =
  { kind: "completed"; text: string } | { kind: "failed"; message: string } | { kind: "cancelled" };

const ROLE_KEY = "herdr.role";

function roleOf(context: ServerCallContext): string | null {
  const role = context.state.get(ROLE_KEY);
  return typeof role === "string" ? role : null;
}

function stamp(): string {
  return new Date().toISOString();
}

class Daemon implements AgentExecutor {
  readonly tasks = new Map<string, RunningTask>();
  readonly children = new Map<string, Child>();
  private readonly chains = new Map<string, Promise<void>>();
  readonly roles = new Map<string | null, RoleEntry>();
  private readonly store = new InMemoryTaskStore();
  private readonly buses = new DefaultExecutionEventBusManager();
  private readonly user = new TokenUser();
  private readonly started = Date.now();
  private readonly reaper: NodeJS.Timeout;
  private closing = false;
  private refreshing: Promise<void> | null = null;
  private lastMiss = 0;

  readonly name: string;
  readonly agent: string;
  readonly token: string;
  readonly tokenFile: string;
  readonly idleTimeoutMs: number;
  readonly taskTimeoutMs: number;
  readonly legacy: boolean;
  baseUrl = "";
  private templates: HcTemplate[] = [];
  private readonly onStatus: ((status: Status) => void) | undefined;

  constructor(opts: A2aServeOptions) {
    this.name = opts.name ?? `${os.hostname()} swarm`;
    this.agent = opts.agent ?? defaultAgent();
    resolveAgent(this.agent);
    this.tokenFile = opts.tokenFile ?? a2aTokenFile();
    this.token = loadOrCreateToken(this.tokenFile);
    this.idleTimeoutMs = (opts.idleTimeoutSeconds ?? A2A_DEFAULTS.idleTimeoutSeconds) * 1000;
    this.taskTimeoutMs = (opts.taskTimeoutSeconds ?? A2A_DEFAULTS.taskTimeoutSeconds) * 1000;
    this.onStatus = opts.onStatus;
    this.legacy = opts.legacy === true;
    const tick = Math.min(REAP_TICK_MAX_MS, Math.max(REAP_TICK_MIN_MS, this.idleTimeoutMs / 2));
    this.reaper = setInterval(() => this.reap(), tick);
    this.reaper.unref();
  }

  // ---- cards and roles -------------------------------------------------------

  /** (Re)build the cards from hc's templates. */
  async refreshRoles(): Promise<void> {
    this.templates = (await hcTemplates()).filter((t) => !t.error);
    const cardOpts: CardOptions = {
      name: this.name,
      baseUrl: this.baseUrl,
      agent: this.agent,
      legacy: this.legacy,
    };
    const wanted = new Set<string | null>([null, ...this.templates.map((t) => t.name)]);
    for (const key of [...this.roles.keys()]) if (!wanted.has(key)) this.roles.delete(key);
    for (const role of wanted) {
      const card = makeCard(cardOpts, role, this.templates);
      const existing = this.roles.get(role);
      if (existing && JSON.stringify(existing.card) === JSON.stringify(card)) continue;
      const handler = new DefaultRequestHandler(card, this.store, this, this.buses);
      this.roles.set(role, {
        role,
        card,
        handler,
        rpc: new JsonRpcTransportHandler(handler),
        legacyRpc: this.legacy ? new LegacyJsonRpcTransportHandler(handler) : null,
      });
    }
  }

  /**
   * The role entry for a path. An unknown role refreshes the templates, at most
   * once per ROLE_REFRESH_MIN_MS and one refresh in flight: a burst of misses
   * costs one `hc templates`.
   */
  async roleEntry(role: string | null): Promise<RoleEntry | null> {
    const found = this.roles.get(role);
    if (found || role === null) return found ?? null;
    if (!this.refreshing && Date.now() - this.lastMiss >= ROLE_REFRESH_MIN_MS) {
      this.lastMiss = Date.now();
      this.refreshing = this.refreshRoles()
        .catch(() => undefined)
        .finally(() => {
          this.refreshing = null;
        });
    }
    if (this.refreshing) await this.refreshing;
    return this.roles.get(role) ?? null;
  }

  // ---- AgentExecutor ------------------------------------------------------------

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    const running = this.tasks.get(taskId);
    const message = ctx.userMessage;
    if (running) {
      // A message for a task still running continues its turn: the text goes to
      // the child as a follow-up prompt (a bridge queues it) and this call ends
      // with the task, whose artifact is the agent text of the last turn. The
      // SDK would end the task's bus if this call returned earlier.
      const terminal = await running.started;
      if (terminal && !running.cancelled) {
        try {
          await prompt(terminal, messageText(message));
        } catch (err) {
          process.stderr.write(
            `herdr-swarm a2a: follow-up for ${taskId} lost: ${errorMessage(err)}\n`,
          );
        }
      }
      await running.done;
      return;
    }
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    let setStarted!: (terminal: string | null) => void;
    const started = new Promise<string | null>((resolve) => (setStarted = resolve));
    const entry: RunningTask = {
      taskId,
      contextId,
      role: roleOf(ctx.context),
      terminal: null,
      state: "SUBMITTED",
      startedAt: Date.now(),
      cancelled: false,
      abort: new AbortController(),
      bus,
      started,
      setStarted,
      done,
      finish,
    };
    this.tasks.set(taskId, entry);
    this.report();
    bus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: stamp() },
        artifacts: [],
        history: ctx.task?.history ? [...ctx.task.history] : [message],
        metadata: undefined,
      }),
    );
    try {
      await this.runTask(entry, message, bus);
    } finally {
      this.tasks.delete(taskId);
      entry.setStarted(null);
      entry.finish();
      this.report();
    }
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    const entry = this.tasks.get(taskId);
    // Published first: once the abort below ends `execute`, the SDK finishes the
    // task's bus, and an update published after that is lost.
    this.publishCancelled(bus, taskId, entry?.contextId ?? "", "cancelled by the client");
    if (!entry) return;
    entry.cancelled = true;
    entry.state = "CANCELED";
    entry.abort.abort();
    if (entry.terminal) await cancel(entry.terminal).catch(() => undefined);
  }

  private publishCancelled(
    bus: ExecutionEventBus,
    taskId: string,
    contextId: string,
    text: string,
  ): void {
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: agentMessage(taskId, contextId, text),
          timestamp: stamp(),
        },
        metadata: undefined,
      }),
    );
  }

  // ---- tasks onto terminals --------------------------------------------------------

  /** Run one task, after the tasks already queued on the same context. */
  private async runTask(
    entry: RunningTask,
    message: Message,
    bus: ExecutionEventBus,
  ): Promise<void> {
    const previous = this.chains.get(entry.contextId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chain = previous.then(() => mine);
    this.chains.set(entry.contextId, chain);
    try {
      await previous;
      if (entry.cancelled) return;
      await this.runTurn(entry, message, bus);
    } finally {
      release();
      if (this.chains.get(entry.contextId) === chain) this.chains.delete(entry.contextId);
    }
  }

  private async runTurn(
    entry: RunningTask,
    message: Message,
    bus: ExecutionEventBus,
  ): Promise<void> {
    const { taskId, contextId } = entry;
    const status = (state: TaskState, text?: string): void => {
      entry.state = stateName(state);
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state,
            message: text === undefined ? undefined : agentMessage(taskId, contextId, text),
            timestamp: stamp(),
          },
          metadata: undefined,
        }),
      );
    };
    let text: string;
    try {
      text = messageText(message);
    } catch (err) {
      status(TaskState.TASK_STATE_FAILED, errorMessage(err));
      return;
    }
    status(TaskState.TASK_STATE_WORKING);

    let child = this.children.get(contextId);
    if (child) {
      // Busy before anything awaits: the reaper must not take the child between
      // the lookup below and the prompt landing.
      child.busy = true;
      child.lastActive = Date.now();
      if (await this.gone(child.terminal)) {
        this.children.delete(contextId);
        child = undefined;
      }
    }
    try {
      if (child) {
        await prompt(child.terminal, text);
      } else {
        child = await this.spawn(contextId, entry.role, text);
      }
    } catch (err) {
      if (child) child.busy = false;
      status(TaskState.TASK_STATE_FAILED, `could not start the child: ${errorMessage(err)}`);
      return;
    }
    entry.terminal = child.terminal;
    entry.setStarted(child.terminal);
    try {
      if (entry.cancelled) {
        // Cancelled while the child was starting: the turn is queued there.
        await cancel(child.terminal).catch(() => undefined);
        return;
      }
      const outcome = await this.awaitTurn(child.terminal, entry);
      if (outcome.kind === "completed") {
        bus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact: textArtifact(outcome.text),
            append: false,
            lastChunk: true,
            metadata: undefined,
          }),
        );
        status(TaskState.TASK_STATE_COMPLETED);
      } else if (outcome.kind === "failed") {
        status(TaskState.TASK_STATE_FAILED, outcome.message);
      }
    } finally {
      child.busy = false;
      child.lastActive = Date.now();
    }
  }

  private async spawn(contextId: string, role: string | null, text: string): Promise<Child> {
    const me = whoami();
    const spawned = await spawnChild({
      ...(role ? { template: role } : { agent: this.agent }),
      task: text,
      ...(me ? { parent: me } : {}),
      permissions: "bypass",
      name: `${role ?? this.agent}-${contextId.slice(0, 8)}`,
    });
    const child: Child = {
      contextId,
      terminal: spawned.terminal,
      role,
      agent: spawned.agent,
      // Born busy: its first turn is already queued.
      busy: true,
      lastActive: Date.now(),
    };
    this.children.set(contextId, child);
    return child;
  }

  private async gone(terminal: string): Promise<boolean> {
    try {
      return (await hcGet(terminal)).state === "finished";
    } catch {
      return true;
    }
  }

  /** Wait out the child's turn: until it ends, fails, or the task timeout. */
  private async awaitTurn(terminal: string, entry: RunningTask): Promise<TurnOutcome> {
    const deadline = entry.startedAt + this.taskTimeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // The task is over for the client: the turn must not run on behind it, where the
        // context's next message would queue.
        await cancel(terminal).catch(() => undefined);
        return { kind: "failed", message: `task timed out after ${this.taskTimeoutMs / 1000} s` };
      }
      let result;
      try {
        [result] = await wait([terminal], remaining / 1000, { signal: entry.abort.signal });
      } catch (err) {
        return { kind: "failed", message: `could not wait for ${terminal}: ${errorMessage(err)}` };
      }
      // Cancelled, or the daemon is closing: an aborted signal makes every further
      // wait return at once, so this loop must not run on.
      if (entry.cancelled || entry.abort.signal.aborted) return { kind: "cancelled" };
      switch (result!.reason) {
        case "turn_end": {
          if (result!.stopReason === "error" || result!.status === "error") {
            // The bridge broadcasts the turn's end before it reports the error
            // status, so the wait settles as a plain turn end.
            const why = (await errorStatus(terminal)) ?? result!.stopReason ?? "error";
            return { kind: "failed", message: `the turn failed: ${why}` };
          }
          const text = await lastAgentText(terminal).catch(() => result!.reply ?? "");
          return { kind: "completed", text };
        }
        case "idle":
          // Not yet started: a template child may answer through hc before its
          // bridge has labelled itself, and a TUI may take a moment to read the
          // first message. The task timeout is the limit.
          await sleep(IDLE_RECHECK_MS);
          break;
        case "permission":
          return {
            kind: "failed",
            message: "child asked for a permission; A2A children run in bypass mode",
          };
        case "error": {
          const why = await errorStatus(terminal);
          return { kind: "failed", message: `the child reported an error${why ? `: ${why}` : ""}` };
        }
        case "exit": {
          const exit = result!.exit;
          const why = exit?.reason ?? (exit?.code !== null ? `code ${exit?.code}` : "unknown");
          return { kind: "failed", message: `the child exited (${why})` };
        }
        default:
          // `message` (a note typed at the daemon's own terminal) or wait's own
          // cap: the deadline above decides.
          break;
      }
    }
  }

  /** Kill children idle for longer than the idle timeout and forget their contexts. */
  private reap(): void {
    if (this.closing) return;
    const now = Date.now();
    for (const [contextId, child] of this.children) {
      // A pending chain is a task about to use the child.
      if (child.busy || this.chains.has(contextId)) continue;
      if (now - child.lastActive < this.idleTimeoutMs) continue;
      this.children.delete(contextId);
      void kill(child.terminal).catch(() => undefined);
    }
  }

  private report(): void {
    const n = this.tasks.size;
    this.onStatus?.({ state: n > 0 ? "working" : "idle", msg: `${n} task${n === 1 ? "" : "s"}` });
  }

  status(): A2aStatus {
    const now = Date.now();
    return {
      name: this.name,
      version: VERSION,
      url: this.baseUrl,
      tokenFile: this.tokenFile,
      terminal: whoami(),
      agent: this.agent,
      roles: [...this.roles.keys()].filter((r): r is string => r !== null),
      uptimeSeconds: Math.round((now - this.started) / 1000),
      tasks: [...this.tasks.values()].map((t) => ({
        taskId: t.taskId,
        contextId: t.contextId,
        role: t.role,
        terminal: t.terminal,
        state: t.state,
        startedAt: new Date(t.startedAt).toISOString(),
        seconds: Math.round((now - t.startedAt) / 1000),
      })),
      children: [...this.children.values()].map((c) => ({
        contextId: c.contextId,
        terminal: c.terminal,
        role: c.role,
        agent: c.agent,
        busy: c.busy,
        idleSeconds: c.busy ? 0 : Math.round((now - c.lastActive) / 1000),
      })),
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.reaper);
    for (const entry of this.tasks.values()) {
      if (!entry.cancelled) {
        entry.cancelled = true;
        entry.state = "CANCELED";
        this.publishCancelled(entry.bus, entry.taskId, entry.contextId, "daemon stopping");
      }
      entry.abort.abort();
    }
    const children = [...this.children.values()];
    this.children.clear();
    await Promise.allSettled(children.map((c) => kill(c.terminal)));
  }

  // ---- HTTP ---------------------------------------------------------------------------

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on("error", () => undefined);
    const url = new URL(req.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/").filter(Boolean);
    if (req.method === "GET" && url.pathname === "/status") {
      if (!this.authorize(req, res)) return;
      sendJson(res, 200, JSON.stringify(this.status()));
      return;
    }
    if (req.method === "GET" && segments.slice(-2).join("/") === CARD_PATH) {
      const prefix = segments.slice(0, -2);
      if (prefix.length > 1) return notFound(res);
      const entry = await this.roleEntry(prefix[0] ?? null);
      if (!entry) return notFound(res);
      return this.serveCard(req, res, entry);
    }
    if (req.method === "POST") {
      if (segments.length > 1) return notFound(res);
      // Auth first: an unknown role costs an hc call, and only callers pay for those.
      if (!this.authorize(req, res)) return;
      const entry = await this.roleEntry(segments[0] ?? null);
      if (!entry) return notFound(res);
      return this.serveRpc(req, res, entry);
    }
    notFound(res);
  }

  private authorize(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (tokenMatches(requestToken(req.headers), this.token)) return true;
    const error = {
      code: 401,
      message: "unauthorized: send Authorization: Bearer <token> or X-API-Key: <token>",
    };
    res.setHeader("WWW-Authenticate", 'Bearer realm="herdr-swarm a2a"');
    sendJson(res, 401, JSON.stringify({ error }));
    return false;
  }

  private serveCard(req: http.IncomingMessage, res: http.ServerResponse, entry: RoleEntry): void {
    const legacy = this.legacy && isLegacyVersion(headerValue(req, "a2a-version"));
    const body = JSON.stringify(legacy ? legacyCard(entry.card) : AgentCard.toJSON(entry.card));
    const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", `max-age=${CARD_MAX_AGE}`);
    if (this.legacy) res.setHeader("Vary", "A2A-Version");
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304);
      res.end();
      return;
    }
    sendJson(res, 200, body);
  }

  private async serveRpc(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    entry: RoleEntry,
  ): Promise<void> {
    let body: string;
    try {
      body = await readBody(req, MAX_BODY_BYTES);
    } catch (err) {
      // The rest of the body is not read: answer, then drop the connection it is still on.
      res.setHeader("Connection", "close");
      res.once("finish", () => req.destroy());
      sendJson(res, 413, JSON.stringify({ error: { code: 413, message: errorMessage(err) } }));
      return;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      /* the SDK answers a parse error */
    }
    const idOf = (parsed as { id?: unknown } | null)?.id;
    const id = typeof idOf === "string" || typeof idOf === "number" ? idOf : null;
    const fail = (error: unknown): void =>
      sendJson(res, 200, JSON.stringify({ jsonrpc: "2.0", id, error }));

    const requested = headerValue(req, "a2a-version") ?? LEGACY_VERSION;
    try {
      validateVersion(requested, entry.card, BINDING);
    } catch (err) {
      return fail(JsonRpcTransportHandler.mapToJSONRPCError(err));
    }
    const rejected = rejectNonTextParts(parsed);
    if (rejected) return fail({ code: INVALID_PARAMS, message: rejected });

    const context = defaultServerCallContextBuilder({
      extensions: undefined,
      user: this.user,
      headers: req.headers,
      requestedVersion: requested,
    });
    context.state.set(ROLE_KEY, entry.role);
    const rpc = entry.legacyRpc && isLegacyVersion(requested) ? entry.legacyRpc : entry.rpc;
    const out = await rpc.handle(body, context);
    if (!isAsyncIterable(out)) {
      sendJson(res, 200, JSON.stringify(out));
      return;
    }
    // The first event decides between a JSON error and an SSE stream.
    const iterator = out[Symbol.asyncIterator]();
    let first: IteratorResult<unknown>;
    try {
      first = await iterator.next();
    } catch (err) {
      return fail(JsonRpcTransportHandler.mapToJSONRPCError(err));
    }
    res.writeHead(200, SSE_HEADERS);
    try {
      let next = first;
      while (!next.done && !res.destroyed) {
        res.write(formatSSEEvent(next.value));
        next = await iterator.next();
      }
    } catch (err) {
      if (!res.destroyed)
        res.write(formatSSEErrorEvent(JsonRpcTransportHandler.mapToJSONRPCError(err)));
    } finally {
      await iterator.return?.(undefined).catch(() => undefined);
    }
    res.end();
  }
}

/** The `msg` of the terminal's error status, giving the report a moment to land. */
async function errorStatus(terminal: string): Promise<string | null> {
  for (let i = 0; i < ERROR_STATUS_TRIES; i++) {
    const info = await hcGet(terminal).catch(() => null);
    if (info?.status?.state === "error") return info.status.msg || null;
    await sleep(ERROR_STATUS_POLL_MS);
  }
  return null;
}

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first?.trim() || undefined;
}

function sendJson(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function notFound(res: http.ServerResponse): void {
  sendJson(res, 404, JSON.stringify({ error: { code: 404, message: "not found" } }));
}

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        // The caller answers 413 before the socket goes: destroyed here, no answer would arrive.
        req.pause();
        req.removeAllListeners("data");
        reject(new Error(`request body over ${max} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/** The URL the cards advertise: `--public-url`, else `http://<host>:<port>`. */
function baseUrlFor(opts: A2aServeOptions, port: number): string {
  if (opts.publicUrl) return opts.publicUrl.replace(/\/+$/, "");
  const host = opts.host ?? A2A_DEFAULTS.host;
  const shown = host === "0.0.0.0" || host === "::" ? os.hostname() : host;
  return `http://${shown.includes(":") ? `[${shown}]` : shown}:${port}`;
}

/** Start the daemon in this process; the result's `close` stops it. */
export async function startA2aServer(opts: A2aServeOptions = {}): Promise<A2aServer> {
  const daemon = new Daemon(opts);
  let ready: Promise<void> = Promise.resolve();
  const server = http.createServer((req, res) => {
    void ready
      .then(
        () => daemon.handle(req, res),
        () => undefined,
      )
      .catch((err: unknown) => {
        process.stderr.write(`herdr-swarm a2a: ${errorMessage(err)}\n`);
        if (!res.headersSent)
          sendJson(res, 500, JSON.stringify({ error: { code: 500, message: errorMessage(err) } }));
        else res.end();
      });
  });
  server.keepAliveTimeout = 65_000;
  const host = opts.host ?? A2A_DEFAULTS.host;
  const port = opts.port ?? A2A_DEFAULTS.port;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const bound = (server.address() as { port: number }).port;
    daemon.baseUrl = baseUrlFor(opts, bound);
    ready = daemon.refreshRoles();
    await ready;
    return {
      port: bound,
      url: daemon.baseUrl,
      tokenFile: daemon.tokenFile,
      token: daemon.token,
      status: () => daemon.status(),
      close: async () => {
        await daemon.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (err) {
    await daemon.close();
    server.close();
    throw err;
  }
}

/** `herdr-swarm a2a serve`: run the daemon in this terminal until a signal ends it. */
export async function runA2aServe(opts: A2aServeOptions): Promise<number> {
  const report = (status: Status): void => {
    if (process.stdout.writable) process.stdout.write(oscReport(status, OSC_APP));
  };
  process.stdout.on("error", () => undefined);
  const server = await startA2aServer({ ...opts, onStatus: report });
  process.stdout.write(
    `herdr-swarm ${VERSION} · a2a · ${server.url} · token ${server.tokenFile}\n`,
  );
  const me = whoami();
  if (me && hcPath()) {
    const err = await hcLabel(me, {
      "herdr.a2a.port": String(server.port),
      "herdr.a2a.url": server.url,
      "herdr.a2a.token": server.tokenFile,
    });
    if (err) process.stderr.write(`herdr-swarm a2a: ${err.message}\n`);
  }
  report({ state: "idle", msg: "0 tasks" });
  // The PTY input is discarded: children may `hc send` the daemon, which
  // would otherwise sit unread in the buffer.
  process.stdin.on("data", () => undefined);
  process.stdin.on("error", () => undefined);
  process.stdin.resume();
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
      process.once(signal, () => resolve());
  });
  await server.close();
  if (process.stdout.writable) process.stdout.write(oscClear());
  // Still being read, stdin would keep the process alive after its work is done.
  process.stdin.pause();
  process.stdin.destroy();
  return 0;
}
