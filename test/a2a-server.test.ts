import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  Role,
  TaskState,
  type Artifact,
  type Message,
  type SendMessageRequest,
  type Task,
} from "@a2a-js/sdk";
import { ClientFactory, type Client, type RequestOptions } from "@a2a-js/sdk/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { stateName } from "../src/a2a-client.ts";
import { startA2aServer, type A2aServer } from "../src/a2a-server.ts";
import { parseReports, type Status } from "../src/osc.ts";
import { VERSION } from "../src/version.ts";
import { startFakeHc, type FakeHc, type FakeTerminal } from "./fake-hc.ts";
import { makeSandbox, sleep, type Sandbox } from "./helpers.ts";

let sb: Sandbox;
let fake: FakeHc;
let server: A2aServer;
let client: Client;
let auth: RequestOptions;
let savedEnv: NodeJS.ProcessEnv;
const statuses: Status[] = [];

/** The card as it travels: enough shape for the assertions. */
interface WireCard {
  name: string;
  skills: { id: string; name: string; description: string; tags: string[] }[];
  securitySchemes: Record<string, Record<string, unknown>>;
  securityRequirements: unknown[];
  [key: string]: unknown;
}

interface WireError {
  jsonrpc?: string;
  id?: unknown;
  error: { code: number; message: string };
}

