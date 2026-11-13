import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { decodeExecOutput, hcExec, hcMachines, isRemote, splitAddress } from "../src/hc.ts";
import {
  forgetMachines,
  lacksSwarm,
  NoSwarmThere,
  probeSwarm,
  remoteOp,
  waitChunkSeconds,
} from "../src/remote.ts";
import { originName } from "../src/membership.ts";
import { SHEPHERD_LABEL, Watcher, type SwarmEvent } from "../src/shepherd.ts";
import {
  adopt,
  answerPermission,
  cancel,
  getConfig,
  kill,
  lastAgentText,
  listSwarm,
  prompt,
  read,
  release,
  requireInSwarm,
  setConfig,
  spawnChild,
  stopShepherd,
  wait,
} from "../src/swarm.ts";
import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { makeSandbox, sleep, type Sandbox } from "./helpers.ts";

/**
 * Put an `hc` in front of the fake's for one call: `exec` runs `onExec` (a
 * shell line) instead; everything else reaches the fake.
 */
async function withBrokenExec<T>(onExec: string, run: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(sb.dir, "broken-hc-"));
  writeFileSync(
    path.join(dir, "hc"),
    `#!/bin/sh\ncase "$1" in exec) ${onExec} ;; esac\nexec "${fake.binDir}/hc" "$@"\n`,
    { mode: 0o755 },
  );
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved ?? ""}`;
  try {
    return await run();
  } finally {
    process.env.PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

let sb: Sandbox;
let fake: FakeHc;
let savedEnv: NodeJS.ProcessEnv;

/** The local core's `exec --on <machine>` command lines so far, as the argv they ran. */
function execs(machine: string): string[][] {
  return fake.state.commands
    .filter((c) => c[0] === "exec" && c[2] === machine)
    .map((c) => c.slice(c.indexOf("--") + 1));
}

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, {
    env: sb.env,
    machines: { lab: {}, bare: { herdrSwarm: false }, homeonly: { herdrSwarm: false } },
  });
  // homeonly: herdr-swarm is not on the core's PATH, only where install-remote puts it.
  const wrapperDir = path.join(fake.machine("homeonly").home, ".local", "bin");
  mkdirSync(wrapperDir, { recursive: true });
  writeFileSync(
    path.join(wrapperDir, "herdr-swarm"),
    readFileSync(path.join(fake.binDir, "herdr-swarm")),
    { mode: 0o755 },
  );
  // Templates live on the machine that runs them.
  const templates = path.join(fake.machine("lab").home, ".config", "herdr-core", "templates");
  mkdirSync(templates, { recursive: true });
  writeFileSync(
    path.join(templates, "perm.md"),
    "---\nname: perm\ndescription: Asks first\ncommand: FAKE_PERMISSION=1 exec herdr-swarm run fake --permissions parent\n---\nYou ask first.\n",
  );
  writeFileSync(
    path.join(templates, "slow.md"),
    "---\nname: slow\ndescription: Takes a while\ncommand: FAKE_DELAY_MS=8000 exec herdr-swarm run fake\n---\nYou are slow.\n",
  );
  // The caller lives in the local t1.
  const parent = await fake.run(["sleep", "600"]);
  expect(parent.address).toBe("t1");
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("HC_")) delete process.env[key];
  process.env.PATH = `${fake.binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.HOME = fake.home;
  process.env.HERDR_SWARM_CONFIG = sb.config;
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = fake.socketPath;
  process.env.HC_SCOPE = "fake";
  forgetMachines();
});

afterAll(async () => {
  process.env = savedEnv;
  await fake.close();
  sb.cleanup();
});

