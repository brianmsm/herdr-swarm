import type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PlanEntry,
  SessionConfigOption,
  SessionMode,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

import type { Status } from "./osc.ts";
import type { PreviewAttachment } from "./preview-ledger.ts";
import { decodeTail } from "./ring.ts";
import type { Member, SwarmEvent } from "./shepherd.ts";

export type Role = "user" | "agent" | "thought" | "tool";

/** Where a turn's prompt came from; `event` is a shepherd's batch of events. */
export type TurnSource = "stdin" | "socket" | "task" | "event";

/**
 * One transcript entry. Chunks merge into the last entry with the same turn
 * and role. A `tool` entry marks where a tool call first appeared (its `text`
 * is the title; details live in `State.toolCalls[toolCallId]`), so a late
 * client can interleave tool cards with the text around them.
 */
export interface Entry {
  turn: number;
  role: Role;
  text: string;
  toolCallId?: string;
  /** On the `user` entry the bridge wrote for a prompt: the turn's source. */
  source?: TurnSource;
}

/** `Event` in docs/bridge-protocol.md: what the watcher saw, numbered by the bridge. */
export interface ShepherdEvent extends SwarmEvent {
  id: number;
  /** The turn that delivered it; null while it is buffered. */
  batch: number | null;
  dropped?: true;
}

/** `Shepherd` in docs/bridge-protocol.md. */
export interface Shepherd {
  paused: boolean;
  members: Member[];
  /** Events buffered, not yet delivered. */
  pending: number;
  /** The most recent `SHEPHERD_EVENTS_CAP`, oldest first. */
  events: ShepherdEvent[];
}

export const SHEPHERD_EVENTS_CAP = 200;

export interface PermissionRequest {
  requestId: string;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
}

/** One value of a `select` option; `group` is the name of the group ACP listed it under. */
export interface ConfigValue {
  value: string;
  name: string;
  description?: string;
  group?: string;
}

/**
 * `ConfigOption` in docs/bridge-protocol.md: one ACP session config option,
 * normalised. A `boolean` option has no `options`.
 */
export interface ConfigOption {
  id: string;
  name: string;
  /** ACP's category (`model`, `thought_level`, `mode`, ...): the key that is the same across agents. */
  category: string | null;
  type: "select" | "boolean";
  current: string | boolean;
  options: ConfigValue[];
}

/** The names a caller may use instead of an option id, and the ACP category each stands for. */
export const CONFIG_ALIASES: Record<string, string> = {
  model: "model",
  effort: "thought_level",
};

/** ACP's `configOptions` as `ConfigOption[]`: groups flattened, the group's name kept on each value. */
export function normalizeConfig(options: SessionConfigOption[] | null | undefined): ConfigOption[] {
  const out: ConfigOption[] = [];
  for (const option of options ?? []) {
    const base = { id: option.id, name: option.name, category: option.category ?? null };
    if (option.type === "boolean") {
      out.push({ ...base, type: "boolean", current: option.currentValue, options: [] });
      continue;
    }
    const values: ConfigValue[] = [];
    const add = (
      o: { value: string; name: string; description?: string | null },
      group?: string,
    ) => {
      const value: ConfigValue = { value: o.value, name: o.name };
      if (o.description) value.description = o.description;
      if (group !== undefined) value.group = group;
      values.push(value);
    };
    for (const entry of option.options) {
      if ("options" in entry) for (const o of entry.options) add(o, entry.name);
      else add(entry);
    }
    out.push({ ...base, type: "select", current: option.currentValue, options: values });
  }
  return out;
}

/**
 * The option `key` names. The option id differs per agent, so an alias
 * (`model`, `effort`) is looked up by its category first; then `key` as an
 * id, then as a category.
 */
export function findConfigOption(config: ConfigOption[], key: string): ConfigOption | undefined {
  const category = Object.hasOwn(CONFIG_ALIASES, key) ? CONFIG_ALIASES[key] : undefined;
  return (
    (category ? config.find((o) => o.category === category) : undefined) ??
    config.find((o) => o.id === key) ??
    config.find((o) => o.category === key)
  );
}

/**
 * ACP's session models (`models` on `session/new`, set with `session/set_model`), which some
 * agents use instead of a `model` config option (Hermes Agent). Not typed by the SDK.
 */
export interface SessionModels {
  availableModels: { modelId: string; name: string; description?: string | null }[];
  currentModelId: string;
}

/** The id of the `model` option the bridge builds from an agent's session models. */
export const SESSION_MODEL_OPTION = "model";

/** Session models as a `model` select option, so callers set and read it like any other. */
export function sessionModelOption(models: SessionModels): ConfigOption {
  return {
    id: SESSION_MODEL_OPTION,
    name: "Model",
    category: "model",
    type: "select",
    current: models.currentModelId,
    options: models.availableModels.map((m) => ({
      value: m.modelId,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    })),
  };
}

/**
 * The model id to ask a session-models agent for: `value` itself when listed; else the one listed id
 * that is `value` under a provider prefix (`glm-5.4` → `zai:glm-5.4`); else `value` unlisted, since
 * such agents (Hermes) take ids their list leaves out.
 */
