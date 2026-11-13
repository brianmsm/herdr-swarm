import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  formatSSEEvent,
  Role,
  SSE_HEADERS,
  TaskState,
  type AgentCard,
  type Message,
} from "@a2a-js/sdk";
import {
  AgentEvent,
  DefaultRequestHandler,
  defaultServerCallContextBuilder,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  UnauthenticatedUser,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from "@a2a-js/sdk/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  authParameters,
  cardUrl,
  delegate,
  delegateCancel,
  delegateNoWait,
  delegateTask,
  delegateWait,
  listRemotes,
  loadRemotes,
  resolveRemote,
  type RemoteConfig,
} from "../src/a2a-client.ts";
import { remotesFile } from "../src/paths.ts";
import { sleep } from "./helpers.ts";

/**
 * A scripted A2A agent on the SDK's core handlers over node:http: it echoes
 * the text as one artifact; a text starting with "hold" stays WORKING until
 * the test releases it. Every POST's auth headers are recorded.
 */
class ScriptedExecutor implements AgentExecutor {
  readonly holds = new Map<string, () => void>();
  readonly cancelled = new Set<string>();

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    const message = ctx.userMessage;
    const text = message.parts
      .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
      .join("");
    const status = (state: TaskState): void =>
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state, message: undefined, timestamp: new Date().toISOString() },
          metadata: undefined,
        }),
      );
    bus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_SUBMITTED,
          message: undefined,
          timestamp: new Date().toISOString(),
        },
        artifacts: [],
        history: [message],
        metadata: undefined,
      }),
    );
    status(TaskState.TASK_STATE_WORKING);
    if (text.startsWith("hold")) {
      await new Promise<void>((resolve) => this.holds.set(taskId, resolve));
      this.holds.delete(taskId);
      if (this.cancelled.has(taskId)) return;
    }
    for (const [i, chunk] of ["echo: ", text].entries()) {
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId: "reply",
            name: "reply",
            description: "",
            parts: [
              {
                content: { $case: "text", value: chunk },
                metadata: undefined,
                filename: "",
                mediaType: "text/plain",
              },
            ],
            metadata: undefined,
            extensions: [],
          },
          append: i > 0,
          lastChunk: i === 1,
          metadata: undefined,
        }),
      );
    }
    status(TaskState.TASK_STATE_COMPLETED);
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    this.cancelled.add(taskId);
    bus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId: "",
        status: {
          state: TaskState.TASK_STATE_CANCELED,
          message: undefined,
          timestamp: new Date().toISOString(),
        },
        metadata: undefined,
      }),
    );
    this.holds.get(taskId)?.();
  }
}