describe("addresses and hc helpers", () => {
  it("tells remote addresses apart and reads the machine list", async () => {
    expect(isRemote("t7")).toBe(false);
    expect(isRemote("lab/t7")).toBe(true);
    expect(splitAddress("t7")).toEqual({ machine: null, terminal: "t7" });
    expect(splitAddress("lab/t7")).toEqual({ machine: "lab", terminal: "t7" });
    // Always base64, as hc gives it: "pong\n" is cG9uZwo=.
    expect(decodeExecOutput("cG9uZwo=")).toBe("pong\n");
    expect(decodeExecOutput(Buffer.from('{"a":1}\n').toString("base64"))).toBe('{"a":1}\n');
    expect(decodeExecOutput("")).toBe("");
    expect(decodeExecOutput(undefined)).toBe("");
    const machines = await hcMachines();
    expect(machines.map((m) => [m.name, m.state])).toEqual([
      ["lab", "connected"],
      ["bare", "connected"],
      ["homeonly", "connected"],
    ]);
  });

  it("runs a program on a machine through hc exec and decodes what it wrote", async () => {
    const res = await hcExec("lab", ["sh", "-c", "echo out; echo err >&2; exit 3"]);
    expect(res).toMatchObject({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
    // hc itself exits 0 for a failed program: the code is only in the JSON.
    const cli = await fake.cli(["exec", "--on", "lab", "--json", "--", "sh", "-c", "exit 3"]);
    expect(cli.code).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ code: 3, timed_out: false });
    const slow = await hcExec("lab", ["sleep", "5"], { timeoutSeconds: 1 });
    expect(slow.timedOut).toBe(true);
    expect(slow.code).toBeNull();
    await expect(hcExec("nope", ["true"])).rejects.toThrow(/unknown machine .*nope/);
    expect(await probeSwarm("lab")).toBe(true);
    expect(await probeSwarm("bare")).toBe(false);
    expect(lacksSwarm("bare")).toBe(true);
    // Both answers are remembered: a second probe runs nothing.
    const before = fake.state.commands.length;
    expect(await probeSwarm("lab")).toBe(true);
    expect(await probeSwarm("bare")).toBe(false);
    expect(fake.state.commands.slice(before).filter((c) => c[0] === "exec")).toEqual([]);
    forgetMachines();
    expect(lacksSwarm("bare")).toBe(false);
  });

  it("does not take a local hc failure mentioning 'not found' for a missing herdr-swarm", async () => {
    // hc itself dies (as on a timeout): Node's message carries the argv, prompt text
    // included. Only hc's own spawn_failed means the program is missing there.
    forgetMachines();
    const failing = withBrokenExec("kill -TERM $$", () =>
      remoteOp("lab/t1", "prompt", ["--", "the config file was not found"]),
    );
    await expect(failing).rejects.toThrow(/hc exec --on failed: Command failed/);
    await expect(failing).rejects.not.toBeInstanceOf(NoSwarmThere);
    expect(lacksSwarm("lab")).toBe(false);
  });
});

