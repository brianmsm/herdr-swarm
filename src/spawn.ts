import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

import { hcPath } from "./hc.ts";
import type { Permissions } from "./bridge.ts";
import { resolveTemplate } from "./template.ts";

/** Options shared by every `hc run` the swarm starts. */
export interface HcRunOptions {
  cwd?: string;
  space?: string;
  tab?: string;
  on?: string;
  name?: string;
  /** `--parent T`; hc defaults to the caller's own terminal. */
  parent?: string;
  /** `--no-notify`: hc must not type an exit note into the parent PTY. */
  noNotify?: boolean;
  /** `--outlive-parent`: keep running when the parent's program ends. */
  outlive?: boolean;
}

export interface SpawnOptions extends HcRunOptions {
  agent: string;
  task?: string;
  resume?: string;
  additionalDirectories?: string[];
  permissions?: Permissions;
  /** `--model`: a value of the agent's model option. */
  model?: string;
  /** `--effort`: a value of the agent's thought-level option. */
  effort?: string;
  /** `--shepherd`: the bridge watches its members and runs their events as turns. */
  shepherd?: boolean;
  /** `--gsd`, with `shepherd`: its TUI members' `done` events carry the GSD rules' suggestion. */
  gsd?: boolean;
  /** `--golden`, with `gsd`: the shepherd's bridge acts on the suggestions itself. */
  golden?: boolean;
  /** `--triage <spec>`, with `golden`: the veto's backend (`src/gsd/triage.ts`). */
  triage?: string;
  /** `run --mode`: the session mode set after `session/new`. */
  mode?: string;
  /** `run --name`: the bridge's display name (`name` is the hc terminal's). */
  displayName?: string;
  /** `false`: `run --no-swarm-tools`. */
  swarmTools?: boolean;
}

export interface ShepherdFlags {
  shepherd?: true;
  gsd?: true;
  golden?: true;
  triage?: string;
}

/** Each flag is an option of the one before it: `--shepherd [--gsd [--golden [--triage SPEC]]]`. */
export function shepherdFlags(values: {
  shepherd?: boolean | undefined;
  gsd?: boolean | undefined;
  golden?: boolean | undefined;
  triage?: string | undefined;
}): ShepherdFlags {
  const shepherd = values.shepherd === true;
  const gsd = values.gsd === true;
  const golden = values.golden === true;
  if (gsd && !shepherd) throw new Error("--gsd needs --shepherd");
  if (golden && !gsd) throw new Error("--golden needs --gsd");
  if (values.triage !== undefined && !golden) throw new Error("--triage needs --golden");
  return {
    ...(shepherd ? { shepherd: true } : {}),
    ...(gsd ? { gsd: true } : {}),
    ...(golden ? { golden: true } : {}),
    ...(values.triage !== undefined ? { triage: values.triage } : {}),
  };
}

export interface TemplateSpawnOptions extends HcRunOptions {
  template: string;
  task?: string;
}

/** `hc run --bg --json` plus the flags shared by agent and template spawns. */
function runPrefix(opts: HcRunOptions, cwd: string | undefined): string[] {
  const args = ["run", "--bg", "--json"];
  if (opts.on) args.push("--on", opts.on);
  if (opts.name) args.push("--name", opts.name);
  if (cwd) args.push("--cwd", cwd);
  if (opts.parent) args.push("--parent", opts.parent);
  if (opts.noNotify) args.push("--no-notify");
  if (opts.outlive) args.push("--outlive-parent");
  return args;
}

function resolveCwd(opts: HcRunOptions): string | undefined {
  return opts.cwd ? (opts.on ? opts.cwd : path.resolve(opts.cwd)) : undefined;
}

/**
 * hc reports a folder that is not there as the program not found
 * (`cannot start "herdr-swarm": No such file or directory`), so name the
 * folder before asking. Local only: with `on`, the path is another machine's.
 */
export function requireFolder(opts: Pick<HcRunOptions, "cwd" | "on">): void {
  if (!opts.cwd || opts.on) return;
  const dir = path.resolve(opts.cwd);
  let there = false;
  try {
    there = statSync(dir).isDirectory();
  } catch {
    /* not there */
  }
  if (!there) throw new Error(`no such folder: ${dir} (create it first, or pass another cwd)`);
}

