/**
 * A minimal scripted ACP agent over stdio, for bridge tests.
 *
 * Env: FAKE_PERMISSION=1 asks for a permission each turn; FAKE_DELAY_MS=N
 * waits N ms before ending the turn (so `cancel` can be observed);
 * FAKE_ECHO=1 echoes the prompt as a user_message_chunk; FAKE_FAIL_ON=<text>
 * fails the prompt (a session/prompt error) when it contains that text; FAKE_EXIT_ON=<text>
 * exits the process with code 3 when a prompt contains that text;
 * FAKE_SET_MODE_DELAY_MS=N makes session/set_mode take N ms;
 * FAKE_RECORD_FILE=path writes the session/new params there as JSON.
 */
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

const SESSION = "fake-session-1";
const MODES = [
  { id: "normal", name: "Normal", description: "Asks for permission" },
  { id: "yolo", name: "YOLO", description: "Never asks" },
];
let mode = "normal";
let turn = 0;
let cancel: AbortController | null = null;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function update(client: AgentContext, update: SessionUpdate): Promise<void> {
  await client.notify(methods.client.session.update, { sessionId: SESSION, update });
}

const app = agent({ name: "fake-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { close: {} } },
    agentInfo: { name: "fake-agent", version: "0.0.1" },
  }))
  .onRequest(methods.agent.session.new, ({ params, client }) => {
    if (process.env.FAKE_RECORD_FILE) {
      writeFileSync(process.env.FAKE_RECORD_FILE, JSON.stringify(params, null, 2));
    }
    setTimeout(() => {
      void update(client, {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "help", description: "Show help" }],
      });
    }, 0);
    return { sessionId: SESSION, modes: { currentModeId: mode, availableModes: MODES } };
  })
  .onRequest(methods.agent.session.setMode, async ({ params, client }) => {
    if (!MODES.some((m) => m.id === params.modeId))
      throw new Error(`unknown mode ${params.modeId}`);
    const delay = Number(process.env.FAKE_SET_MODE_DELAY_MS ?? 0);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    mode = params.modeId;
    await update(client, { sessionUpdate: "current_mode_update", currentModeId: mode });
    return {};
  })
  .onRequest(methods.agent.session.close, () => ({}))
  .onNotification(methods.agent.session.cancel, () => {
    cancel?.abort();
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    turn += 1;
    const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (process.env.FAKE_EXIT_ON && text.includes(process.env.FAKE_EXIT_ON)) {
      process.stderr.write("fake-agent: exiting on request\n");
      process.exit(3);
    }
    cancel = new AbortController();
    const signal = cancel.signal;
    const id = `tc-${turn}`;

    if (process.env.FAKE_ECHO === "1") {
      await update(client, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
      });
    }
    await update(client, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "hmm" },
    });
    await update(client, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "po" },
    });
    await update(client, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ng" },
    });
    await update(client, {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "Fake tool",
      kind: "execute",
      status: "pending",
      rawInput: { text },
    });
    await update(client, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "ok" } }],
    });
    await update(client, {
      sessionUpdate: "plan",
      entries: [{ content: "Say pong", priority: "high", status: "completed" }],
    });

    if (process.env.FAKE_PERMISSION === "1" && mode !== "yolo") {
      const res = await client.request(methods.client.session.requestPermission, {
        sessionId: SESSION,
        toolCall: { toolCallId: id, title: "Fake tool", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      if (res.outcome.outcome === "cancelled") return { stopReason: "cancelled" };
      await update(client, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: ` (${res.outcome.optionId})` },
      });
    }

    const delay = Number(process.env.FAKE_DELAY_MS ?? 0);
    if (delay > 0) await sleep(delay, signal);
    if (signal.aborted) return { stopReason: "cancelled" };
    // After the delay, so a waiter connected meanwhile sees the turn end with
    // stopReason "error" before the bridge reports the error status, as live.
    if (process.env.FAKE_FAIL_ON && text.includes(process.env.FAKE_FAIL_ON)) {
      throw new Error(`fake-agent refuses ${process.env.FAKE_FAIL_ON}`);
    }
    return { stopReason: "end_turn" };
  });

app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
