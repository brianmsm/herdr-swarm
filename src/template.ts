/**
 * `spawn <agent> --template NAME`: a role template run on any agent. hc runs
 * a template's own `command:` (one agent), so the swarm reads the template
 * itself: the body becomes the first prompt, framed as hc frames it, and the
 * bridge flags of its `herdr-swarm run` command are merged with the caller's.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { hcGet, hcTemplates } from "./hc.ts";
import { homeDir } from "./paths.ts";
import type { Permissions } from "./bridge.ts";

/** Where hc reads templates: `~/.config/herdr-core/templates/<name>.md`. */
export function templatesDir(): string {
  return path.join(homeDir(), ".config", "herdr-core", "templates");
}

export interface TemplateFile {
  name: string;
  command: string;
  body: string;
}

/** A template file: `---` frontmatter (`name`, `description`, `command`), then the body. */
export function parseTemplateFile(raw: string, fallbackName: string): TemplateFile {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) throw new Error("it has no frontmatter");
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  if (!fields.command) throw new Error("its frontmatter has no command");
  return { name: fields.name || fallbackName, command: fields.command, body: m[2]!.trim() };
}

/** Split a command line into words: whitespace, single and double quotes, backslash. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!))
        word += line[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && i + 1 < line.length) {
      word += line[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote) throw new Error("an unclosed quote");
  if (inWord) words.push(word);
  return words;
}

/** The bridge flags a template's `herdr-swarm run <agent> ...` command sets. */
export interface TemplateCommand {
  agent: string;
  permissions?: Permissions;
  model?: string;
  effort?: string;
  mode?: string;
  /** `run --name`: the bridge's display name. */
  displayName?: string;
  swarmTools?: boolean;
  shepherd?: boolean;
  gsd?: boolean;
  golden?: boolean;
  triage?: string;
}

/**
 * Read a template's `command:`. Only a bridge (`herdr-swarm run <agent> ...`)
 * can take another agent; `--cwd` and `--task` are refused, `spawn` sets both.
 */
export function parseTemplateCommand(command: string, name: string): TemplateCommand {
  let words: string[];
  try {
    words = splitWords(command);
  } catch (err) {
    throw new Error(`template "${name}": its command has ${(err as Error).message}`, {
      cause: err,
    });
  }
  if (path.basename(words[0] ?? "") !== "herdr-swarm" || words[1] !== "run" || !words[2]) {
    throw new Error(
      `template "${name}" runs \`${command}\`, not a herdr-swarm bridge, so it cannot take another agent; start it with hc run ${name}`,
    );
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: words.slice(3),
      allowNegative: true,
      options: {
        cwd: { type: "string" },
        task: { type: "string" },
        permissions: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        mode: { type: "string" },
        name: { type: "string" },
        "swarm-tools": { type: "boolean" },
        shepherd: { type: "boolean" },
        gsd: { type: "boolean" },
        golden: { type: "boolean" },
        triage: { type: "string" },
      },
    }).values;
  } catch (err) {
    throw new Error(`template "${name}": ${(err as Error).message} in \`${command}\``, {
      cause: err,
    });
  }
  for (const flag of ["cwd", "task"] as const) {
    if (parsed[flag] !== undefined) {
      throw new Error(`template "${name}" sets --${flag}; with --template, spawn sets it`);
    }
  }
  const perm = parsed.permissions;
  if (perm !== undefined && perm !== "bypass" && perm !== "parent") {
    throw new Error(`template "${name}": --permissions must be bypass or parent, not ${perm}`);
  }
  return {
    agent: words[2],
    ...(perm !== undefined ? { permissions: perm } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
    ...(parsed.name !== undefined ? { displayName: parsed.name } : {}),
    ...(parsed["swarm-tools"] !== undefined ? { swarmTools: parsed["swarm-tools"] } : {}),
    ...(parsed.shepherd ? { shepherd: true } : {}),
    ...(parsed.gsd ? { gsd: true } : {}),
    ...(parsed.golden ? { golden: true } : {}),
    ...(parsed.triage !== undefined ? { triage: parsed.triage } : {}),
  };
}

