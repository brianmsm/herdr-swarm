/**
 * The A2A client side: remotes from `remotes.json`, a target (a remote name
 * or a URL) resolved to a URL plus token, and the calls behind `herdr-swarm
 * a2a remotes|card|send|task|cancel` and the MCP `remotes` and `delegate*`
 * tools.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AgentCard,
  Role,
  TaskState,
  taskStateToJSON,
  type Artifact,
  type Message,
  type Part,
  type StreamResponse,
  type Task,
  type TaskStatus,
} from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  type Client,
  type RequestOptions,
} from "@a2a-js/sdk/client";

import { remotesFile } from "./paths.ts";
import { capTail, REPLY_CAP } from "./swarm.ts";

export type AuthHeader = "Authorization" | "X-API-Key";

/** One entry of the remotes file. */
export interface RemoteConfig {
  url: string;
  token?: string;
  tokenFile?: string;
  /** Defaults to `Authorization` (Bearer). */
  header?: AuthHeader;
}

/** A target resolved: where to talk and what to send along. */
export interface Remote {
  name: string;
  url: string;
  header: AuthHeader;
  token: string | null;
}

export interface DelegateResult {
  remote: string;
  taskId: string | null;
  contextId: string | null;
  /** `SUBMITTED`, `WORKING`, `COMPLETED`, `FAILED`, `CANCELED`, `INPUT_REQUIRED`, ... */
  state: string;
  /** False at the timeout: the ids stay valid and the remote task keeps running. */
  settled: boolean;
  /** The text of the task's artifacts (or of a bare message reply), capped. */
  reply: string | null;
  /** The last status message: a FAILED reason, an INPUT_REQUIRED question. */
  message?: string;
}

export interface RemoteSummary {
  name: string;
  url: string;
  header: AuthHeader;
  /** Whether a token is configured. */
  token: boolean;
  card?: {
    name: string;
    description: string;
    version: string;
    skills: { id: string; name: string; description: string }[];
  };
  error?: string;
}

const CARD_PATH = ".well-known/agent-card.json";
const POLL_MS = 1000;
const CARD_TIMEOUT_MS = 10_000;
export const DEFAULT_DELEGATE_SECONDS = 600;

// ---- remotes ---------------------------------------------------------------------

/** `{"<name>": {url, token?, tokenFile?, header?}}`; a missing file is no remotes. */
export function loadRemotes(file = remotesFile()): Record<string, RemoteConfig> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file}: not JSON: ${errorMessage(err)}`, { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file}: expected an object of remotes`);
  }
  const out: Record<string, RemoteConfig> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = value as Partial<RemoteConfig> | null;
    if (!entry || typeof entry !== "object" || typeof entry.url !== "string" || !entry.url) {
      throw new Error(`${file}: remote "${name}" needs a url`);
    }
    if (
      entry.header !== undefined &&
      entry.header !== "Authorization" &&
      entry.header !== "X-API-Key"
    ) {
      throw new Error(`${file}: remote "${name}": header must be Authorization or X-API-Key`);
    }
    const config: RemoteConfig = { url: entry.url };
    if (typeof entry.token === "string") config.token = entry.token;
    if (typeof entry.tokenFile === "string") config.tokenFile = entry.tokenFile;
    if (entry.header) config.header = entry.header;
    out[name] = config;
  }
  return out;
}

export interface ResolveOptions {
  /** A token given on the command line; it wins over the file. */
  token?: string;
  remotes?: Record<string, RemoteConfig>;
}