export function resolveSessionModel(
  option: ConfigOption,
  value: string,
): { modelId: string; listed: boolean } {
  if (option.options.some((v) => v.value === value)) return { modelId: value, listed: true };
  const prefixed = option.options.filter(
    (v) => v.value.endsWith(`:${value}`) || v.value.endsWith(`/${value}`),
  );
  if (prefixed.length === 1) return { modelId: prefixed[0]!.value, listed: true };
  return { modelId: value, listed: false };
}

/** Whether `value` looks like ACP session models (a list and a current id). */
export function isSessionModels(value: unknown): value is SessionModels {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SessionModels>;
  return (
    Array.isArray(v.availableModels) &&
    typeof v.currentModelId === "string" &&
    v.availableModels.every((m) => m && typeof m.modelId === "string")
  );
}

/** Optional, advertised after the ACP session has initialized. */
export interface FileAttachmentCapabilities {
  image: boolean;
  maxFiles: number;
  maxImageBytes: number;
  maxTotalImageBytes: number;
}

export interface State {
  fileAttachments?: FileAttachmentCapabilities;
  /** Display metadata reconstructed from the agent's native replay blocks. */
  replayAttachments?: Record<string, PreviewAttachment[]>;
  /** Only a local pane with the same app home may display the raster assets. */
  replayPreviewHome?: string;
  status: Status;
  sessionId: string | null;
  turn: number;
  running: boolean;
  queued: number;
  transcript: Entry[];
  /** ACP's ToolCall plus `turn`, the turn the call was first seen in. */
  toolCalls: Record<string, ToolCall & { turn: number }>;
  plan: PlanEntry[] | null;
  modes: { available: SessionMode[]; current: string | null };
  /** The agent's session config options (model, effort, ...); empty when it offers none. */
  config: ConfigOption[];
  commands: AvailableCommand[];
  pendingPermissions: PermissionRequest[];
  lastStopReason: string | null;
  error: string | null;
  /** Null when the bridge is not a shepherd. */
  shepherd: Shepherd | null;
}

/** `session.loaded`: the completed, bounded snapshot after native history replay. */
export interface SessionLoaded {
  state: State;
}

export const TRANSCRIPT_CAP = 2 * 1024 * 1024;

/** One line of text for a content block; non-text blocks become placeholders. */
export function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    case "resource_link":
      return `[${block.name ?? block.uri}]`;
    case "resource": {
      const res = block.resource as { uri?: string; text?: string };
      return "text" in res && typeof res.text === "string"
        ? res.text
        : `[${res.uri ?? "resource"}]`;
    }
    default:
      return "";
  }
}

/** The merged session snapshot: chunks folded into entries, tool calls merged, plan replaced. */
export class StateStore {
  readonly state: State = {
    status: { state: "idle" },
    sessionId: null,
    turn: 0,
    running: false,
    queued: 0,
    transcript: [],
    toolCalls: {},
    plan: null,
    modes: { available: [], current: null },
    config: [],
    commands: [],
    pendingPermissions: [],
    lastStopReason: null,
    error: null,
    shepherd: null,
  };

  private transcriptBytes = 0;
  /** Entries the bridge wrote itself for the prompt text; an agent echo replaces them. */
  private synthetic = new WeakSet<Entry>();

  private readonly cap: number;

  constructor(cap = TRANSCRIPT_CAP) {
    this.cap = cap;
  }

  snapshot(): State {
    return structuredClone(this.state);
  }

  /** Record the prompt text as a user entry before the agent sees it. */
  addUserTurn(turn: number, text: string, source?: TurnSource): void {
    const entry: Entry = { turn, role: "user", text };
    if (source) entry.source = source;
    this.synthetic.add(entry);
    this.push(entry);
  }

  /** An image-only replay must still have a user row, even without text. */
  ensureReplayUser(turn: number): void {
    const last = this.state.transcript.at(-1);
    if (!last || last.turn !== turn || last.role !== "user")
      this.push({ turn, role: "user", text: "" });
  }

