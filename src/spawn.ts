import { spawn } from "node:child_process";
import path from "node:path";

import { hcPath } from "./hc.ts";
import type { Permissions } from "./bridge.ts";

export interface SpawnOptions {
  agent: string;
  task?: string;
  cwd?: string;
  permissions?: Permissions;
  space?: string;
  tab?: string;
  on?: string;
  name?: string;
}

/** The `hc run` argument list that starts a bridge in a new terminal. */
export function buildSpawnArgs(opts: SpawnOptions): string[] {
  const args = ["run", "--bg", "--json"];
  if (opts.on) args.push("--on", opts.on);
  if (opts.name) args.push("--name", opts.name);
  const cwd = opts.cwd ? (opts.on ? opts.cwd : path.resolve(opts.cwd)) : undefined;
  if (cwd) args.push("--cwd", cwd);
  args.push("--label", "herdr.swarm=acp", "--label", `herdr.swarm.agent=${opts.agent}`);
  if (opts.space) args.push("--label", `herdr.space=${opts.space}`);
  if (opts.tab) args.push("--label", `herdr.tab=${opts.tab}`);
  // `--opt=value` forms: a task that starts with "-" must not look like a flag.
  args.push("--", "herdr-swarm", "run", opts.agent);
  if (cwd) args.push(`--cwd=${cwd}`);
  if (opts.permissions) args.push(`--permissions=${opts.permissions}`);
  if (opts.task) args.push(`--task=${opts.task}`);
  return args;
}

/** Run `hc run --bg --json ... -- herdr-swarm run ...` and pass hc's output through. */
export async function runSpawn(opts: SpawnOptions): Promise<number> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  const args = buildSpawnArgs(opts);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "inherit", "inherit"], env: process.env });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