/** A remote name from the file, or a URL (with `token` from the caller). */
export function resolveRemote(target: string, opts: ResolveOptions = {}): Remote {
  const remotes = opts.remotes ?? loadRemotes();
  const config = remotes[target];
  if (config) {
    let token = opts.token ?? config.token ?? null;
    if (token === null && config.tokenFile) {
      try {
        token = readFileSync(config.tokenFile, "utf8").trim() || null;
      } catch (err) {
        throw new Error(
          `remote "${target}": cannot read ${config.tokenFile}: ${errorMessage(err)}`,
          { cause: err },
        );
      }
    }
    return { name: target, url: config.url, header: config.header ?? "Authorization", token };
  }
  if (/^https?:\/\//i.test(target)) {
    return { name: target, url: target, header: "Authorization", token: opts.token ?? null };
  }
  const known = Object.keys(remotes).sort();
  const hint = known.length ? `known: ${known.join(", ")}` : `no remotes in ${remotesFile()}`;
  throw new Error(`unknown remote "${target}" (${hint}); pass a URL or add it to the remotes file`);
}

/** The HTTP header that carries the token, as the SDK's service parameters. */
export function authParameters(remote: Remote): Record<string, string> {
  if (!remote.token) return {};
  return remote.header === "X-API-Key"
    ? { "X-API-Key": remote.token }
    : { Authorization: `Bearer ${remote.token}` };
}

function requestOptions(remote: Remote, signal?: AbortSignal): RequestOptions {
  return { serviceParameters: authParameters(remote), ...(signal ? { signal } : {}) };
}

/** The card URL of a remote: its URL (a role card keeps its path) plus the well-known path. */
export function cardUrl(remote: Remote): URL {
  return new URL(CARD_PATH, remote.url.endsWith("/") ? remote.url : `${remote.url}/`);
}

/** Fetch the card (within a timeout) and build a client for its JSON-RPC interface. */
export async function connectRemote(remote: Remote): Promise<Client> {
  const url = cardUrl(remote);
  const fetchImpl: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(CARD_TIMEOUT_MS) });
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }),
  );
  return factory.createFromUrl(url.origin, url.pathname);
}

// ---- messages, replies ------------------------------------------------------------

function userMessage(text: string, ids: { contextId?: string; taskId?: string }): Message {
  const part: Part = {
    content: { $case: "text", value: text },
    metadata: undefined,
    filename: "",
    mediaType: "text/plain",
  };
  return {
    messageId: randomUUID(),
    contextId: ids.contextId ?? "",
    taskId: ids.taskId ?? "",
    role: Role.ROLE_USER,
    parts: [part],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function partsText(parts: Part[], separator: string): string {
  return parts
    .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
    .filter(Boolean)
    .join(separator);
}

function artifactText(artifact: Artifact): string {
  return partsText(artifact.parts, "");
}

/** States a client cannot wait out: terminal ones, and the two that need input. */
const SETTLED_STATES = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
  TaskState.TASK_STATE_INPUT_REQUIRED,
  TaskState.TASK_STATE_AUTH_REQUIRED,
]);

/** `TASK_STATE_WORKING` as `WORKING`. */
export function stateName(state: TaskState): string {
  return taskStateToJSON(state).replace(/^TASK_STATE_/, "");
}

/** What the stream (or polling) told us about one task so far. */
class Outcome {
  taskId: string | null = null;
  contextId: string | null = null;
  state: TaskState | null = null;
  message: string | undefined;
  /** A bare message reply (no task). */
  messageReply: string | null = null;
  private readonly artifacts = new Map<string, string[]>();

  /** A whole task snapshot: its artifacts replace what streamed before. */
  seed(task: Task): void {
    this.taskId = task.id;
    if (task.contextId) this.contextId = task.contextId;
    if (task.status) this.setStatus(task.status);
    this.artifacts.clear();
    for (const artifact of task.artifacts) {
      this.artifacts.set(artifact.artifactId, [artifactText(artifact)]);
    }
  }