/** A user message as the SDK's typed request. */
function request(
  text: string,
  ids: { contextId?: string; taskId?: string } = {},
): SendMessageRequest {
  const message: Message = {
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    contextId: ids.contextId ?? "",
    taskId: ids.taskId ?? "",
    role: Role.ROLE_USER,
    parts: [
      { content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" },
    ],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
  return { tenant: "", message, configuration: undefined, metadata: undefined };
}

function text(holder: Artifact | Message | undefined): string {
  return (holder?.parts ?? [])
    .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
    .join("");
}

function childNamed(name: string): FakeTerminal | undefined {
  return [...fake.state.terminals.values()].find((t) => t.name === name);
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(50);
  }
}

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env });
  const templates = path.join(fake.home, ".config", "herdr-core", "templates");
  mkdirSync(templates, { recursive: true });
  const template = (name: string, description: string, command: string): void =>
    writeFileSync(
      path.join(templates, `${name}.md`),
      `---\nname: ${name}\ndescription: ${description}\ncommand: ${command}\n---\nYou are ${name}.\n`,
    );
  template("reviewer", "Reviews code", "herdr-swarm run fake");
  template("crasher", "Exits on boom", "FAKE_EXIT_ON=boom exec herdr-swarm run fake");
  template("slow", "Takes a while", "FAKE_DELAY_MS=20000 exec herdr-swarm run fake");
  // The daemon's own terminal: this test process stands in for `hc run ... a2a serve`.
  const daemon = await fake.run(["sleep", "600"], ["--name", "a2a", "--label", "herdr.swarm=a2a"]);
  expect(daemon.address).toBe("t1");
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("HC_")) delete process.env[key];
  process.env.PATH = `${fake.binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.HOME = fake.home;
  process.env.HERDR_SWARM_CONFIG = sb.config;
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = fake.socketPath;
  process.env.HC_SCOPE = "fake";
  server = await startA2aServer({
    host: "127.0.0.1",
    port: 0,
    name: "test swarm",
    agent: "fake",
    idleTimeoutSeconds: 60,
    taskTimeoutSeconds: 60,
    tokenFile: path.join(sb.dir, "a2a.token"),
    onStatus: (status) => statuses.push(status),
  });
  auth = { serviceParameters: { Authorization: `Bearer ${server.token}` } };
  client = await new ClientFactory().createFromUrl(server.url);
});

afterAll(async () => {
  await server.close();
  process.env = savedEnv;
  await fake.close();
  sb.cleanup();
});

describe("herdr-swarm a2a serve", () => {
  it("serves the swarm card and one card per template, cacheable, without auth", async () => {
    const url = `${server.url}/.well-known/agent-card.json`;
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("max-age=300");
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    const card = (await res.json()) as WireCard;
    expect(card).toMatchObject({
      name: "test swarm",
      version: VERSION,
      supportedInterfaces: [
        { url: server.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      ],
      capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
    });
    expect(card.skills.map((s: { id: string }) => s.id).sort()).toEqual([
      "agent",
      "crasher",
      "reviewer",
      "slow",
    ]);
    expect(card.skills.find((s: { id: string }) => s.id === "reviewer")).toEqual({
      id: "reviewer",
      name: "reviewer",
      description: "Reviews code",
      tags: ["role"],
    });
    expect(card.skills.find((s: { id: string }) => s.id === "agent")).toMatchObject({
      name: "fake",
      tags: ["agent"],
    });
    expect(Object.keys(card.securitySchemes).sort()).toEqual(["apiKey", "bearer"]);
    expect(card.securitySchemes.bearer).toEqual({
      httpAuthSecurityScheme: { description: expect.any(String), scheme: "bearer" },
    });
    expect(card.securitySchemes.apiKey!.apiKeySecurityScheme).toMatchObject({
      location: "header",
      name: "X-API-Key",
    });
    expect(card.securityRequirements).toEqual([
      { schemes: { bearer: {} } },
      { schemes: { apiKey: {} } },
    ]);
    expect(card.securitySchemes).toBeDefined();

    const fresh = await fetch(url, { headers: { "if-none-match": etag } });
    expect(fresh.status).toBe(304);

    const role = (await (
      await fetch(`${server.url}/reviewer/.well-known/agent-card.json`)
    ).json()) as WireCard;
    expect(role).toMatchObject({
      name: "test swarm: reviewer",
      description: "Reviews code",
      supportedInterfaces: [{ url: `${server.url}/reviewer`, protocolVersion: "1.0" }],
    });
    expect(role.skills).toEqual([
      { id: "reviewer", name: "reviewer", description: "Reviews code", tags: ["role"] },
    ]);
    expect((await fetch(`${server.url}/nope/.well-known/agent-card.json`)).status).toBe(404);
    expect((await fetch(`${server.url}/a/b/.well-known/agent-card.json`)).status).toBe(404);
    // The SDK client reads the same card.
    expect((await client.getAgentCard()).name).toBe("test swarm");
  });

  it("refuses requests without the token, takes both headers, and answers /status", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "GetTask",
      params: { id: "nope" },
    });
    const post = (headers: Record<string, string>): Promise<Response> =>
      fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", "A2A-Version": "1.0", ...headers },
        body,
      });
    const denied = await post({});
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({
      error: { code: 401, message: expect.stringContaining("unauthorized") },
    });
    expect((await post({ Authorization: "Bearer nope" })).status).toBe(401);
    expect((await post({ "X-API-Key": `${server.token}x` })).status).toBe(401);
    const bearer = await post({ Authorization: `Bearer ${server.token}` });
    expect(bearer.status).toBe(200);
    // Authenticated: the SDK answers (task not found, -32001).
    expect(await bearer.json()).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32001 } });
    const key = await post({ "X-API-Key": server.token });
    expect(key.status).toBe(200);
    expect(await key.json()).toMatchObject({ id: 1, error: { code: -32001 } });

    // A body over the limit is answered, not just cut off.
    const big = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-Key": server.token },
      body: JSON.stringify({ pad: "x".repeat(4 * 1024 * 1024) }),
    });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: { code: 413 } });

    expect((await fetch(`${server.url}/status`)).status).toBe(401);
    const status = await fetch(`${server.url}/status`, { headers: { "X-API-Key": server.token } });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      name: "test swarm",
      version: VERSION,
      url: server.url,
      tokenFile: path.join(sb.dir, "a2a.token"),
      terminal: "t1",
      agent: "fake",
      roles: ["crasher", "reviewer", "slow"],
      tasks: [],
      children: [],
    });
    // An unknown role is a 404 only for callers that carry the token.
    expect((await fetch(`${server.url}/nope`, { method: "POST" })).status).toBe(401);
    expect(
      (
        await fetch(`${server.url}/nope`, {
          method: "POST",
          headers: { "X-API-Key": server.token },
        })
      ).status,
    ).toBe(404);
  });

  it("rejects a request without A2A-Version and a message with non-text parts", async () => {
    const send = (headers: Record<string, string>, parts: unknown[]): Promise<Response> =>
      fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${server.token}`,
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "SendMessage",
          params: { message: { messageId: "m1", role: "ROLE_USER", parts } },
        }),
      });
    const terminals = fake.state.terminals.size;
    const noVersion = (await (await send({}, [{ text: "hi" }])).json()) as WireError;
    expect(noVersion).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32009 } });
    expect(noVersion.error.message).toContain("'0.3'");
    const old = (await (
      await send({ "A2A-Version": "0.3" }, [{ text: "hi" }])
    ).json()) as WireError;
    expect(old.error.code).toBe(-32009);
    const url = (await (
      await send({ "A2A-Version": "1.0" }, [{ text: "a" }, { url: "http://x/y" }])
    ).json()) as WireError;
    expect(url).toMatchObject({
      id: 7,
      error: { code: -32602, message: "message part 1 is url; only text parts are supported" },
    });
    const data = (await (
      await send({ "A2A-Version": "1.0" }, [{ data: { a: 1 } }])
    ).json()) as WireError;
    expect(data.error.code).toBe(-32602);
    // Nothing was spawned for any of them.
    expect(fake.state.terminals.size).toBe(terminals);
  });

  let firstTask: Task;

  it("runs a blocking SendMessage as one turn of a child it spawns under its terminal", async () => {
    statuses.length = 0;
    firstTask = (await client.sendMessage(request("ping"), auth)) as Task;
    expect(firstTask.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(firstTask.artifacts).toHaveLength(1);
    expect(text(firstTask.artifacts[0])).toBe("pong");
    expect(firstTask.history.map((m) => text(m))).toEqual(["ping"]);
    const child = childNamed(`fake-${firstTask.contextId.slice(0, 8)}`)!;
    expect(child).toBeDefined();
    expect(child.argv.slice(0, 3)).toEqual(["herdr-swarm", "run", "fake"]);
    expect(child.parent).toBe("t1");
    expect(child.notify).toBe(false);
    expect(child.labels).toMatchObject({
      "herdr.swarm": "acp",
      "herdr.swarm.permissions": "bypass",
    });
    expect(child.turn).toBe(1);
    expect(statuses[0]).toEqual({ state: "working", msg: "1 task" });
    expect(statuses.at(-1)).toEqual({ state: "idle", msg: "0 tasks" });
    const got = await client.getTask({ tenant: "", id: firstTask.id }, auth);
    expect(got.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(server.status().children).toEqual([
      expect.objectContaining({
        contextId: firstTask.contextId,
        terminal: child.address,
        role: null,
        agent: "fake",
        busy: false,
      }),
    ]);
  });

  it("streams the events in order and reuses the child of a known contextId", async () => {
    const runs = fake.state.commands.filter((c) => c[0] === "run").length;
    const events: string[] = [];
    for await (const event of client.sendMessageStream(
      request("again", { contextId: firstTask.contextId }),
      auth,
    )) {
      const payload = event.payload!;
      if (payload.$case === "task") events.push(`task:${stateName(payload.value.status!.state)}`);
      else if (payload.$case === "statusUpdate")
        events.push(`status:${stateName(payload.value.status!.state)}`);
      else if (payload.$case === "artifactUpdate")
        events.push(`artifact:${text(payload.value.artifact)}:${payload.value.lastChunk}`);
    }
    expect(events).toEqual([
      "task:SUBMITTED",
      "status:WORKING",
      "artifact:pong:true",
      "status:COMPLETED",
    ]);
    expect(fake.state.commands.filter((c) => c[0] === "run")).toHaveLength(runs);
    expect(childNamed(`fake-${firstTask.contextId.slice(0, 8)}`)!.turn).toBe(2);
  });

  it("cancels a running task and shows it in /status meanwhile", async () => {
    const slow = await new ClientFactory().createFromUrl(
      server.url,
      "/slow/.well-known/agent-card.json",
    );
    expect((await slow.getAgentCard()).name).toBe("test swarm: slow");
    let taskId = "";
    for await (const event of slow.sendMessageStream(request("take your time"), auth)) {
      if (event.payload?.$case === "task") taskId = event.payload.value.id;
      if (
        event.payload?.$case === "statusUpdate" &&
        event.payload.value.status?.state === TaskState.TASK_STATE_WORKING
      )
        break;
    }
    expect(taskId).not.toBe("");
    let child: FakeTerminal | undefined;
    await until(() => {
      child = [...fake.state.terminals.values()].find(
        (t) => t.template === "slow" && t.status?.state === "working",
      );
      return child !== undefined;
    });
    expect(child!.name).toMatch(/^slow-/);
    // The task learns its terminal once the spawn returns; the child may be working before that.
    await until(() => server.status().tasks[0]?.terminal === child!.address);
    const status = (await (
      await fetch(`${server.url}/status`, { headers: { Authorization: `Bearer ${server.token}` } })
    ).json()) as { tasks: Record<string, unknown>[] };
    expect(status.tasks).toEqual([
      expect.objectContaining({ taskId, role: "slow", terminal: child!.address, state: "WORKING" }),
    ]);

    const cancelled = await slow.cancelTask({ tenant: "", id: taskId, metadata: undefined }, auth);
    expect(cancelled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(text(cancelled.status?.message)).toBe("cancelled by the client");
    await until(() => child!.status?.state !== "working");
    expect(child!.state).toBe("live");
    const got = await slow.getTask({ tenant: "", id: taskId }, auth);
    expect(got.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(server.status().tasks).toEqual([]);
    // A settled task cannot be cancelled again.
    await expect(
      client.cancelTask({ tenant: "", id: firstTask.id, metadata: undefined }, auth),
    ).rejects.toThrow(/not cancelable/i);
  });

  it("fails the task when the child dies during its turn", async () => {
    const crasher = await new ClientFactory().createFromUrl(
      server.url,
      "/crasher/.well-known/agent-card.json",
    );
    const task = (await crasher.sendMessage(request("boom"), auth)) as Task;
    expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(text(task.status?.message)).toMatch(/^the child (exited|reported an error)/);
    expect(task.artifacts).toEqual([]);
    // The next message in that context gets a fresh child.
    const again = (await crasher.sendMessage(
      request("hello", { contextId: task.contextId }),
      auth,
    )) as Task;
    expect(again.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(text(again.artifacts[0])).toBe("pong");
  });

  it("fails the task when the turn fails, instead of completing it empty", async () => {
    // The bridge broadcasts turn.end {stopReason: "error"} before its error
    // status: a wait settles as turn_end with stopReason error and no reply.
    writeFileSync(
      path.join(fake.home, ".config", "herdr-core", "templates", "flaky.md"),
      "---\nname: flaky\ndescription: Refuses some words\ncommand: FAKE_DELAY_MS=1500 FAKE_FAIL_ON=forbidden exec herdr-swarm run fake\n---\nYou are flaky.\n",
    );
    // Its own daemon: the shared one re-reads templates at most once per 5 s.
    const own = await startA2aServer({
      port: 0,
      name: "flaky swarm",
      agent: "fake",
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const flaky = await new ClientFactory().createFromUrl(
        own.url,
        "/flaky/.well-known/agent-card.json",
      );
      const task = (await flaky.sendMessage(request("say the forbidden word"), auth)) as Task;
      // The ACP SDK reports a thrown error as "Internal error": the bridge's status msg.
      expect(text(task.status?.message)).toBe("the turn failed: Internal error");
      expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(task.artifacts).toEqual([]);
      // The child lives on: the next message in the context completes.
      const next = (await flaky.sendMessage(
        request("hello", { contextId: task.contextId }),
        auth,
      )) as Task;
      expect(next.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(text(next.artifacts[0])).toBe("pong");
    } finally {
      await own.close();
    }
  }, 20_000);

  it("cancels the turn of a task that outlasts the task timeout", async () => {
    const own = await startA2aServer({
      port: 0,
      name: "impatient swarm",
      agent: "fake",
      taskTimeoutSeconds: 2,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const slow = await new ClientFactory().createFromUrl(
        own.url,
        "/slow/.well-known/agent-card.json",
      );
      const task = (await slow.sendMessage(request("take your time"), auth)) as Task;
      expect(task.status?.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(text(task.status?.message)).toBe("task timed out after 2 s");
      // The turn (20 s of it left) does not run on behind the failed task.
      const terminal = own.status().children.find((c) => c.contextId === task.contextId)!.terminal;
      const child = fake.state.terminals.get(terminal)!;
      await until(() => child.status?.state !== "working");
      expect(child.state).toBe("live");
    } finally {
      await own.close();
    }
  }, 20_000);

  it("kills a child idle past the idle timeout and spawns a fresh one next time", async () => {
    const reaper = await startA2aServer({
      port: 0,
      name: "reaper",
      agent: "fake",
      idleTimeoutSeconds: 0.3,
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      expect(reaper.token).toBe(server.token);
      const c = await new ClientFactory().createFromUrl(reaper.url);
      const first = (await c.sendMessage(request("ping"), auth)) as Task;
      expect(first.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      const child1 = childNamed(`fake-${first.contextId.slice(0, 8)}`)!;
      await until(() => child1.state === "finished", 5000);
      expect(reaper.status().children).toEqual([]);
      const second = (await c.sendMessage(
        request("ping", { contextId: first.contextId }),
        auth,
      )) as Task;
      expect(second.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(second.contextId).toBe(first.contextId);
      const child2 = [...fake.state.terminals.values()].find(
        (t) => t.name === child1.name && t.address !== child1.address,
      );
      expect(child2).toBeDefined();
      expect(child2!.state).toBe("live");
    } finally {
      await reaper.close();
    }
  });
});

describe("herdr-swarm a2a serve --legacy", () => {
  it("serves the 0.3 card and methods to clients without A2A-Version, 1.0 to the rest", async () => {
    const legacy = await startA2aServer({
      port: 0,
      name: "legacy swarm",
      agent: "fake",
      idleTimeoutSeconds: 60,
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
      legacy: true,
    });
    try {
      const cardUrl = `${legacy.url}/reviewer/.well-known/agent-card.json`;
      const old = await fetch(cardUrl);
      expect(old.headers.get("vary")).toBe("A2A-Version");
      expect(await old.json()).toMatchObject({
        name: "legacy swarm: reviewer",
        url: `${legacy.url}/reviewer`,
        preferredTransport: "JSONRPC",
        protocolVersion: "0.3",
        capabilities: { streaming: true, pushNotifications: false },
        skills: [{ id: "reviewer", name: "reviewer", description: "Reviews code", tags: ["role"] }],
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer" },
          apiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
        },
        security: [{ bearer: [] }, { apiKey: [] }],
        supportedInterfaces: [
          { url: `${legacy.url}/reviewer`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
          { url: `${legacy.url}/reviewer`, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
        ],
      });
      const current = (await (
        await fetch(cardUrl, { headers: { "A2A-Version": "1.0" } })
      ).json()) as WireCard;
      expect(current.protocolVersion).toBeUndefined();
      expect(current.supportedInterfaces).toHaveLength(2);
      expect(current.securitySchemes.bearer).toEqual({
        httpAuthSecurityScheme: { description: expect.any(String), scheme: "bearer" },
      });

      // A 0.3 client: `message/send` with 0.3 parts and no version header.
      const rpc = (
        method: string,
        params: unknown,
        headers: Record<string, string> = {},
      ): Promise<WireError & { result?: Record<string, unknown> }> =>
        fetch(`${legacy.url}/reviewer`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${legacy.token}`,
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method, params }),
        }).then((r) => r.json() as Promise<WireError & { result?: Record<string, unknown> }>);
      const message = (parts: unknown[]) => ({
        message: { kind: "message", messageId: "legacy-1", role: "user", parts },
      });
      const sent = await rpc("message/send", message([{ kind: "text", text: "ping" }]));
      expect(sent.result).toMatchObject({
        kind: "task",
        status: { state: "completed" },
        artifacts: [{ parts: [{ kind: "text", text: "pong" }] }],
      });
      const child = childNamed(`reviewer-${(sent.result!.contextId as string).slice(0, 8)}`);
      expect(child?.template).toBe("reviewer");
      const refused = await rpc("message/send", message([{ kind: "file", file: { uri: "x" } }]));
      expect(refused.error).toMatchObject({
        code: -32602,
        message: expect.stringContaining("part 0 is file"),
      });
      // The same daemon still speaks 1.0 to a client that asks for it.
      const modern = await rpc(
        "SendMessage",
        { message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text: "ping" }] } },
        { "A2A-Version": "1.0" },
      );
      expect(modern.result).toMatchObject({ task: { status: { state: "TASK_STATE_COMPLETED" } } });
      expect(legacy.status().children).toHaveLength(2);
    } finally {
      await legacy.close();
    }
  }, 20_000);
});

describe("role lookups", () => {
  it("authorizes before it looks a role up, and refreshes templates once per burst", async () => {
    const own = await startA2aServer({
      port: 0,
      name: "lookup swarm",
      agent: "fake",
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const templateRuns = (): number =>
        fake.state.commands.filter((c) => c[0] === "templates").length;
      const before = templateRuns();
      const denied = await fetch(`${own.url}/nope`, {
        method: "POST",
        headers: { "content-type": "application/json", "A2A-Version": "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }),
      });
      expect(denied.status).toBe(401);
      // Nobody unauthenticated makes the daemon run hc.
      expect(templateRuns()).toBe(before);

      const card = `${own.url}/zzz/.well-known/agent-card.json`;
      const [first, second] = await Promise.all([fetch(card), fetch(card)]);
      expect([first.status, second.status]).toEqual([404, 404]);
      expect((await fetch(card)).status).toBe(404);
      // One refresh for the burst: shared while in flight, then throttled.
      expect(templateRuns()).toBe(before + 1);
    } finally {
      await own.close();
    }
  });
});

describe("closing the daemon", () => {
  it("ends a running task as CANCELED without spinning on its child", async () => {
    const own = await startA2aServer({
      port: 0,
      name: "closing swarm",
      agent: "fake",
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    const slow = await new ClientFactory().createFromUrl(
      own.url,
      "/slow/.well-known/agent-card.json",
    );
    const events: string[] = [];
    const consumed = (async () => {
      for await (const event of slow.sendMessageStream(request("take your time"), auth)) {
        const payload = event.payload!;
        if (payload.$case === "statusUpdate") {
          const status = payload.value.status!;
          events.push(`${stateName(status.state)}:${text(status.message)}`);
        }
      }
    })();
    await until(() => own.status().tasks[0]?.terminal != null);
    const terminal = own.status().tasks[0]!.terminal!;
    await until(() => fake.get(terminal)?.status?.state === "working");
    const before = fake.state.commands.length;
    await own.close();
    await consumed;
    expect(events.at(-1)).toBe("CANCELED:daemon stopping");
    // One wait ended by the abort, then the kill's own lookups: no loop of `hc get`.
    const gets = fake.state.commands
      .slice(before)
      .filter((c) => c[0] === "get" && c[1] === terminal);
    expect(gets.length).toBeLessThan(6);
  }, 20_000);
});

describe("the idle reaper", () => {
  it("spares a child whose next message is already on its way", async () => {
    // Idle timeout just above the prompt latency: the child is eligible for the
    // reaper while the daemon is still looking it up and prompting it.
    const own = await startA2aServer({
      port: 0,
      name: "reaper swarm",
      agent: "fake",
      idleTimeoutSeconds: 0.1,
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const c = await new ClientFactory().createFromUrl(own.url);
      const first = (await c.sendMessage(request("ping"), auth)) as Task;
      expect(first.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      const terminal = own.status().children[0]!.terminal;
      for (let i = 0; i < 5; i++) {
        await sleep(60);
        const next = (await c.sendMessage(
          request(`again ${i}`, { contextId: first.contextId }),
          auth,
        )) as Task;
        expect(text(next.status?.message)).toBe("");
        expect(next.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
        expect(own.status().children.map((child) => child.terminal)).toEqual([terminal]);
      }
    } finally {
      await own.close();
    }
  }, 20_000);
});

describe("a child that starts its turn late", () => {
  it("is waited for rather than failed when the first wait finds it idle", async () => {
    // A plain TUI (no bridge): idle at startup, working only 1.5 s after its first
    // line, later than hc's own wait for the first message. The daemon's first
    // wait takes the hc path and settles "idle" with turn 0.
    const script = path.join(sb.dir, "tardy.js");
    writeFileSync(
      script,
      [
        'process.stdout.write("\\x1b]7501;state=idle:app=tardy\\x1b\\\\");',
        "let fired = false;",
        'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
        "  if (!line.trim() || fired) return;",
        "  fired = true;",
        "  setTimeout(() => {",
        '    process.stdout.write("\\x1b]7501;state=working:app=tardy\\x1b\\\\");',
        '    process.stdout.write("tardy got it\\n");',
        '    process.stdout.write("\\x1b]7501;state=done:app=tardy\\x1b\\\\");',
        "  }, 1500);",
        "});",
      ].join("\n"),
    );
    writeFileSync(
      path.join(fake.home, ".config", "herdr-core", "templates", "tardy.md"),
      `---\nname: tardy\ndescription: Works late\ncommand: "${process.execPath}" "${script}"\n---\nYou are tardy.\n`,
    );
    const own = await startA2aServer({
      port: 0,
      name: "patient swarm",
      agent: "fake",
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const tardy = await new ClientFactory().createFromUrl(
        own.url,
        "/tardy/.well-known/agent-card.json",
      );
      const task = (await tardy.sendMessage(request("look"), auth)) as Task;
      expect(text(task.status?.message)).toBe("");
      expect(task.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(text(task.artifacts[0])).toContain("tardy got it");
    } finally {
      await own.close();
    }
  }, 20_000);
});

describe("a message for a running task", () => {
  it("continues the turn: the text reaches the child and the task completes once", async () => {
    writeFileSync(
      path.join(fake.home, ".config", "herdr-core", "templates", "pokey.md"),
      "---\nname: pokey\ndescription: Takes a moment\ncommand: FAKE_DELAY_MS=1500 exec herdr-swarm run fake\n---\nYou are pokey.\n",
    );
    const own = await startA2aServer({
      port: 0,
      name: "joining swarm",
      agent: "fake",
      taskTimeoutSeconds: 30,
      tokenFile: path.join(sb.dir, "a2a.token"),
    });
    try {
      const pokey = await new ClientFactory().createFromUrl(
        own.url,
        "/pokey/.well-known/agent-card.json",
      );
      const states: string[] = [];
      let ids: { taskId: string; contextId: string } | null = null;
      let gotIds!: () => void;
      const haveIds = new Promise<void>((resolve) => (gotIds = resolve));
      const streamed = (async () => {
        for await (const event of pokey.sendMessageStream(request("first"), auth)) {
          const payload = event.payload!;
          if (payload.$case === "task") {
            ids = { taskId: payload.value.id, contextId: payload.value.contextId };
            gotIds();
          } else if (payload.$case === "statusUpdate") {
            states.push(stateName(payload.value.status!.state));
          }
        }
      })();
      await haveIds;
      await until(() => own.status().tasks[0]?.terminal != null);
      const terminal = own.status().tasks[0]!.terminal!;
      await until(() => fake.get(terminal)?.status?.state === "working");
      // The second message carries the running task's id: it joins that task.
      const joined = (await pokey.sendMessage(request("and this", ids!), auth)) as Task;
      expect(joined.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
      expect(joined.id).toBe(ids!.taskId);
      await streamed;
      expect(states).toEqual(["WORKING", "COMPLETED"]);
      const child = fake.get(terminal)!;
      expect(child.output).toContain("> and this");
      // Completed only once the queued turn ended: the bridge reports no `done`
      // between back-to-back turns, so the last report is the second turn's.
      expect(
        parseReports(child.output)
          .map((r) => r.state)
          .at(-1),
      ).toBe("done");
      expect(joined.artifacts).toHaveLength(1);
      expect(own.status().tasks).toEqual([]);
    } finally {
      await own.close();
    }
  }, 20_000);
});
