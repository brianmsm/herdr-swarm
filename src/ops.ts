/**
 * `herdr-swarm prompt|wait|read|cancel|kill|answer|keys|answer-menu|command|config <terminal> ...` and a
 * shepherd's `stop|adopt|release <shepherd> ...`: the swarm library as
 * commands with stable JSON (`--json`), the shapes of the MCP tools. A bridge on another machine is driven by running these there
 * through `hc exec --on`; they work on local terminals just the same.
 */
import { parseArgs } from "node:util";

import {
  adopt,
  answerMenu,
  answerPermission,
  cancel,
  formatConfig,
  getConfig,
  kill,
  lastAgentText,
  pressKeys,
  prompt,
  read,
  release,
  sendCommand,
  setConfig,
  stopShepherd,
  wait,
  type AnswerMenuResult,
  type WaitResult,
} from "./swarm.ts";

export const OPS = [
  "prompt",
  "wait",
  "read",
  "cancel",
  "kill",
  "answer",
  "keys",
  "config",
  "answer-menu",
  "command",
  "stop",
  "adopt",
  "release",
] as const;
export type Op = (typeof OPS)[number];

export const OPS_USAGE = `usage:
  herdr-swarm prompt <terminal> <text> [--json]
  herdr-swarm wait <terminal>... [--timeout S] [--json]
  herdr-swarm read <terminal> [--turns N] [--max-chars N] [--agent] [--json]
  herdr-swarm cancel <terminal> [--json]
  herdr-swarm kill <terminal> [--no-graceful] [--json]
  herdr-swarm answer <terminal> <requestId> <optionId> [--json]
  herdr-swarm keys <terminal> <key>... [--json]
  herdr-swarm config <terminal> [<id|model|effort> <value>] [--json]
  herdr-swarm answer-menu <terminal> [--dry-run] [--json]
  herdr-swarm command <terminal> <slash-command> [--json]
  herdr-swarm stop <shepherd> [--json]
  herdr-swarm adopt <shepherd> <terminal> [--json]
  herdr-swarm release <shepherd> <terminal> [--json]`;

const DEFAULT_WAIT_SECONDS = 600;
const DEFAULT_READ_CHARS = 16_000;

export function isOp(command: string | undefined): command is Op {
  return (OPS as readonly string[]).includes(command ?? "");
}

function positive(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0)
    throw new Error(`--${flag} must be a positive number, not ${value}`);
  return n;
}

/** Compact when piped (a machine reads it), indented for a person. */
function print(value: unknown): void {
  const text = process.stdout.isTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  process.stdout.write(`${text}\n`);
}

/** `reply`, then a `-- reason --` line like a bridge's turn end. */
export function formatWait(result: WaitResult): string {
  const lines: string[] = [];
  if (result.reply) lines.push(result.reply);
  const tail = [
    result.reason,
    result.status ? `status ${result.status}` : null,
    result.settled ? null : "still running",
  ]
    .filter(Boolean)
    .join(", ");
  lines.push(`-- ${result.terminal}: ${tail} --`);
  return lines.join("\n");
}

/** The plan or what was chosen, then why it stopped. */
export function formatAnswerMenu(result: AnswerMenuResult): string {
  const lines: string[] = [];
  if (result.plan !== undefined) lines.push(`plan: ${result.plan}`);
  for (const pick of result.picks) lines.push(`${pick.question} -> ${pick.chosen.join(", ")}`);
  if (result.stopped)
    lines.push(`${result.dryRun ? "would stop" : "stopped"}: ${result.reason ?? ""}`);
  else if (!result.dryRun) lines.push(`answered ${result.terminal}`);
  return lines.join("\n");
}