describe("a bridge on a machine", () => {
  let terminal: string;

  it("is spawned with hc run --on and driven through hc exec", async () => {
    const child = await spawnChild({
      agent: "fake",
      task: "ping",
      on: "lab",
      name: "worker",
      parent: "t1",
    });
    // hc links the child to the calling terminal across machines: no --parent sent.
    expect(child).toMatchObject({
      terminal: "lab/t1",
      agent: "fake",
      name: "worker",
      parent: "t1",
    });
    terminal = child.terminal;
    const run = fake.state.commands.find((c) => c[0] === "run" && c.includes("--on"))!;
    expect(run).not.toContain("--parent");
    expect(run.slice(run.indexOf("--on"), run.indexOf("--on") + 2)).toEqual(["--on", "lab"]);
    expect(run.slice(run.indexOf("--") + 1, run.indexOf("--") + 4)).toEqual([
      "herdr-swarm",
      "run",
      "fake",
    ]);
    const remote = fake.get(terminal)!;
    expect(remote.labels).toMatchObject({ "herdr.swarm": "acp", "herdr.swarm.agent": "fake" });
    expect(fake.machine("lab").terminals.get("t1")).toBe(remote);

    const [done] = await wait([terminal], 10);
    expect(done).toMatchObject({
      terminal,
      settled: true,
      reason: "turn_end",
      status: "done",
      turn: 1,
      reply: "pong",
    });
    expect(execs("lab").at(-1)!.slice(0, 4)).toEqual(["herdr-swarm", "wait", "t1", "--json"]);

    expect(await prompt(terminal, "again")).toEqual({ turn: 2 });
    expect(execs("lab").at(-1)).toEqual(["herdr-swarm", "prompt", "t1", "--json", "--", "again"]);
    const [second] = await wait([terminal], 10);
    expect(second).toMatchObject({ settled: true, turn: 2, reply: "pong" });

    const transcript = await read(terminal, { turns: 2 });
    expect(transcript.terminal).toBe(terminal);
    expect(transcript.text).toContain("> ping\n");
    expect(transcript.text).toContain("> again\n");
    expect(await lastAgentText(terminal)).toBe("pong");
    expect(execs("lab").at(-1)).toEqual([
      "herdr-swarm",
      "read",
      "t1",
      "--json",
      "--agent",
      "--max-chars",
      "1000000",
    ]);
    await cancel(terminal);
    expect(execs("lab").at(-1)).toEqual(["herdr-swarm", "cancel", "t1", "--json"]);
  }, 30_000);

  it("answers a permission held there and lists it with its machine and driver", async () => {
    const child = await spawnChild({ template: "perm", task: "ping", on: "lab" });
    expect(child.terminal).toBe("lab/t2");
    expect(execs("lab")).toContainEqual(["hc", "templates", "--json"]);
    const [blocked] = await wait([child.terminal], 10);
    expect(blocked).toMatchObject({ settled: true, reason: "permission", status: "blocked" });
    const request = blocked!.pendingPermissions[0]!;
    await answerPermission(child.terminal, request.requestId, "allow");
    expect(execs("lab").at(-1)).toEqual([
      "herdr-swarm",
      "answer",
      "t2",
      "--json",
      request.requestId,
      "allow",
    ]);
    const [after] = await wait([child.terminal], 10);
    expect(after).toMatchObject({ settled: true, reason: "turn_end", reply: "pong (allow)" });

    forgetMachines();
    const probesBefore = execs("lab").filter((argv) => argv[1] === "--version").length;
    const members = await listSwarm();
    // The probe is remembered: a second listing asks the machine nothing.
    await listSwarm();
    expect(execs("lab").filter((argv) => argv[1] === "--version")).toHaveLength(probesBefore + 1);
    const byTerminal = Object.fromEntries(members.map((m) => [m.terminal, m]));
    expect(byTerminal["lab/t1"]).toMatchObject({
      machine: "lab",
      driver: "exec",
      bridge: true,
      agent: "fake",
      name: "worker",
    });
    expect(byTerminal["lab/t2"]).toMatchObject({
      machine: "lab",
      driver: "exec",
      template: "perm",
    });
    await expect(spawnChild({ template: "nope", task: "x", on: "lab" })).rejects.toThrow(
      'unknown template "nope" on lab (known: perm, slow)',
    );
    await kill(child.terminal);
    expect(execs("lab").at(-1)).toEqual(["herdr-swarm", "kill", "t2", "--json"]);
    expect(fake.get(child.terminal)!.state).toBe("finished");
  }, 30_000);

  it("waits in slices under hc's exec cap and stops at the timeout or the signal", async () => {
    expect(waitChunkSeconds({})).toBe(590);
    expect(waitChunkSeconds({ HERDR_SWARM_WAIT_CHUNK_SECONDS: "1" })).toBe(1);
    expect(waitChunkSeconds({ HERDR_SWARM_WAIT_CHUNK_SECONDS: "9999" })).toBe(590);
    process.env.HERDR_SWARM_WAIT_CHUNK_SECONDS = "1";
    try {
      const slow = await spawnChild({ template: "slow", task: "take your time", on: "lab" });
      const before = execs("lab").length;
      const started = Date.now();
      const [pending] = await wait([slow.terminal], 2.5);
      expect(pending).toMatchObject({ terminal: slow.terminal, settled: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(6000);
      const slices = execs("lab")
        .slice(before)
        .filter((argv) => argv[1] === "wait");
      expect(slices.length).toBeGreaterThanOrEqual(2);
      for (const slice of slices) expect(slice.slice(4)).toEqual(["--timeout", "1"]);
      const execArgs = fake.state.commands.filter((c) => c[0] === "exec").at(-1)!;
      expect(execArgs.slice(0, 6)).toEqual(["exec", "--on", "lab", "--json", "--timeout", "11"]);

      // The caller's signal ends the slice loop, as a timeout would.
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const aborted = Date.now();
      const [cut] = await wait([slow.terminal], 60, { signal: controller.signal });
      expect(cut).toMatchObject({ settled: false, reason: "timeout" });
      expect(Date.now() - aborted).toBeLessThan(3000);

      const [done] = await wait([slow.terminal], 15);
      expect(done).toMatchObject({ settled: true, reason: "turn_end", reply: "pong" });
      await kill(slow.terminal, false);
    } finally {
      delete process.env.HERDR_SWARM_WAIT_CHUNK_SECONDS;
    }
  }, 40_000);

  it("still kills through hc when the exec of herdr-swarm kill fails", async () => {
    const child = await spawnChild({ agent: "fake", on: "lab" });
    const before = fake.state.commands.length;
    // hc itself fails the exec (an ssh error, say): the kill must not stop there.
    await withBrokenExec(
      'echo \'{"error":{"kind":"io","message":"ssh: connection reset"}}\' >&2; exit 1',
      () => kill(child.terminal),
    );
    expect(fake.state.commands.slice(before)).toContainEqual(["kill", child.terminal]);
    for (let i = 0; i < 50 && fake.get(child.terminal)!.state !== "finished"; i++) await sleep(100);
    expect(fake.get(child.terminal)!.state).toBe("finished");
    expect(lacksSwarm("lab")).toBe(false);
  }, 20_000);

  it("takes a parent on that machine bare and refuses one it cannot link", async () => {
    // A parent on the machine itself: hc resolves it there, so it goes bare.
    const under = await spawnChild({ agent: "fake", on: "lab", parent: terminal });
    expect(under.parent).toBe(terminal);
    // As hc shows parents: on the machine prefixed, the local caller bare, and
    // the machine itself keeps the caller qualified (`local/tX` in the fake).
    const get = async (address: string, machine = ""): Promise<{ parent: string | null }> =>
      JSON.parse((await fake.cli(["get", address, "--json"], undefined, machine)).stdout);
    expect((await get(under.terminal)).parent).toBe(terminal);
    expect((await get(terminal)).parent).toBe("t1");
    expect((await get(splitAddress(terminal).terminal, "lab")).parent).toBe("local/t1");
    const rows = (
      JSON.parse((await fake.cli(["ls", "--json"])).stdout) as {
        terminals: { address: string; parent: string | null }[];
      }
    ).terminals;
    expect(rows.find((r) => r.address === under.terminal)?.parent).toBe(terminal);
    expect(rows.find((r) => r.address === terminal)?.parent).toBe("t1");
    const run = fake.state.commands.filter((c) => c[0] === "run").at(-1)!;
    expect(run.slice(run.indexOf("--parent"), run.indexOf("--parent") + 2)).toEqual([
      "--parent",
      splitAddress(terminal).terminal,
    ]);
    const runs = fake.state.commands.filter((c) => c[0] === "run").length;
    await expect(spawnChild({ agent: "fake", on: "lab", parent: "t9" })).rejects.toThrow(
      "hc cannot link a child on lab to t9; spawn from that terminal",
    );
    await expect(spawnChild({ agent: "fake", on: "lab", parent: "bare/t1" })).rejects.toThrow(
      /cannot link a child on lab to bare\/t1/,
    );
    expect(fake.state.commands.filter((c) => c[0] === "run")).toHaveLength(runs);
    // The fake, as hc: an explicit --parent is looked up on that machine.
    const refused = await fake.cli([
      "run",
      "--bg",
      "--json",
      "--on",
      "lab",
      "--parent",
      "t99",
      "--",
      "sleep",
      "1",
    ]);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: { kind: "not_found" } });
    await kill(under.terminal, false);
  }, 30_000);
});