  /** Apply one ACP `session/update`. Returns the text to print on the PTY, if any. */
  apply(update: SessionUpdate, turn: number): string | null {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return this.appendChunk(turn, "agent", blockText(update.content))
          ? blockText(update.content)
          : null;
      case "agent_thought_chunk":
        this.appendChunk(turn, "thought", blockText(update.content));
        return null;
      case "user_message_chunk":
        this.appendChunk(turn, "user", blockText(update.content));
        return null;
      case "tool_call": {
        const { sessionUpdate: _s, ...call } = update;
        const known = this.state.toolCalls[call.toolCallId];
        // An agent may send a call again (MiMo Code does, once it completes):
        // the same call in the turn it began in, not a second transcript entry.
        this.state.toolCalls[call.toolCallId] = { ...call, turn: known?.turn ?? turn };
        if (known) {
          const failedNow = call.status === "failed" && known.status !== "failed";
          return failedNow ? toolCallLine(call) : null;
        }
        this.push({ turn, role: "tool", text: call.title, toolCallId: call.toolCallId });
        return toolCallLine(call);
      }
      case "tool_call_update": {
        const { sessionUpdate: _s, toolCallId, ...fields } = update;
        const known = this.state.toolCalls[toolCallId];
        const existing = known ?? { toolCallId, title: toolCallId, turn };
        const wasFailed = existing.status === "failed";
        for (const [key, value] of Object.entries(fields)) {
          if (value !== undefined && value !== null)
            (existing as Record<string, unknown>)[key] = value;
        }
        this.state.toolCalls[toolCallId] = existing;
        if (!known) this.push({ turn, role: "tool", text: existing.title, toolCallId });
        // One line per tool call: at creation, or again when it fails.
        if (!known || (existing.status === "failed" && !wasFailed)) return toolCallLine(existing);
        return null;
      }
      case "plan":
        this.state.plan = update.entries;
        return null;
      case "available_commands_update":
        this.state.commands = update.availableCommands;
        return null;
      case "current_mode_update":
        this.setMode(update.currentModeId);
        return null;
      case "config_option_update":
        this.setConfig(update.configOptions);
        return null;
      default:
        return null;
    }
  }

  /**
   * Replace the config options with what the agent sent. A `mode` option
   * that names one of the session's modes moves `modes.current` with it.
   */
  setConfig(options: SessionConfigOption[] | null | undefined): void {
    this.state.config = normalizeConfig(options);
    // An agent on session models sends config updates without its model: keep the one built from them.
    if (this.sessionModels && !this.state.config.some((o) => o.category === "model")) {
      this.state.config.unshift(this.sessionModels);
    }
    const mode = this.state.config.find((o) => o.category === "mode");
    if (mode && typeof mode.current === "string") {
      const id = mode.current;
      if (this.state.modes.available.some((m) => m.id === id)) this.state.modes.current = id;
    }
  }

  /**
   * The `model` option built from ACP session models, when the agent lists its models that way and
   * offers no `model` config option. Null otherwise.
   */
  sessionModels: ConfigOption | null = null;

  /** Take the agent's session models as the `model` option (only when it offers no model option). */
  setSessionModels(models: SessionModels): void {
    if (this.state.config.some((o) => o.category === "model")) return;
    this.sessionModels = sessionModelOption(models);
    this.state.config.unshift(this.sessionModels);
  }

  /** `session/set_model` succeeded: the model option's current value, listed or not. */
  setSessionModel(modelId: string): void {
    if (this.sessionModels) this.sessionModels.current = modelId;
  }

  /** The session's mode changed: `modes.current`, and the `mode` config option when it offers the id. */
  setMode(modeId: string): void {
    this.state.modes.current = modeId;
    const mode = this.state.config.find((o) => o.category === "mode");
    if (mode && mode.options.some((v) => v.value === modeId)) mode.current = modeId;
  }

  private appendChunk(turn: number, role: Role, text: string): boolean {
    if (text === "") return false;
    const last = this.state.transcript.at(-1);
    if (last && last.turn === turn && last.role === role) {
      if (this.synthetic.has(last)) {
        this.synthetic.delete(last);
        this.transcriptBytes -= Buffer.byteLength(last.text);
        last.text = "";
      }
      last.text += text;
      this.transcriptBytes += Buffer.byteLength(text);
    } else {
      this.push({ turn, role, text });
    }
    this.trim();
    return true;
  }

  private push(entry: Entry): void {
    this.state.transcript.push(entry);
    this.transcriptBytes += Buffer.byteLength(entry.text);
    this.trim();
  }

  private trim(): void {
    let dropped = false;
    while (this.transcriptBytes > this.cap && this.state.transcript.length > 1) {
      const entry = this.state.transcript.shift()!;
      this.transcriptBytes -= Buffer.byteLength(entry.text);
      dropped = true;
    }
    // A single turn can outgrow the cap on its own: keep the tail of its text.
    if (this.transcriptBytes > this.cap && this.state.transcript.length === 1) {
      const only = this.state.transcript[0]!;
      const buf = Buffer.from(only.text, "utf8");
      only.text = decodeTail(buf.subarray(buf.length - this.cap));
      this.transcriptBytes = Buffer.byteLength(only.text);
      dropped = true;
    }
    if (!dropped) return;
    // Tool calls older than the oldest surviving turn have nothing to attach to.
    const oldest = this.state.transcript[0]?.turn;
    if (oldest === undefined) return;
    if (this.state.replayAttachments) {
      for (const turn of Object.keys(this.state.replayAttachments))
        if (Number(turn) < oldest) delete this.state.replayAttachments[turn];
    }
    for (const [id, call] of Object.entries(this.state.toolCalls)) {
      if (call.turn < oldest) delete this.state.toolCalls[id];
    }
  }
}

/** The PTY line for a tool call: `[kind] title (status)`. */
export function toolCallLine(call: ToolCall | ToolCallUpdate): string {
  const kind = call.kind ?? "tool";
  const title = call.title ?? call.toolCallId;
  const status = call.status ?? "pending";
  return `[${kind}] ${title} (${status})`;
}