function herdrLabels(opts: HcRunOptions): string[] {
  const args: string[] = [];
  if (opts.space) args.push("--label", `herdr.space=${opts.space}`);
  if (opts.tab) args.push("--label", `herdr.tab=${opts.tab}`);
  return args;
}

/** The `hc run` argument list that starts a bridge in a new terminal. */
export function buildSpawnArgs(opts: SpawnOptions): string[] {
  const cwd = resolveCwd(opts);
  const args = runPrefix(opts, cwd);
  args.push("--label", "herdr.swarm=acp", "--label", `herdr.swarm.agent=${opts.agent}`);
  args.push(...herdrLabels(opts));
  // `--opt=value` forms: a task that starts with "-" must not look like a flag.
  args.push("--", "herdr-swarm", "run", opts.agent);
  if (cwd) args.push(`--cwd=${cwd}`);
  if (opts.resume) args.push(`--resume=${opts.resume}`);
  for (const dir of opts.additionalDirectories ?? []) args.push(`--additional-directory=${dir}`);
  if (opts.permissions) args.push(`--permissions=${opts.permissions}`);
  if (opts.model) args.push(`--model=${opts.model}`);
  if (opts.effort) args.push(`--effort=${opts.effort}`);
  if (opts.mode !== undefined) args.push(`--mode=${opts.mode}`);
  if (opts.displayName !== undefined) args.push(`--name=${opts.displayName}`);
  if (opts.swarmTools === false) args.push("--no-swarm-tools");
  if (opts.shepherd) args.push("--shepherd");
  if (opts.shepherd && opts.gsd) args.push("--gsd");
  if (opts.shepherd && opts.gsd && opts.golden) args.push("--golden");
  if (opts.shepherd && opts.gsd && opts.golden && opts.triage) args.push(`--triage=${opts.triage}`);
  if (opts.task) args.push(`--task=${opts.task}`);
  return args;
}

/** The `hc run` argument list that starts a template; hc types the body plus the task. */
export function buildTemplateArgs(opts: TemplateSpawnOptions): string[] {
  const cwd = resolveCwd(opts);
  const args = runPrefix(opts, cwd);
  args.push(...herdrLabels(opts));
  args.push("--", opts.template);
  if (opts.task) args.push(opts.task);
  return args;
}

/**
 * `spawn <agent> --template NAME` as an ordinary agent spawn: the template's
 * body, framed, is the first prompt, and its bridge flags are merged under
 * the caller's (`template.ts`). The template is read on this machine, so
 * `on` is refused. Throws before anything is started.
 */
export async function templateSpawnOptions(
  opts: SpawnOptions & { template: string },
): Promise<SpawnOptions> {
  if (opts.on) {
    throw new Error(
      `--template reads the template on this machine; on ${opts.on}, start it with hc run --on ${opts.on} ${opts.template}`,
    );
  }
  const { template, task, shepherd, gsd, golden, triage, permissions, model, effort, ...rest } =
    opts;
  const resolved = await resolveTemplate(
    template,
    {
      agent: opts.agent,
      ...(permissions ? { permissions } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(shepherd ? { shepherd: true } : {}),
      ...(gsd ? { gsd: true } : {}),
      ...(golden ? { golden: true } : {}),
      ...(triage !== undefined ? { triage } : {}),
    },
    task,
  );
  const { shepherd: s, gsd: g, golden: o, triage: t, ...flags } = resolved.flags;
  return {
    ...rest,
    ...flags,
    ...shepherdFlags({ shepherd: s, gsd: g, golden: o, triage: t }),
    task: resolved.task,
  };
}

/** Run `hc run --bg --json ... -- herdr-swarm run ...` and pass hc's output through. */
export async function runSpawn(opts: SpawnOptions & { template?: string }): Promise<number> {
  const bin = hcPath();
  if (!bin) throw new Error("hc is not on PATH");
  requireFolder(opts);
  const { template, ...plain } = opts;
  const args = buildSpawnArgs(
    template !== undefined ? await templateSpawnOptions({ ...plain, template }) : plain,
  );
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "inherit", "inherit"], env: process.env });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
