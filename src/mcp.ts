/**
 * `herdr-swarm mcp`: the stdio MCP server the bridge injects into every
 * session, so an agent can spawn and drive other agents as sub-agents.
 * Logs go to stderr only; stdout is the protocol.
 */
import path from "node:path";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";

import { delegate, delegateCancel, delegateWait, listRemotes, loadRemotes } from "./a2a-client.ts";
import { listAgents } from "./agents.ts";
import { hcMachines, hcTemplates } from "./hc.ts";
import { remotesFile } from "./paths.ts";
import {
  answerPermission,
  cancel,
  kill,
  listSwarm,
  prompt,
  read,
  spawnChild,
  wait,
  whoami,
} from "./swarm.ts";
import { VERSION } from "./version.ts";

const SERVER_NAME = "herdr-swarm";
const DEFAULT_WAIT_SECONDS = 600;
const DEFAULT_READ_CHARS = 16_000;
/** A capped `wait` answers this long before the agent's own tool timeout. */
const TOOL_TIMEOUT_MARGIN_SECONDS = 10;
const MIN_WAIT_CAP_SECONDS = 5;

/**
 * The longest a `wait` may block, from `HERDR_SWARM_TOOL_TIMEOUT` (the seconds
 * the agent gives one tool call; the bridge sets it from the registry's
 * `mcpToolTimeout`), or null when unset: the agent would otherwise see a
 * timeout error instead of `settled: false`.
 */
export function waitCapSeconds(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.HERDR_SWARM_TOOL_TIMEOUT;
  if (!raw) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.max(MIN_WAIT_CAP_SECONDS, seconds - TOOL_TIMEOUT_MARGIN_SECONDS);
}

type ToolResult = CallToolResult;

/** The JSON of `value` as text, plus `structuredContent` when it is an object. */
function ok(value: unknown): ToolResult {
  const result: ToolResult = {
    content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }],
  };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    result.structuredContent = value as Record<string, unknown>;
  }
  return result;
}

function failed(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Wrap a handler so failures come back as `isError` results, never as thrown errors. */
function tool<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<ToolResult> {
  return async (args) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return failed(err);
    }
  };
}

const terminalArg = z.string().describe("hc terminal address, as returned by spawn or list");

const spawnSchema = z.object({
  agent: z
    .string()
    .optional()
    .describe("Registry agent to run under a bridge (see instructions). One of agent or template."),
  template: z
    .string()
    .optional()
    .describe(
      "hc template (a role): hc runs its command and types its body plus the task as the first message.",
    ),
  task: z.string().optional().describe("The first prompt."),
  name: z.string().optional().describe("Display name for the child terminal."),
  cwd: z
    .string()
    .optional()
    .describe("Working directory; relative paths resolve against this server's cwd."),
  permissions: z
    .enum(["bypass", "parent"])
    .optional()
    .describe(
      'bypass (default) auto-allows the child\'s tool calls; "parent" holds each one until you answer it with answer_permission (wait returns pendingPermissions).',
    ),
  show: z
    .boolean()
    .optional()
    .describe("Open a Herdr tab for the child (copies your herdr.space label)."),
  notify: z
    .boolean()
    .optional()
    .describe("Let hc type an exit note into your terminal when the child ends (default false)."),
  outlive: z
    .boolean()
    .optional()
    .describe("Keep the child running after your own terminal ends (default: it ends with you)."),
  on: z
    .string()
    .optional()
    .describe(
      "Run the child on another hc machine (see instructions); its terminal is <machine>/tX and the other tools take that address, and hc links it to your terminal across machines. herdr-swarm must be installed there (script/install-remote), else it is driven through hc at lower fidelity.",
    ),
});

// The return type is zod's inferred shape, so the handler's args stay typed.
function waitSchema(defaultSeconds: number) {
  return z.object({
    terminal: terminalArg.optional(),
    terminals: z
      .array(z.string())
      .optional()
      .describe("Several terminals: returns when the first settles."),
    timeoutSeconds: z
      .number()
      .optional()
      .describe(
        `Give up after this long with settled: false (default ${defaultSeconds}); call again to keep waiting.`,
      ),
  });
}

async function templateLines(): Promise<string[]> {
  try {
    return (await hcTemplates({ timeoutMs: 5000 }))
      .filter((t) => !t.error)
      .map((t) => `- ${t.name}${t.description ? `: ${t.description}` : ""}`);
  } catch {
    return [];
  }
}

/** The machines hc has added here, with their line; fetched once per instructions build. */
async function machineLines(): Promise<string[]> {
  try {
    return (await hcMachines({ timeoutMs: 5000 })).map(
      (m) => `- ${m.name}${m.state ? ` (${m.state})` : ""}${m.host ? `: ${m.host}` : ""}`,
    );
  } catch {
    return [];
  }
}

function agentLines(): string[] {
  try {
    return listAgents()
      .filter((a) => a.installed)
      .map((a) => `- ${a.name}`);
  } catch {
    return [];
  }
}

