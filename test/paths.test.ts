import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ensureNodeOnPath, nodeStarts } from "../src/paths.ts";

const nodeDir = path.dirname(process.execPath);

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
    ensureNodeOnPath(env, true);
    expect(env.PATH).toBe(`${other}:/usr/bin:${nodeDir}`);
  });

  it("puts the running node in front of an earlier node that cannot start", () => {
    // What a Homebrew node without its libraries does: dyld aborts it.
    const broken = dirWithNode("kill -ABRT $$");
    expect(nodeStarts(path.join(broken, "node"))).toBe(false);
    const env = { PATH: `${broken}:/usr/bin` };
    ensureNodeOnPath(env, true);
    expect(env.PATH).toBe(`${nodeDir}:${broken}:/usr/bin`);

    const listed = { PATH: `${broken}:${nodeDir}:/usr/bin` };
    ensureNodeOnPath(listed, true);
    expect(listed.PATH).toBe(`${nodeDir}:${broken}:/usr/bin`);
  });

  it("has nothing to probe when PATH is empty or holds no node", () => {
    const never = (): boolean => {
      throw new Error("probed");
    };
    const empty: NodeJS.ProcessEnv = {};
    ensureNodeOnPath(empty, true, never);
    expect(empty.PATH).toBe(nodeDir);

    const bare = mkdtempSync(path.join(os.tmpdir(), "swarm-node-"));
    dirs.push(bare);
    const env = { PATH: bare };
    ensureNodeOnPath(env, true, never);
    expect(env.PATH).toBe(`${bare}:${nodeDir}`);
  });

  it("takes a node that does not answer in time as one that cannot start", () => {
    const hung = dirWithNode("exec sleep 30");
    expect(nodeStarts(path.join(hung, "node"), 200)).toBe(false);
  });

  it("does not probe the running node itself", () => {
    const env = { PATH: `${nodeDir}:/usr/bin` };
    ensureNodeOnPath(env, true, () => {
      throw new Error("probed");
    });
    expect(env.PATH).toBe(`${nodeDir}:/usr/bin`);
  });
});
