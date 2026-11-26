import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ensureNodeOnPath, nodeStarts } from "../src/paths.ts";

const nodeDir = path.dirname(process.execPath);
const here = process.cwd();

describe("ensureNodeOnPath", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A directory holding an executable `node` that is this shell script. */
  function dirWithNode(script: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "swarm-node-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "node"), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(dir, "node"), 0o755);
    return dir;
  }

  /** `sh` source that runs this JavaScript on the running node, wherever that node is. */
  function runningNode(js: string): string {
    const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
    return `${quote(process.execPath)} -e ${quote(js)}`;
  }

  it("appends the running node's directory when PATH lacks it", () => {
    const env = { PATH: "/usr/bin:/bin" };
    ensureNodeOnPath(env);
    expect(env.PATH).toBe(`/usr/bin:/bin:${nodeDir}`);
    ensureNodeOnPath(env);
    expect(env.PATH).toBe(`/usr/bin:/bin:${nodeDir}`);
  });

  it("leaves an earlier node alone without a probe, and with one when it starts", () => {
    const other = dirWithNode("exit 0");
    const env = { PATH: `${other}:/usr/bin` };
    ensureNodeOnPath(env);
    expect(env.PATH).toBe(`${other}:/usr/bin:${nodeDir}`);
    ensureNodeOnPath(env, here);
    expect(env.PATH).toBe(`${other}:/usr/bin:${nodeDir}`);
  });

  it("puts the running node in front of an earlier node that cannot start", () => {
    // What a Homebrew node without its libraries does: dyld aborts it.
    const broken = dirWithNode("kill -ABRT $$");
    expect(nodeStarts(path.join(broken, "node"))).toBe(false);
    const env = { PATH: `${broken}:/usr/bin` };
    ensureNodeOnPath(env, here);
    expect(env.PATH).toBe(`${nodeDir}:${broken}:/usr/bin`);

    const listed = { PATH: `${broken}:${nodeDir}:/usr/bin` };
    ensureNodeOnPath(listed, here);
    expect(listed.PATH).toBe(`${nodeDir}:${broken}:/usr/bin`);
  });

  it("has nothing to probe when PATH is empty or holds no node", () => {
    const never = (): boolean => {
      throw new Error("probed");
    };
    const empty: NodeJS.ProcessEnv = {};
    ensureNodeOnPath(empty, here, never);
    expect(empty.PATH).toBe(nodeDir);

    const bare = mkdtempSync(path.join(os.tmpdir(), "swarm-node-"));
    dirs.push(bare);
    const env = { PATH: bare };
    ensureNodeOnPath(env, here, never);
    expect(env.PATH).toBe(`${bare}:${nodeDir}`);
  });

  it("takes a node that does not answer in time as one that cannot start", () => {
    // The running node as the slow one: no other program has to be there.
    const quick = dirWithNode(runningNode("process.exit(0)"));
    expect(nodeStarts(path.join(quick, "node"), undefined, 10_000)).toBe(true);

    // The shell ignores SIGTERM from its first line and waits ten seconds for its node, so
    // only a kill ends the probe at the deadline: one that asked it to end would take those ten.
    // The node ends once that shell is gone, so the kill leaves nothing running.
    const waits =
      "const shell = process.ppid;" +
      "setInterval(() => { if (process.ppid !== shell) process.exit(0); }, 100);" +
      "setTimeout(() => process.exit(0), 10_000);";
    const hung = dirWithNode(`trap '' TERM\n${runningNode(waits)}`);
    const began = Date.now();
    expect(nodeStarts(path.join(hung, "node"), undefined, 500)).toBe(false);
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(450);
    expect(took).toBeLessThan(5000);
  });

  it("probes in the folder the agent runs in", () => {
    // As a version manager's shim does: a node only where the folder names one.
    const shim = dirWithNode("[ -f .node-version ]");
    const project = mkdtempSync(path.join(os.tmpdir(), "swarm-node-"));
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), "swarm-node-"));
    dirs.push(project, elsewhere);
    writeFileSync(path.join(project, ".node-version"), "24\n");

    const inProject = { PATH: `${shim}:/usr/bin` };
    ensureNodeOnPath(inProject, project);
    expect(inProject.PATH).toBe(`${shim}:/usr/bin:${nodeDir}`);

    const outside = { PATH: `${shim}:/usr/bin` };
    ensureNodeOnPath(outside, elsewhere);
    expect(outside.PATH).toBe(`${nodeDir}:${shim}:/usr/bin`);
  });

  it("does not probe the running node itself", () => {
    const env = { PATH: `${nodeDir}:/usr/bin` };
    ensureNodeOnPath(env, here, () => {
      throw new Error("probed");
    });
    expect(env.PATH).toBe(`${nodeDir}:/usr/bin`);
  });
});