/** The configured remotes by name and URL; their cards are fetched by the `remotes` tool. */
function remoteLines(): string[] {
  try {
    return Object.entries(loadRemotes())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, remote]) => `- ${name}: ${remote.url}`);
  } catch {
    return [];
  }
}

/** What the agent reads about these tools: its terminal, the workflow, agents, templates and remotes. */
export async function buildInstructions(): Promise<string> {
  const me = whoami();
  const agents = agentLines();
  const templates = await templateLines();
  const machines = await machineLines();
  const remotes = remoteLines();
  const lines = [
    me
      ? `You run in herdr-core terminal ${me}. Children you spawn get it as their parent and end when your program ends unless outlive is set.`
      : "You are not inside a herdr-core terminal; spawned children have no parent.",
    "",
    "These tools run other coding agents as sub-agents, each in its own terminal.",
    "Workflow: spawn returns at once with the child's terminal; wait blocks until its turn ends, a permission is pending, it exits, or the timeout, and returns the reply; read gives the transcript; prompt sends a follow-up; kill ends it. list shows the swarm.",
    'With permissions "parent", wait returns pendingPermissions: answer each with answer_permission. show: true opens a Herdr tab for the child.',
    "",
    agents.length
      ? `Installed agents (spawn with agent):\n${agents.join("\n")}`
      : "No registry agents are installed.",
    templates.length
      ? `Templates (spawn with template; the body is the role prompt):\n${templates.join("\n")}`
      : "No templates are installed.",
    machines.length
      ? `Machines (spawn with on; the child's terminal is <machine>/tX):\n${machines.join("\n")}`
      : "No other machines are added here (hc machine add).",
    remotes.length
      ? `A2A remotes (delegate with remote; remotes shows their cards): agents outside this Herdr, each task a text in and a text reply out.\n${remotes.join("\n")}`
      : `No A2A remotes are configured (${remotesFile()}); delegate also takes a URL.`,
  ];
  return lines.join("\n");
}

export interface ServerOptions {
  /** Clamp every `wait` to this many seconds; see `waitCapSeconds`. */
  waitCap?: number | null;
}