  apply(event: StreamResponse): void {
    const payload = event.payload;
    switch (payload?.$case) {
      case "task":
        this.seed(payload.value);
        break;
      case "statusUpdate": {
        const update = payload.value;
        this.taskId = update.taskId;
        if (update.contextId) this.contextId = update.contextId;
        if (update.status) this.setStatus(update.status);
        break;
      }
      case "artifactUpdate": {
        const update = payload.value;
        this.taskId = update.taskId;
        if (update.contextId) this.contextId = update.contextId;
        if (!update.artifact) break;
        const text = artifactText(update.artifact);
        const chunks = this.artifacts.get(update.artifact.artifactId);
        if (update.append && chunks) chunks.push(text);
        else this.artifacts.set(update.artifact.artifactId, [text]);
        break;
      }
      case "message": {
        const message = payload.value;
        if (message.taskId) this.taskId = message.taskId;
        if (message.contextId) this.contextId = message.contextId;
        this.messageReply = partsText(message.parts, "\n\n");
        break;
      }
      default:
        break;
    }
  }

  private setStatus(status: TaskStatus): void {
    this.state = status.state;
    if (status.message) {
      const text = partsText(status.message.parts, "\n");
      if (text) this.message = text;
    }
  }

  get settled(): boolean {
    return this.messageReply !== null || (this.state !== null && SETTLED_STATES.has(this.state));
  }

  result(remote: string, settled: boolean): DelegateResult {
    const texts = [...this.artifacts.values()].map((chunks) => chunks.join("")).filter(Boolean);
    const reply = this.messageReply ?? (texts.length ? texts.join("\n\n") : null);
    const state =
      this.state !== null
        ? stateName(this.state)
        : this.messageReply !== null
          ? "COMPLETED"
          : "UNKNOWN";
    const out: DelegateResult = {
      remote,
      taskId: this.taskId,
      contextId: this.contextId,
      state,
      settled,
      reply: reply === null ? null : capTail(reply, REPLY_CAP),
    };
    if (this.message !== undefined) out.message = this.message;
    return out;
  }
}

/**
 * Fold the stream into `outcome` until the task settles or the deadline
 * (which aborts the stream through `controller`). True when it settled.
 */
async function consume(
  stream: AsyncGenerator<StreamResponse>,
  outcome: Outcome,
  controller: AbortController,
  deadline: number,
): Promise<boolean> {
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(0, deadline - Date.now()),
  );
  try {
    for await (const event of stream) {
      outcome.apply(event);
      if (outcome.settled) return true;
    }
    return outcome.settled;
  } catch (err) {
    if (timedOut) return false;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function poll(
  client: Client,
  remote: Remote,
  taskId: string,
  outcome: Outcome,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const task = await client.getTask(
      { tenant: "", id: taskId, historyLength: 0 },
      requestOptions(remote),
    );
    outcome.seed(task);
    if (outcome.settled) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(POLL_MS, remaining));
  }
}

// ---- the calls ----------------------------------------------------------------------

export interface DelegateOptions extends ResolveOptions {
  contextId?: string;
  taskId?: string;
  timeoutSeconds?: number;
}

/** Send a message, streaming, until the task settles or the timeout. */
export async function delegate(
  target: string,
  text: string,
  opts: DelegateOptions = {},
): Promise<DelegateResult> {
  const remote = resolveRemote(target, opts);
  const client = await connectRemote(remote);
  const deadline = Date.now() + (opts.timeoutSeconds ?? DEFAULT_DELEGATE_SECONDS) * 1000;
  const controller = new AbortController();
  const outcome = new Outcome();
  const stream = client.sendMessageStream(
    { tenant: "", message: userMessage(text, opts), configuration: undefined, metadata: undefined },
    requestOptions(remote, controller.signal),
  );
  const settled = await consume(stream, outcome, controller, deadline);
  return outcome.result(remote.name, settled);
}