/** The flags `spawn` itself was given, before a template is merged in. */
export interface CliSpawnFlags {
  agent: string;
  permissions?: Permissions;
  model?: string;
  effort?: string;
  shepherd?: boolean;
  gsd?: boolean;
  golden?: boolean;
  triage?: string;
}

export type MergedFlags = Omit<TemplateCommand, "agent"> & { agent: string };

/**
 * The template's flags under the caller's: a value flag given to `spawn`
 * (`--permissions`, `--model`, `--effort`, `--triage`) wins; a template's
 * `--shepherd`, `--gsd` and `--golden` stay on (`spawn` can add them, not
 * take them away); `--mode`, `--name` and `--no-swarm-tools` come from the
 * template only. The template's `--model`, `--effort` and `--mode` name
 * values of its own agent, so they are dropped when `spawn` names another.
 */
export function mergeTemplateFlags(cli: CliSpawnFlags, t: TemplateCommand): MergedFlags {
  const same = cli.agent === t.agent;
  const model = cli.model ?? (same ? t.model : undefined);
  const effort = cli.effort ?? (same ? t.effort : undefined);
  const mode = same ? t.mode : undefined;
  const permissions = cli.permissions ?? t.permissions;
  const triage = cli.triage ?? t.triage;
  return {
    agent: cli.agent,
    ...(permissions ? { permissions } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(t.displayName !== undefined ? { displayName: t.displayName } : {}),
    ...(t.swarmTools !== undefined ? { swarmTools: t.swarmTools } : {}),
    ...(cli.shepherd || t.shepherd ? { shepherd: true } : {}),
    ...(cli.gsd || t.gsd ? { gsd: true } : {}),
    ...(cli.golden || t.golden ? { golden: true } : {}),
    ...(triage !== undefined ? { triage } : {}),
  };
}

/**
 * The first prompt, as hc frames a template's: the body, a blank line, the
 * task, inside `<hc from="t3 lead" reach="hc send t3 when done or stuck">`
 * when there is a calling terminal. Without one there is nobody to reach,
 * so the text goes unwrapped.
 */
export function templatePrompt(
  body: string,
  task: string | undefined,
  caller: { address: string; name?: string | null } | null,
): string {
  const text = [body, task ?? ""].filter((s) => s !== "").join("\n\n");
  if (!caller) return text;
  const from = caller.name ? `${caller.address} ${caller.name}` : caller.address;
  return `<hc from="${from}" reach="hc send ${caller.address} when done or stuck">${text}</hc>`;
}

export interface ResolvedTemplate {
  flags: MergedFlags;
  /** The whole first prompt: body and task, framed. */
  task: string;
}

/**
 * Resolve `spawn <agent> --template NAME`: hc must know the template and
 * report no error for it; its file here supplies the body and the command.
 * Throws before anything is started.
 */
export async function resolveTemplate(
  name: string,
  cli: CliSpawnFlags,
  task: string | undefined,
): Promise<ResolvedTemplate> {
  const listed = await hcTemplates();
  const entry = listed.find((t) => t.name === name);
  if (!entry) {
    const known = listed
      .filter((t) => !t.error)
      .map((t) => t.name)
      .sort();
    throw new Error(`unknown template "${name}" (known: ${known.join(", ") || "none"})`);
  }
  if (entry.error) throw new Error(`template "${name}" cannot be used: ${entry.error}`);
  const file = path.join(templatesDir(), `${name}.md`);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(`template "${name}": hc lists it, but ${file} cannot be read`);
  }
  let template: TemplateFile;
  try {
    template = parseTemplateFile(raw, name);
  } catch (err) {
    throw new Error(`template "${name}" (${file}): ${(err as Error).message}`, { cause: err });
  }
  const flags = mergeTemplateFlags(cli, parseTemplateCommand(template.command, name));
  const address = process.env.HC_TERMINAL_ID || null;
  const caller = address
    ? { address, name: (await hcGet(address).catch(() => null))?.name ?? null }
    : null;
  return { flags, task: templatePrompt(template.body, task, caller) };
}