describe("a machine without herdr-swarm", () => {
  it("is driven through hc, at lower fidelity, and says so in ls", async () => {
    forgetMachines();
    const child = await spawnChild({ agent: "fake", task: "ping", on: "bare" });
    expect(child.terminal).toBe("bare/t1");
    const before = fake.state.commands.length;
    const [done] = await wait([child.terminal], 10);
    expect(done).toMatchObject({ terminal: child.terminal, settled: true, reason: "turn_end" });
    expect(done!.reply).toContain("pong");
    expect(lacksSwarm("bare")).toBe(true);
    const since = fake.state.commands.slice(before);
    // The name, then the wrapper: neither there, then hc itself.
    expect(since.filter((c) => c[0] === "exec").map((c) => c[c.indexOf("--") + 1])).toEqual([
      "herdr-swarm",
      ".local/bin/herdr-swarm",
    ]);
    expect(since.some((c) => c[0] === "wait" && c[1] === "bare/t1")).toBe(true);

    const sent = await prompt(child.terminal, "again");
    expect(sent).toMatchObject({ started: true });
    expect(fake.state.commands.at(-1)!.slice(0, 2)).toEqual(["send", "bare/t1"]);
    const [second] = await wait([child.terminal], 10);
    expect(second).toMatchObject({ settled: true, reason: "turn_end", turn: 2 });
    // The screen (hc read): the fake echoes nothing typed, so only the output shows.
    expect((await read(child.terminal)).text).toContain("pong");
    expect(await lastAgentText(child.terminal)).toContain("pong");
    await expect(answerPermission(child.terminal, "1", "allow")).rejects.toThrow(
      /herdr-swarm is not installed on bare/,
    );

    const members = await listSwarm();
    expect(members.find((m) => m.terminal === "bare/t1")).toMatchObject({
      machine: "bare",
      driver: "hc",
      bridge: true,
    });
    await cancel(child.terminal);
    expect(fake.state.commands.at(-1)).toEqual(["interrupt", "bare/t1"]);
    await kill(child.terminal);
    for (let i = 0; i < 50 && fake.get(child.terminal)!.state !== "finished"; i++) await sleep(100);
    expect(fake.get(child.terminal)!.state).toBe("finished");
  }, 30_000);

  it("is still driven through exec when only ~/.local/bin/herdr-swarm is there", async () => {
    forgetMachines();
    const child = await spawnChild({ agent: "fake", task: "ping", on: "homeonly" });
    const [done] = await wait([child.terminal], 10);
    expect(done).toMatchObject({
      terminal: child.terminal,
      settled: true,
      reason: "turn_end",
      reply: "pong",
    });
    // The bare name failed to start there; the wrapper, relative to the home, answered.
    expect(
      execs("homeonly")
        .map((argv) => argv[0])
        .slice(0, 2),
    ).toEqual(["herdr-swarm", ".local/bin/herdr-swarm"]);
    expect(await prompt(child.terminal, "again")).toEqual({ turn: 2 });
    // Remembered: no second try of the bare name.
    expect(execs("homeonly").filter((argv) => argv[0] === "herdr-swarm")).toHaveLength(1);
    expect(execs("homeonly").at(-1)![0]).toBe(".local/bin/herdr-swarm");
    expect(lacksSwarm("homeonly")).toBe(false);
    const members = await listSwarm();
    expect(members.find((m) => m.terminal === child.terminal)).toMatchObject({
      machine: "homeonly",
      driver: "exec",
    });
    await kill(child.terminal, false);
    expect(fake.get(child.terminal)!.state).toBe("finished");
  }, 30_000);

  it("gives one clear error when a machine or terminal is not there", async () => {
    await expect(prompt("nope/t1", "hi")).rejects.toThrow(/unknown machine .*nope/);
    await expect(wait(["lab/t99"], 1)).rejects.toThrow(/no terminal t99/);
    await expect(spawnChild({ agent: "fake", on: "nope" })).rejects.toThrow(
      /unknown machine .*nope/,
    );
  });
});