let dir: string;
let server: http.Server;
let base: string;
let remotes: Record<string, RemoteConfig>;
const executor = new ScriptedExecutor();
const authSeen: { authorization?: string; "x-api-key"?: string }[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "herdr-swarm-a2a-client-"));
  const card: AgentCard = {
    name: "scripted",
    description: "echoes text",
    supportedInterfaces: [
      { url: "", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" },
    ],
    provider: undefined,
    version: "0.0.1",
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [],
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "echo",
        name: "Echo",
        description: "echoes",
        tags: [],
        examples: [],
        inputModes: [],
        outputModes: [],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
  const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  const rpc = new JsonRpcTransportHandler(handler);
  server = http.createServer((req, res) => {
    void (async () => {
      if (req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(await handler.getAgentCard()));
        return;
      }
      authSeen.push({
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(typeof req.headers["x-api-key"] === "string"
          ? { "x-api-key": req.headers["x-api-key"] }
          : {}),
      });
      let body = "";
      for await (const chunk of req) body += chunk;
      const version = req.headers["a2a-version"];
      const context = defaultServerCallContextBuilder({
        extensions: undefined,
        user: new UnauthenticatedUser(),
        headers: req.headers,
        requestedVersion: Array.isArray(version) ? version[0] : version,
      });
      const out = await rpc.handle(body, context);
      if (out && typeof (out as AsyncGenerator)[Symbol.asyncIterator] === "function") {
        // As the daemon does: the first event decides between a JSON error and SSE.
        const iterator = (out as AsyncGenerator)[Symbol.asyncIterator]();
        let first: IteratorResult<unknown>;
        try {
          first = await iterator.next();
        } catch (err) {
          const error = JsonRpcTransportHandler.mapToJSONRPCError(err);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error }));
          return;
        }
        res.writeHead(200, SSE_HEADERS);
        for (let next = first; !next.done; next = await iterator.next()) {
          res.write(formatSSEEvent(next.value));
        }
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  card.supportedInterfaces[0]!.url = `${base}/`;
  const tokenFile = path.join(dir, "b.token");
  writeFileSync(tokenFile, "tok-b\n");
  remotes = {
    a: { url: base, token: "tok-a" },
    b: { url: `${base}/`, tokenFile, header: "X-API-Key" },
    c: { url: base },
  };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

describe("remotes", () => {
  it("loads the remotes file and resolves names, URLs, tokens and headers", () => {
    const file = path.join(dir, "remotes.json");
    writeFileSync(file, JSON.stringify(remotes));
    expect(loadRemotes(file)).toEqual(remotes);
    expect(loadRemotes(path.join(dir, "missing.json"))).toEqual({});
    writeFileSync(file, JSON.stringify({ x: { url: base, header: "Cookie" } }));
    expect(() => loadRemotes(file)).toThrow(/header must be Authorization or X-API-Key/);
    writeFileSync(file, JSON.stringify({ x: {} }));
    expect(() => loadRemotes(file)).toThrow(/remote "x" needs a url/);
    writeFileSync(file, "{nope");
    expect(() => loadRemotes(file)).toThrow(/not JSON/);

    expect(resolveRemote("a", { remotes })).toEqual({
      name: "a",
      url: base,
      header: "Authorization",
      token: "tok-a",
    });
    expect(resolveRemote("b", { remotes })).toEqual({
      name: "b",
      url: `${base}/`,
      header: "X-API-Key",
      token: "tok-b",
    });
    expect(resolveRemote("c", { remotes })).toMatchObject({ token: null });
    expect(resolveRemote("a", { remotes, token: "override" }).token).toBe("override");
    expect(resolveRemote(`${base}/reviewer`, { remotes, token: "t" })).toEqual({
      name: `${base}/reviewer`,
      url: `${base}/reviewer`,
      header: "Authorization",
      token: "t",
    });
    expect(() => resolveRemote("zzz", { remotes })).toThrow(
      /unknown remote "zzz" \(known: a, b, c\)/,
    );
    expect(() => resolveRemote("zzz", { remotes: {} })).toThrow(/no remotes in/);
    // An object's own properties name no remote.
    expect(() => resolveRemote("toString", { remotes })).toThrow(/unknown remote "toString"/);
    expect(() => resolveRemote("constructor", { remotes: {} })).toThrow(/no remotes in/);

    expect(authParameters(resolveRemote("a", { remotes }))).toEqual({
      Authorization: "Bearer tok-a",
    });
    expect(authParameters(resolveRemote("b", { remotes }))).toEqual({ "X-API-Key": "tok-b" });
    expect(authParameters(resolveRemote("c", { remotes }))).toEqual({});
    // A role card keeps its path; the well-known path goes under it.
    expect(cardUrl(resolveRemote(`${base}/reviewer`, { remotes })).pathname).toBe(
      "/reviewer/.well-known/agent-card.json",
    );
    expect(cardUrl(resolveRemote("a", { remotes })).pathname).toBe("/.well-known/agent-card.json");
  });

  it("finds the remotes file through HERDR_SWARM_REMOTES, else XDG_CONFIG_HOME", () => {
    const saved = { ...process.env };
    try {
      process.env.HERDR_SWARM_REMOTES = "/x/remotes.json";
      expect(remotesFile()).toBe("/x/remotes.json");
      delete process.env.HERDR_SWARM_REMOTES;
      process.env.XDG_CONFIG_HOME = "/xdg";
      expect(remotesFile()).toBe("/xdg/herdr-swarm/remotes.json");
      delete process.env.XDG_CONFIG_HOME;
      process.env.HOME = "/home/me";
      expect(remotesFile()).toBe("/home/me/.config/herdr-swarm/remotes.json");
    } finally {
      process.env = saved;
    }
  });
});

describe("delegate", () => {
  it("settles with the artifact text and sends the configured auth header", async () => {
    authSeen.length = 0;
    const result = await delegate("a", "hello", { remotes });
    expect(result).toEqual({
      remote: "a",
      taskId: expect.any(String),
      contextId: expect.any(String),
      state: "COMPLETED",
      settled: true,
      reply: "echo: hello",
    });
    expect(authSeen).toEqual([{ authorization: "Bearer tok-a" }]);
    const viaKey = await delegate("b", "hi", { remotes });
    expect(viaKey).toMatchObject({ remote: "b", settled: true, reply: "echo: hi" });
    expect(authSeen.at(-1)).toEqual({ "x-api-key": "tok-b" });
    const noToken = await delegate(base, "yo", { remotes });
    expect(noToken).toMatchObject({ remote: base, reply: "echo: yo" });
    expect(authSeen.at(-1)).toEqual({});
    // One GetTask of a settled task.
    const again = await delegateTask("a", result.taskId!, { remotes });
    expect(again).toMatchObject({ state: "COMPLETED", settled: true, reply: "echo: hello" });
    // The same contextId travels with the next message.
    const next = await delegate("a", "more", { remotes, contextId: result.contextId! });
    expect(next.contextId).toBe(result.contextId);
    expect(next.taskId).not.toBe(result.taskId);
  });

  it("returns unsettled at the timeout and delegate_wait resumes the task", async () => {
    const started = Date.now();
    const pending = await delegate("a", "hold one", { remotes, timeoutSeconds: 0.3 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(pending).toEqual({
      remote: "a",
      taskId: expect.any(String),
      contextId: expect.any(String),
      state: "WORKING",
      settled: false,
      reply: null,
    });
    const taskId = pending.taskId!;
    expect(executor.holds.has(taskId)).toBe(true);
    // Still running: a short wait times out too, through the subscription.
    const stillRunning = await delegateWait("a", taskId, { remotes, timeoutSeconds: 0.3 });
    expect(stillRunning).toMatchObject({ taskId, state: "WORKING", settled: false, reply: null });

    const waiting = delegateWait("a", taskId, { remotes, timeoutSeconds: 10 });
    await sleep(200);
    executor.holds.get(taskId)!();
    expect(await waiting).toEqual({
      remote: "a",
      taskId,
      contextId: pending.contextId,
      state: "COMPLETED",
      settled: true,
      reply: "echo: hold one",
    });
    // A settled task refuses a subscription: delegate_wait falls back to GetTask.
    const settled = await delegateWait("a", taskId, { remotes, timeoutSeconds: 5 });
    expect(settled).toMatchObject({
      taskId,
      state: "COMPLETED",
      settled: true,
      reply: "echo: hold one",
    });
    await expect(delegateWait("a", "no-such-task", { remotes, timeoutSeconds: 1 })).rejects.toThrow(
      /not found/i,
    );
  });

  it("delegate_cancel cancels a running task", async () => {
    const pending = await delegate("a", "hold two", { remotes, timeoutSeconds: 0.3 });
    expect(pending.settled).toBe(false);
    const cancelled = await delegateCancel("a", pending.taskId!, { remotes });
    expect(cancelled).toEqual({ remote: "a", taskId: pending.taskId, state: "CANCELED" });
    const after = await delegateTask("a", pending.taskId!, { remotes });
    expect(after).toMatchObject({ state: "CANCELED", settled: true, reply: null });
  });

  it("delegateNoWait returns once the remote accepted the message", async () => {
    const accepted = await delegateNoWait("a", "hold three", { remotes });
    expect(accepted).toMatchObject({ remote: "a", taskId: expect.any(String), settled: false });
    expect(["SUBMITTED", "WORKING"]).toContain(accepted.state);
    await sleep(50);
    executor.holds.get(accepted.taskId!)!();
    const done = await delegateWait("a", accepted.taskId!, { remotes, timeoutSeconds: 5 });
    expect(done).toMatchObject({ state: "COMPLETED", reply: "echo: hold three" });
  });

  it("lists every remote with its card or the error reaching it", async () => {
    const list = await listRemotes({
      remotes: { ...remotes, dead: { url: "http://127.0.0.1:1" } },
    });
    expect(list.map((r) => r.name)).toEqual(["a", "b", "c", "dead"]);
    expect(list[0]).toEqual({
      name: "a",
      url: base,
      header: "Authorization",
      token: true,
      card: {
        name: "scripted",
        description: "echoes text",
        version: "0.0.1",
        skills: [{ id: "echo", name: "Echo", description: "echoes" }],
      },
    });
    expect(list[1]).toMatchObject({
      name: "b",
      header: "X-API-Key",
      token: true,
      card: { name: "scripted" },
    });
    expect(list[2]).toMatchObject({ name: "c", token: false });
    expect(list[3]).toMatchObject({ name: "dead", token: false, error: expect.any(String) });
    expect(list[3]!.card).toBeUndefined();
  });

  it("reads a bare message reply and the status message of a failed task", async () => {
    // A second scripted server: answers with a message, or fails with a reason.
    const executor2: AgentExecutor = {
      async execute(ctx, bus) {
        const text = ctx.userMessage.parts
          .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
          .join("");
        if (text === "fail") {
          const failure: Message = {
            messageId: "f1",
            contextId: ctx.contextId,
            taskId: ctx.taskId,
            role: Role.ROLE_AGENT,
            parts: [
              {
                content: { $case: "text", value: "no can do" },
                metadata: undefined,
                filename: "",
                mediaType: "text/plain",
              },
            ],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          };
          bus.publish(
            AgentEvent.task({
              id: ctx.taskId,
              contextId: ctx.contextId,
              status: {
                state: TaskState.TASK_STATE_FAILED,
                message: failure,
                timestamp: new Date().toISOString(),
              },
              artifacts: [],
              history: [],
              metadata: undefined,
            }),
          );
          return;
        }
        bus.publish(
          AgentEvent.message({
            messageId: "r1",
            contextId: ctx.contextId,
            taskId: "",
            role: Role.ROLE_AGENT,
            parts: [
              {
                content: { $case: "text", value: `plain ${text}` },
                metadata: undefined,
                filename: "",
                mediaType: "text/plain",
              },
            ],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          }),
        );
      },
      async cancelTask() {},
    };
    const card2: AgentCard = {
      name: "messenger",
      description: "",
      supportedInterfaces: [
        { url: "", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" },
      ],
      provider: undefined,
      version: "0",
      capabilities: {
        streaming: true,
        pushNotifications: false,
        extendedAgentCard: false,
        extensions: [],
      },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [],
      signatures: [],
    };
    const handler2 = new DefaultRequestHandler(card2, new InMemoryTaskStore(), executor2);
    const rpc2 = new JsonRpcTransportHandler(handler2);
    const server2 = http.createServer((req, res) => {
      void (async () => {
        if (req.method === "GET") return res.end(JSON.stringify(await handler2.getAgentCard()));
        let body = "";
        for await (const chunk of req) body += chunk;
        const context = defaultServerCallContextBuilder({
          extensions: undefined,
          user: undefined,
          headers: req.headers,
          requestedVersion: "1.0",
        });
        const out = await rpc2.handle(body, context);
        res.writeHead(200, SSE_HEADERS);
        for await (const event of out as AsyncGenerator) res.write(formatSSEEvent(event));
        res.end();
      })();
    });
    await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;
    card2.supportedInterfaces[0]!.url = `${url}/`;
    try {
      expect(await delegate(url, "words", { remotes })).toEqual({
        remote: url,
        taskId: null,
        contextId: expect.any(String),
        state: "COMPLETED",
        settled: true,
        reply: "plain words",
      });
      expect(await delegate(url, "fail", { remotes })).toEqual({
        remote: url,
        taskId: expect.any(String),
        contextId: expect.any(String),
        state: "FAILED",
        settled: true,
        reply: null,
        message: "no can do",
      });
    } finally {
      server2.closeAllConnections();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });
});

describe("remotes file lookup", () => {
  it("defaults to the XDG config directory", () => {
    mkdirSync(path.join(dir, "cfg"), { recursive: true });
    const saved = { ...process.env };
    try {
      delete process.env.HERDR_SWARM_REMOTES;
      process.env.XDG_CONFIG_HOME = path.join(dir, "cfg");
      expect(remotesFile()).toBe(path.join(dir, "cfg", "herdr-swarm", "remotes.json"));
      expect(loadRemotes()).toEqual({});
    } finally {
      process.env = saved;
    }
  });
});