/** Run one op; the result goes to stdout as JSON (`--json`) or as text. */
export async function runOp(op: Op, args: string[]): Promise<number> {
  switch (op) {
    case "prompt": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [terminal, ...rest] = positionals;
      if (!terminal || rest.length === 0)
        throw new Error(`prompt takes a terminal and the text\n${OPS_USAGE}`);
      const result = await prompt(terminal, rest.join(" "));
      if (values.json) print(result);
      else
        process.stdout.write(
          `${result.turn !== undefined ? `turn ${result.turn}` : JSON.stringify(result)}\n`,
        );
      return 0;
    }
    case "wait": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" }, timeout: { type: "string" } },
      });
      if (positionals.length === 0)
        throw new Error(`wait takes at least one terminal\n${OPS_USAGE}`);
      const results = await wait(
        positionals,
        positive("timeout", values.timeout, DEFAULT_WAIT_SECONDS),
      );
      const value = positionals.length === 1 ? results[0] : { results };
      if (values.json) print(value);
      else process.stdout.write(`${results.map(formatWait).join("\n")}\n`);
      return 0;
    }
    case "read": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          json: { type: "boolean" },
          turns: { type: "string" },
          "max-chars": { type: "string" },
          agent: { type: "boolean" },
        },
      });
      const terminal = positionals[0];
      if (!terminal || positionals.length > 1)
        throw new Error(`read takes one terminal\n${OPS_USAGE}`);
      const maxChars = positive("max-chars", values["max-chars"], DEFAULT_READ_CHARS);
      const result = values.agent
        ? { terminal, text: await lastAgentText(terminal, maxChars) }
        : await read(terminal, { turns: positive("turns", values.turns, 1), maxChars });
      if (values.json) print(result);
      else process.stdout.write(`${result.text}\n`);
      return 0;
    }
    case "cancel":
    case "kill": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        allowNegative: true,
        options: { json: { type: "boolean" }, graceful: { type: "boolean" } },
      });
      const terminal = positionals[0];
      if (!terminal || positionals.length > 1)
        throw new Error(`${op} takes one terminal\n${OPS_USAGE}`);
      if (op === "cancel") await cancel(terminal);
      else await kill(terminal, values.graceful !== false);
      if (values.json) print(null);
      return 0;
    }
    case "answer": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [terminal, requestId, optionId] = positionals;
      if (!terminal || !requestId || !optionId || positionals.length > 3) {
        throw new Error(`answer takes a terminal, a requestId and an optionId\n${OPS_USAGE}`);
      }
      await answerPermission(terminal, requestId, optionId);
      if (values.json) print(null);
      return 0;
    }
    case "keys": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [terminal, ...keys] = positionals;
      if (!terminal || keys.length === 0)
        throw new Error(`keys takes a terminal and at least one key\n${OPS_USAGE}`);
      const result = await pressKeys(terminal, keys);
      if (values.json) print(result);
      else process.stdout.write(`${result.screen ?? result.screenError ?? ""}\n`);
      return 0;
    }
    case "command": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [terminal, ...words] = positionals;
      if (!terminal || words.length === 0)
        throw new Error(`command takes a terminal and a slash command\n${OPS_USAGE}`);
      const result = await sendCommand(terminal, words.join(" "));
      if (values.json) print(result);
      else
        process.stdout.write(
          `sent ${result.command} to ${result.terminal}${result.started ? "" : " (no turn started)"}\n`,
        );
      return 0;
    }
    case "config": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [terminal, key, value] = positionals;
      if (!terminal || positionals.length === 2 || positionals.length > 3) {
        throw new Error(
          `config takes a terminal, or a terminal, an option and a value\n${OPS_USAGE}`,
        );
      }
      const result =
        key !== undefined && value !== undefined
          ? await setConfig(terminal, key, value)
          : await getConfig(terminal);
      if (values.json) print(result);
      else process.stdout.write(`${formatConfig(result.config)}\n`);
      return 0;
    }
    case "answer-menu": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" }, "dry-run": { type: "boolean" } },
      });
      const terminal = positionals[0];
      if (!terminal || positionals.length > 1)
        throw new Error(`answer-menu takes one terminal\n${OPS_USAGE}`);
      const result = await answerMenu(terminal, { dryRun: values["dry-run"] === true });
      if (values.json) print(result);
      else process.stdout.write(`${formatAnswerMenu(result)}\n`);
      return 0;
    }
    case "stop": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const shepherd = positionals[0];
      if (!shepherd || positionals.length > 1)
        throw new Error(`stop takes one shepherd\n${OPS_USAGE}`);
      const result = await stopShepherd(shepherd);
      if (values.json) print(result);
      else {
        const lines = [`stopped ${shepherd}`];
        if (result.interrupted.length > 0)
          lines.push(`interrupted ${result.interrupted.join(" ")}`);
        for (const f of result.failed) lines.push(`failed ${f.terminal}: ${f.error}`);
        process.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }
    case "adopt":
    case "release": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      const [shepherd, terminal] = positionals;
      if (!shepherd || !terminal || positionals.length > 2)
        throw new Error(`${op} takes a shepherd and a terminal\n${OPS_USAGE}`);
      if (op === "adopt") {
        const member = await adopt(shepherd, terminal);
        if (values.json) print(member);
        else {
          process.stdout.write(`${member.terminal} ${member.agent} ${member.via}\n`);
          if (member.sharedCheckout) {
            process.stdout.write(
              `same checkout as ${member.sharedCheckout.join(", ")}: they change one working tree\n`,
            );
          }
        }
      } else {
        await release(shepherd, terminal);
        if (values.json) print(null);
      }
      return 0;
    }
    default:
      throw new Error(`unknown op ${String(op)}`);
  }
}