export function createServer(instructions: string, opts: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions });
  const cap = opts.waitCap ?? null;
  const clampWait = (seconds: number): number => (cap === null ? seconds : Math.min(seconds, cap));
  const defaultWait = clampWait(DEFAULT_WAIT_SECONDS);

  server.registerTool(
    "spawn",
    {
      title: "Spawn a sub-agent",
      description:
        "Start an agent (under a herdr-swarm bridge) or an hc template in a new terminal under yours. Returns at once with the terminal; use wait to collect the result. Children end with your terminal unless outlive is true.",
      inputSchema: spawnSchema,
    },
    tool(async (args) => {
      const cwd = args.cwd ? path.resolve(process.cwd(), args.cwd) : undefined;
      return spawnChild({ ...args, ...(cwd ? { cwd } : {}) });
    }),
  );

  server.registerTool(
    "prompt",
    {
      title: "Prompt a sub-agent",
      description:
        "Queue a prompt on a terminal. A bridge answers {turn}; any other terminal is typed into with hc send and answers {started, status, turn}. Follow with wait.",
      inputSchema: z.object({ terminal: terminalArg, text: z.string() }),
    },
    tool((args) => prompt(args.terminal, args.text)),
  );

  server.registerTool(
    "wait",
    {
      title: "Wait for a sub-agent",
      description:
        "Block until a terminal settles: its turn ended with nothing queued (turn_end), it was never prompted (idle), a permission is pending (permission; answer with answer_permission), it reported an error, it exited, or (hc-driven terminals) some terminal sent a message to your own terminal (message, with from). settled: false means the timeout passed; call again. reply is the agent text of the last turn, capped; read gives more. With terminals, returns {results} when the first settles, with every terminal's last known state." +
        (cap === null
          ? ""
          : ` This server's wait is capped at ${cap} s (under your own tool-call timeout); call again to keep waiting.`),
      inputSchema: waitSchema(defaultWait),
    },
    tool(async (args) => {
      const targets = args.terminals ?? (args.terminal ? [args.terminal] : []);
      if (targets.length === 0) throw new Error("wait needs terminal or terminals");
      const results = await wait(targets, clampWait(args.timeoutSeconds ?? defaultWait));
      return args.terminals ? { results } : results[0];
    }),
  );

  server.registerTool(
    "read",
    {
      title: "Read a sub-agent's transcript",
      description:
        "The transcript of the last turns of a bridge (prompts, agent text, tool lines, stop reason), or the screen of any other terminal. Long output keeps the tail.",
      inputSchema: z.object({
        terminal: terminalArg,
        turns: z.number().int().positive().optional().describe("How many turns back (default 1)."),
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Cap on the text (default ${DEFAULT_READ_CHARS}).`),
      }),
    },
    tool((args) =>
      read(args.terminal, {
        turns: args.turns ?? 1,
        maxChars: args.maxChars ?? DEFAULT_READ_CHARS,
      }),
    ),
  );

  server.registerTool(
    "cancel",
    {
      title: "Cancel a sub-agent's turn",
      description:
        "Stop the running turn and drop queued prompts (a bridge), or press Esc/Ctrl-C (any other terminal). The agent stays alive.",
      inputSchema: z.object({ terminal: terminalArg }),
    },
    tool(async (args) => {
      await cancel(args.terminal);
      return null;
    }),
  );

  server.registerTool(
    "kill",
    {
      title: "End a sub-agent",
      description:
        "End a terminal's program. graceful (default true) asks a bridge to close its session first and falls back to hc kill after 5 s; false kills at once.",
      inputSchema: z.object({
        terminal: terminalArg,
        graceful: z.boolean().optional().describe("Close the session first (default true)."),
      }),
    },
    tool(async (args) => {
      await kill(args.terminal, args.graceful ?? true);
      return null;
    }),
  );

  server.registerTool(
    "list",
    {
      title: "List the swarm",
      description:
        "Every terminal in the swarm, parents before children with depth: bridges, template runs and anything started under them or under you. all: true includes finished terminals.",
      inputSchema: z.object({
        all: z.boolean().optional().describe("Include finished terminals."),
      }),
    },
    tool(async (args) => ({ terminals: await listSwarm({ all: args.all === true }) })),
  );

  server.registerTool(
    "answer_permission",
    {
      title: "Answer a held permission",
      description:
        'Answer a permission request a child in permissions "parent" mode is holding. requestId and the option ids come from wait\'s pendingPermissions.',
      inputSchema: z.object({
        terminal: terminalArg,
        requestId: z.string(),
        optionId: z
          .string()
          .describe("One of the request's options, e.g. allow_once or reject_once ids."),
      }),
    },
    tool(async (args) => {
      await answerPermission(args.terminal, args.requestId, args.optionId);
      return null;
    }),
  );

  const remoteArg = z
    .string()
    .describe("A remote name from the remotes file (see instructions) or an A2A agent URL.");
  const delegateTimeout = z
    .number()
    .optional()
    .describe(
      `Give up after this long with settled: false (default ${defaultWait}); the remote task keeps running: delegate_wait resumes it.`,
    );

  server.registerTool(
    "remotes",
    {
      title: "List A2A remotes",
      description:
        "The configured A2A remotes (agents outside this Herdr) with their card name, description and skills, or the error fetching the card.",
      inputSchema: z.object({}),
    },
    tool(async () => ({ remotes: await listRemotes() })),
  );

  server.registerTool(
    "delegate",
    {
      title: "Delegate to an A2A remote",
      description:
        "Send text to a remote A2A agent as a task and wait for its reply. Returns {remote, taskId, contextId, state, settled, reply}: settled is false at the timeout (the ids stay valid; call delegate_wait). Reuse contextId to continue the same conversation; taskId continues a task that asked for input." +
        (cap === null
          ? ""
          : ` This server's wait is capped at ${cap} s (under your own tool-call timeout).`),
      inputSchema: z.object({
        remote: remoteArg,
        text: z.string(),
        contextId: z.string().optional().describe("Continue an earlier conversation."),
        taskId: z.string().optional().describe("Answer a task in INPUT_REQUIRED."),
        timeoutSeconds: delegateTimeout,
      }),
    },
    tool((args) =>
      delegate(args.remote, args.text, {
        ...(args.contextId !== undefined ? { contextId: args.contextId } : {}),
        ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
        timeoutSeconds: clampWait(args.timeoutSeconds ?? defaultWait),
      }),
    ),
  );

  server.registerTool(
    "delegate_wait",
    {
      title: "Wait for a delegated task",
      description:
        "Resume waiting on a remote task (after delegate returned settled: false): subscribes to it, falling back to polling. Same result as delegate.",
      inputSchema: z.object({
        remote: remoteArg,
        taskId: z.string(),
        timeoutSeconds: delegateTimeout,
      }),
    },
    tool((args) =>
      delegateWait(args.remote, args.taskId, {
        timeoutSeconds: clampWait(args.timeoutSeconds ?? defaultWait),
      }),
    ),
  );

  server.registerTool(
    "delegate_cancel",
    {
      title: "Cancel a delegated task",
      description: "Cancel a remote task. Returns {remote, taskId, state}.",
      inputSchema: z.object({ remote: remoteArg, taskId: z.string() }),
    },
    tool((args) => delegateCancel(args.remote, args.taskId)),
  );

  return server;
}

/** Serve on stdio until stdin closes. */
export async function runMcp(): Promise<number> {
  const instructions = await buildInstructions();
  const server = createServer(instructions, { waitCap: waitCapSeconds() });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  await server.close().catch(() => undefined);
  return 0;
}