/** Send a message and return as soon as the remote has accepted it (`returnImmediately`). */
export async function delegateNoWait(
  target: string,
  text: string,
  opts: DelegateOptions = {},
): Promise<DelegateResult> {
  const remote = resolveRemote(target, opts);
  const client = await connectRemote(remote);
  const result = await client.sendMessage(
    {
      tenant: "",
      message: userMessage(text, opts),
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        historyLength: undefined,
        returnImmediately: true,
      },
      metadata: undefined,
    },
    requestOptions(remote),
  );
  const outcome = new Outcome();
  outcome.apply(
    "status" in result
      ? { payload: { $case: "task", value: result } }
      : { payload: { $case: "message", value: result } },
  );
  return outcome.result(remote.name, outcome.settled);
}

export interface WaitOptions extends ResolveOptions {
  timeoutSeconds?: number;
}

/**
 * Resume waiting on a task: `SubscribeToTask`, then `GetTask` polling when
 * the stream fails (a settled task refuses the subscription) or ends early.
 */
export async function delegateWait(
  target: string,
  taskId: string,
  opts: WaitOptions = {},
): Promise<DelegateResult> {
  const remote = resolveRemote(target, opts);
  const client = await connectRemote(remote);
  const deadline = Date.now() + (opts.timeoutSeconds ?? DEFAULT_DELEGATE_SECONDS) * 1000;
  const controller = new AbortController();
  const outcome = new Outcome();
  let settled = false;
  try {
    const stream = client.resubscribeTask(
      { tenant: "", id: taskId },
      requestOptions(remote, controller.signal),
    );
    settled = await consume(stream, outcome, controller, deadline);
  } catch {
    /* polling reports the task's state, or the error that it is unknown */
  }
  if (!settled) settled = await poll(client, remote, taskId, outcome, deadline);
  return outcome.result(remote.name, settled);
}

/** One `GetTask`. */
export async function delegateTask(
  target: string,
  taskId: string,
  opts: ResolveOptions = {},
): Promise<DelegateResult> {
  const remote = resolveRemote(target, opts);
  const client = await connectRemote(remote);
  const outcome = new Outcome();
  outcome.seed(
    await client.getTask({ tenant: "", id: taskId, historyLength: 0 }, requestOptions(remote)),
  );
  return outcome.result(remote.name, outcome.settled);
}

export interface CancelResult {
  remote: string;
  taskId: string;
  state: string;
}

export async function delegateCancel(
  target: string,
  taskId: string,
  opts: ResolveOptions = {},
): Promise<CancelResult> {
  const remote = resolveRemote(target, opts);
  const client = await connectRemote(remote);
  const task = await client.cancelTask(
    { tenant: "", id: taskId, metadata: undefined },
    requestOptions(remote),
  );
  return {
    remote: remote.name,
    taskId: task.id,
    state: stateName(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED),
  };
}

/** The remote's card as spec JSON. */
export async function remoteCard(target: string, opts: ResolveOptions = {}): Promise<unknown> {
  const client = await connectRemote(resolveRemote(target, opts));
  return AgentCard.toJSON(await client.getAgentCard());
}

/** Every configured remote with its card (fetched in parallel) or the error fetching it. */
export async function listRemotes(
  opts: { remotes?: Record<string, RemoteConfig> } = {},
): Promise<RemoteSummary[]> {
  const remotes = opts.remotes ?? loadRemotes();
  return Promise.all(
    Object.keys(remotes)
      .sort()
      .map(async (name) => {
        const config = remotes[name]!;
        let remote: Remote;
        try {
          remote = resolveRemote(name, { remotes });
        } catch (err) {
          return {
            name,
            url: config.url,
            header: config.header ?? "Authorization",
            token: false,
            error: errorMessage(err),
          };
        }
        const summary: RemoteSummary = {
          name,
          url: remote.url,
          header: remote.header,
          token: remote.token !== null,
        };
        try {
          const card = await (await connectRemote(remote)).getAgentCard();
          summary.card = {
            name: card.name,
            description: card.description,
            version: card.version,
            skills: card.skills.map((s) => ({
              id: s.id,
              name: s.name,
              description: s.description,
            })),
          };
        } catch (err) {
          summary.error = errorMessage(err);
        }
        return summary;
      }),
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