describe("a shepherd on a machine", () => {
  it("is stopped, and adopts and releases, through herdr-swarm there", async () => {
    writeFileSync(
      path.join(fake.machine("lab").home, ".config", "herdr-core", "templates", "shep.md"),
      "---\nname: shep\ndescription: Runs a group\ncommand: herdr-swarm run fake --shepherd\n---\nYou run a group.\n",
    );
    const shep = await spawnChild({ template: "shep", on: "lab" });
    const worker = await spawnChild({ agent: "fake", on: "lab" });
    const bare = (address: string): string => splitAddress(address).terminal;
    await wait([shep.terminal], 10);

    // Addresses go there bare and come back as they are written here.
    const member = await adopt(shep.terminal, worker.terminal);
    expect(member).toMatchObject({ terminal: worker.terminal, kind: "bridge", via: "adopted" });
    expect(execs("lab").at(-1)).toEqual([
      "herdr-swarm",
      "adopt",
      bare(shep.terminal),
      "--json",
      bare(worker.terminal),
    ]);
    expect(fake.get(worker.terminal)!.labels[SHEPHERD_LABEL]).toBe(bare(shep.terminal));

    expect(await stopShepherd(shep.terminal)).toEqual({
      interrupted: [worker.terminal],
      failed: [],
    });
    expect(execs("lab").at(-1)).toEqual(["herdr-swarm", "stop", bare(shep.terminal), "--json"]);
    expect(fake.get(shep.terminal)!.status).toMatchObject({ state: "idle", msg: "stopped" });

    await release(shep.terminal, worker.terminal);
    expect(fake.get(worker.terminal)!.labels[SHEPHERD_LABEL]).toBeUndefined();
    for (const t of [shep.terminal, worker.terminal]) expect(fake.get(t)!.state).toBe("live");

    // A shepherd there cannot be handed a terminal of another machine.
    await expect(adopt(shep.terminal, "t1")).rejects.toThrow(/t1 is not on lab/);
    await expect(stopShepherd(worker.terminal)).rejects.toThrow(/is not a shepherd/);
    await kill(shep.terminal, false);
    await kill(worker.terminal, false);
  }, 30_000);

  it("is adopted by a shepherd of this machine, under a label that names this machine", async () => {
    // The local t1 as a shepherd, watched from here.
    await fake.cli(["label", "t1", "herdr.swarm.role=shepherd"]);
    const events: SwarmEvent[] = [];
    const watcher = new Watcher("t1", { joinSettleMs: 200, onEvent: (e) => events.push(e) });
    watcher.start();
    await watcher.ready();
    const mine = `t1@${originName()}`;
    try {
      // Started from t1 it would be a child: a terminal with no parent is what gets adopted.
      const stray = (
        await fake.cli([
          "run",
          "--json",
          "--bg",
          "--on",
          "lab",
          "--no-parent",
          "--",
          "sleep",
          "600",
        ])
      ).stdout;
      const address = (JSON.parse(stray) as { address: string }).address;
      expect(splitAddress(address).machine).toBe("lab");

      // A bare label there names a terminal of that machine, not this shepherd.
      await fake.cli(["label", address, `${SHEPHERD_LABEL}=t1`]);
      await sleep(300);
      expect(watcher.members().map((m) => m.terminal)).not.toContain(address);
      await fake.cli(["label", address, `${SHEPHERD_LABEL}=`]);

      const member = await watcher.adopt(address);
      expect(member).toMatchObject({ terminal: address, via: "adopted" });
      expect(fake.get(address)!.labels[SHEPHERD_LABEL]).toBe(mine);
      expect(events.some((e) => e.type === "joined" && e.terminal === address)).toBe(true);
      // list names the shepherd as this machine addresses it, and the scope check agrees.
      const row = (await listSwarm()).find((m) => m.terminal === address);
      expect(row).toMatchObject({ shepherd: "t1", via: "adopted" });
      await expect(requireInSwarm(address, "prompt")).resolves.toBeUndefined();

      // The label of a shepherd on a machine that cannot be asked stands.
      await fake.cli(["label", address, `${SHEPHERD_LABEL}=t9@elsewhere`]);
      await sleep(300);
      expect(watcher.members().map((m) => m.terminal)).not.toContain(address);
      await expect(watcher.adopt(address)).rejects.toThrow(
        /shepherd on another machine \(t9@elsewhere\)/,
      );
      await fake.cli(["label", address, `${SHEPHERD_LABEL}=`]);

      await watcher.adopt(address);
      expect(await watcher.release(address)).toBe(true);
      expect(fake.get(address)!.labels[SHEPHERD_LABEL]).toBeUndefined();
      expect(fake.get(address)!.state).toBe("live");
      await fake.cli(["kill", address]);
    } finally {
      watcher.close();
      await fake.cli(["label", "t1", "herdr.swarm.role="]);
    }
  }, 30_000);

  it("is spawned on a model and has its config read and set through herdr-swarm there", async () => {
    const child = await spawnChild({ agent: "fake", on: "lab", model: "large", effort: "low" });
    const run = fake.state.commands.filter((c) => c[0] === "run" && c.includes("--on")).at(-1)!;
    expect(run.slice(run.indexOf("--") + 1)).toEqual([
      "herdr-swarm",
      "run",
      "fake",
      "--model=large",
      "--effort=low",
    ]);
    // Its socket is out of reach: the spawn does not say what it runs on.
    expect(child.model).toBeUndefined();
    const bare = child.terminal.split("/")[1]!;
    const current = (r: { config: { id: string; current: string | boolean }[] }) =>
      Object.fromEntries(r.config.map((o) => [o.id, o.current]));

    const shown = await getConfig(child.terminal);
    expect(shown.terminal).toBe(child.terminal);
    expect(current(shown)).toMatchObject({ model: "large", reasoning: "low" });
    expect(execs("lab").at(-1)).toEqual(["herdr-swarm", "config", bare, "--json"]);

    const set = await setConfig(child.terminal, "effort", "high");
    expect(set.terminal).toBe(child.terminal);
    expect(current(set)).toMatchObject({ model: "large", reasoning: "high" });
    expect(execs("lab").at(-1)).toEqual([
      "herdr-swarm",
      "config",
      bare,
      "--json",
      "--",
      "effort",
      "high",
    ]);
    await expect(setConfig(child.terminal, "model", "huge")).rejects.toThrow(
      /unknown value for model: huge/,
    );
    await kill(child.terminal, false);
  }, 30_000);
});
