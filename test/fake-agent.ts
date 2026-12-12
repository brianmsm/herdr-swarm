/**
 * A minimal scripted ACP agent over stdio, for bridge tests.
 *
 * Env: FAKE_PERMISSION=1 asks for a permission each turn (2: two at once); FAKE_DELAY_MS=N
 * waits N ms before ending the turn (so `cancel` can be observed);
 * FAKE_ECHO=1 echoes the prompt as a user_message_chunk; FAKE_FAIL_ON=<text>
 * fails the prompt (a session/prompt error) when it contains that text; FAKE_EXIT_ON=<text>
 * exits the process with code 3 when a prompt contains that text;
 * FAKE_SET_MODE_DELAY_MS=N makes session/set_mode take N ms;
 * FAKE_RECORD_FILE=path writes the session/new params there as JSON;
 * FAKE_NO_CONFIG=1 offers no configOptions (session/set_config_option then
 * fails); FAKE_CONFIG_FAIL=<value> fails session/set_config_option for that
 * value; FAKE_CONFIG_UPDATE_ON=<text> switches the model to `large` and
 * sends a config_option_update when a prompt contains that text.
 *
 * FAKE_SESSION_MODELS=1 lists models the way Hermes Agent does: ACP session
 * models (`zai:glm-5.2` current, `zai:glm-5.3`) and `session/set_model`,
 * with no config options. It takes ids it does not list, except
 * FAKE_MODEL_FAIL=<id>, which it refuses; FAKE_MODEL_FILE=path records each
 * id it is set to, one per line.
 *
 * Its config options: `model` (category model; `small` and `medium` in the
 * group Fast, `large` in the group Big), `reasoning` (category
 * thought_level; low, medium, high, and without high while the model is
 * `small`), `mode` (category mode; the session's modes) and the boolean
 * `fast` (category model_config).
 *
 * FAKE_LATE_TEXT=<text> sends that text 100 ms (FAKE_LATE_DELAY_MS) after the turn's answer, a
 * word to an agent_message_chunk, with no turn running: as Claude's adapter
 * streams what Claude Code says by itself when a background task ends. Then,
 * as that adapter ends a model cycle, a usage_update with a cost, unless
 * FAKE_LATE_END=quiet: then nothing more. FAKE_LATE_TOOL=1 runs a tool call
 * for 600 ms between the words and the end.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

const SESSION = "fake-session-1";
const MODES = [
  { id: "normal", name: "Normal", description: "Asks for permission" },
  { id: "yolo", name: "YOLO", description: "Never asks" },
];
let mode = "normal";
let model = "medium";
let reasoning = "medium";
let fast = false;
const MODELS = ["small", "medium", "large"];
const sessionModels = process.env.FAKE_SESSION_MODELS === "1";
let sessionModel = "zai:glm-5.2";

function efforts(): string[] {
  return model === "small" ? ["low", "medium"] : ["low", "medium", "high"];
}

function configOptions(): SessionConfigOption[] {
  const value = (v: string) => ({ value: v, name: v[0]!.toUpperCase() + v.slice(1) });
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        {
          group: "fast",
          name: "Fast",
          options: [{ ...value("small"), description: "Quick answers" }, value("medium")],
        },
        { group: "big", name: "Big", options: [value("large")] },
      ],
    },
    {
      id: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: reasoning,
      options: efforts().map(value),
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: MODES.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: "fast",
      name: "Fast mode",
      category: "model_config",
      type: "boolean",
      currentValue: fast,
    },
  ];
}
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
    agentCapabilities: {
      ...(process.env.FAKE_RESUME === "1" ? { loadSession: true } : {}),
      sessionCapabilities: {
        close: {},
        ...(process.env.FAKE_RESUME === "1" ? { list: {}, additionalDirectories: {} } : {}),
      },
    },
    agentInfo: { name: "fake-agent", version: "0.0.1" },
  }))
  .onRequest(methods.agent.session.list, ({ params }) => {
    if (process.env.FAKE_RESUME !== "1") throw new Error("list unsupported");
    const cwd = params.cwd ?? process.cwd();
    return {
      sessions: [
        {
          sessionId: params.cursor ? "second-session" : SESSION,
          cwd,
          title: params.cursor ? "Second page" : "Historical conversation",
          updatedAt: "2026-01-01T00:00:00Z",
          additionalDirectories: [],
        },
      ],
      ...(params.cursor ? {} : { nextCursor: "page-two" }),
    };
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    if (process.env.FAKE_RESUME !== "1" || params.sessionId !== SESSION)
      throw new Error("unknown session");
    if (process.env.FAKE_RECORD_FILE)
      writeFileSync(
        process.env.FAKE_RECORD_FILE,
        JSON.stringify({ method: "load", ...params }, null, 2),
      );
    if (process.env.FAKE_RESUME_AGENT_FIRST === "1") {
      await update(client, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "compacted summary" },
      });
    } else {
      await update(client, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "historical " },
      });
      await update(client, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "one" },
      });
      await update(client, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "first reply" },
      });
      await update(client, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "historical two" },
      });
      await update(client, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "second reply" },
      });
    }
    const loadDelay = Number(process.env.FAKE_LOAD_DELAY_MS ?? 0);
    if (loadDelay > 0) await new Promise((r) => setTimeout(r, loadDelay));
    return {
      modes: { currentModeId: mode, availableModes: MODES },
      configOptions: configOptions(),
    };
  })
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
    return {
      sessionId: SESSION,
      modes: { currentModeId: mode, availableModes: MODES },
      ...(process.env.FAKE_NO_CONFIG === "1" || sessionModels
        ? {}
        : { configOptions: configOptions() }),
      ...(sessionModels
        ? {
            models: {
              currentModelId: sessionModel,
              availableModels: [
                { modelId: "zai:glm-5.2", name: "Z.AI · glm-5.2" },
                { modelId: "zai:glm-5.3", name: "Z.AI · glm-5.3" },
              ],
            },
          }
        : {}),
    };
  })
  .onRequest(
    "session/set_model",
    (params: unknown) => params as { sessionId: string; modelId: string },
    ({ params }) => {
      if (process.env.FAKE_MODEL_FAIL && params.modelId === process.env.FAKE_MODEL_FAIL) {
        throw new Error(`fake-agent refuses model ${params.modelId}`);
      }
      sessionModel = params.modelId;
      if (process.env.FAKE_MODEL_FILE)
        appendFileSync(process.env.FAKE_MODEL_FILE, `${sessionModel}\n`);
      return {};
    },
  )
  .onRequest(methods.agent.session.setConfigOption, async ({ params, client }) => {
    if (process.env.FAKE_NO_CONFIG === "1") throw new Error("no config options");
    const { configId, value } = params;
    if (process.env.FAKE_CONFIG_FAIL && value === process.env.FAKE_CONFIG_FAIL) {
      throw new Error(`fake-agent refuses ${configId}=${String(value)}`);
    }
    if (configId === "fast" && typeof value === "boolean") fast = value;
    else if (configId === "model" && typeof value === "string" && MODELS.includes(value)) {
      model = value;
      if (!efforts().includes(reasoning)) reasoning = "medium";
    } else if (configId === "reasoning" && typeof value === "string" && efforts().includes(value)) {
      reasoning = value;
    } else if (configId === "mode" && MODES.some((m) => m.id === value)) {
      mode = value as string;
      await update(client, { sessionUpdate: "current_mode_update", currentModeId: mode });
    } else throw new Error(`unknown config ${configId}=${String(value)}`);
    return { configOptions: configOptions() };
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

    if (process.env.FAKE_CONFIG_UPDATE_ON && text.includes(process.env.FAKE_CONFIG_UPDATE_ON)) {
      model = "large";
      await update(client, {
        sessionUpdate: "config_option_update",
        configOptions: configOptions(),
      });
    }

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

    const asks = process.env.FAKE_PERMISSION;
    if ((asks === "1" || asks === "2") && mode !== "yolo") {
      // "2": a second request is open while the first waits, as parallel tool calls ask.
      const second =
        asks === "2"
          ? client.request(methods.client.session.requestPermission, {
              sessionId: SESSION,
              toolCall: { toolCallId: "tc-second", title: "Second tool", kind: "execute" },
              options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
            })
          : null;
      const res = await client.request(methods.client.session.requestPermission, {
        sessionId: SESSION,
        toolCall: { toolCallId: id, title: "Fake tool", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const other = await second;
      if (res.outcome.outcome === "cancelled" || other?.outcome.outcome === "cancelled") {
        return { stopReason: "cancelled" };
      }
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
    const late = process.env.FAKE_LATE_TEXT;
    if (late) {
      const stop = signal;
      setTimeout(
        () => {
          void (async () => {
            const pace = Number(process.env.FAKE_LATE_PACE_MS ?? 0);
            for (const word of late.split(/(?= )/)) {
              await update(client, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: word },
              });
              if (pace > 0) await new Promise((r) => setTimeout(r, pace));
            }
            if (process.env.FAKE_LATE_CRASH === "1") {
              process.stderr.write("fake-agent: crashed in own turn\n");
              process.exit(4);
            }
            if (process.env.FAKE_LATE_TOOL === "1") {
              const toolCallId = `late-${turn}`;
              await update(client, {
                sessionUpdate: "tool_call",
                toolCallId,
                title: "Late tool",
                kind: "execute",
                status: "in_progress",
              });
              await sleep(600, stop);
              await update(client, {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: "completed",
              });
            }
            if (process.env.FAKE_LATE_END !== "quiet") {
              await update(client, {
                sessionUpdate: "usage_update",
                used: 1000,
                size: 200000,
                cost: { amount: 0.01, currency: "USD" },
              });
            }
          })();
        },
        Number(process.env.FAKE_LATE_DELAY_MS ?? 100),
      );
    }
    return { stopReason: "end_turn" };
  });

app.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
