import type {
  AvailableCommand,
  ContentBlock,
  PermissionOption,
  PlanEntry,
  SessionMode,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

import type { Status } from "./osc.ts";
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

export interface State {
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
  commands: AvailableCommand[];
  pendingPermissions: PermissionRequest[];
  lastStopReason: string | null;
  error: string | null;
  /** Null when the bridge is not a shepherd. */
  shepherd: Shepherd | null;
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
        this.state.toolCalls[call.toolCallId] = { ...call, turn };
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
        this.state.modes.current = update.currentModeId;
        return null;
      default:
        return null;
    }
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
      only.text = buf
        .subarray(buf.length - this.cap)
        .toString("utf8")
        .replace(/^\uFFFD/, "");
      this.transcriptBytes = Buffer.byteLength(only.text);
      dropped = true;
    }
    if (!dropped) return;
    // Tool calls older than the oldest surviving turn have nothing to attach to.
    const oldest = this.state.transcript[0]?.turn;
    if (oldest === undefined) return;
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
