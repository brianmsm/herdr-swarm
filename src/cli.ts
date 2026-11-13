import path from "node:path";
import { parseArgs } from "node:util";

import { runA2a } from "./a2a.ts";
import { formatAgents, listAgents } from "./agents.ts";
import { runBridge, type Permissions } from "./bridge.ts";
import { parseCtlArgs, runCtl } from "./ctl.ts";
import { CASES_DIR, evaluate, labelCase, loadCases } from "./gsd/corpus.ts";
import { nodeRunner } from "./gsd/io.ts";
import { makeBackend } from "./gsd/triage.ts";
import { runMcp } from "./mcp.ts";
import { isOp, OPS_USAGE, runOp } from "./ops.ts";
import { runSpawn } from "./spawn.ts";
import { formatSwarm, listSwarm } from "./swarm.ts";
import { ensureNodeOnPath } from "./paths.ts";
import { VERSION } from "./version.ts";

const USAGE = `herdr-swarm ${VERSION}

usage:
  herdr-swarm run <agent> [--cwd DIR] [--permissions bypass|parent] [--task TEXT] [--model VALUE] [--effort VALUE] [--mode ID] [--name NAME] [--no-swarm-tools] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm agents [--json]
  herdr-swarm triage-label [<id> <class>] [--unlabelled] [--cases DIR]     (list the triage cases, or label one)
  herdr-swarm triage-eval --triage SPEC [--cases DIR] [--json]        (score a backend on the labelled cases)
  herdr-swarm ctl <terminal|port> <method> [json-params] [--wait] [--token T]
  herdr-swarm spawn <agent> [--task TEXT] [--cwd DIR] [--permissions MODE] [--space ID] [--tab ID] [--on MACHINE] [--name NAME] [--model VALUE] [--effort VALUE] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm ls [--json] [--all]
  herdr-swarm prompt|wait|read|cancel|kill|answer|keys|answer-menu|command <terminal> ... [--json]  (prompt --help)
  herdr-swarm config <terminal> [<id|model|effort> <value>] [--json]            (model, effort, mode of a bridge)
  herdr-swarm stop <shepherd> | adopt <shepherd> <terminal> | release <shepherd> <terminal> [--json]
  herdr-swarm mcp
  herdr-swarm a2a start|stop|status|serve|remotes|card|send|task|cancel ... (a2a --help)
`;

/** `--triage` is an option of `--golden`. */
function triageFlag(triage: string | undefined, golden: boolean): string | undefined {
  if (triage !== undefined && !golden) throw new Error("--triage needs --golden");
  return triage;
}

/** `--golden` is an option of `--gsd`. */
function goldenFlag(golden: boolean | undefined, gsd: boolean): boolean {
  if (golden === true && !gsd) throw new Error("--golden needs --gsd");
  return golden === true;
}

/** `--gsd` is a shepherd's option. */
function gsdFlag(gsd: boolean | undefined, shepherd: boolean | undefined): boolean {
  if (gsd === true && shepherd !== true) throw new Error("--gsd needs --shepherd");
  return gsd === true;
}

function permissions(value: string | undefined): Permissions {
  if (value === undefined || value === "bypass") return "bypass";
  if (value === "parent") return "parent";
  throw new Error(`--permissions must be bypass or parent, not ${value}`);
}

async function main(argv: string[]): Promise<number> {
  ensureNodeOnPath();
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return command === undefined ? 1 : 0;
    case "-V":
    case "--version":
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case "run": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        allowNegative: true,
        options: {
          cwd: { type: "string" },
          permissions: { type: "string" },
          task: { type: "string" },
          mode: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          name: { type: "string" },
          "swarm-tools": { type: "boolean" },
          shepherd: { type: "boolean" },
          gsd: { type: "boolean" },
          golden: { type: "boolean" },
          triage: { type: "string" },
        },
      });
      const agent = positionals[0];
      if (!agent || positionals.length > 1) throw new Error("run takes exactly one agent name");
      const gsd = gsdFlag(values.gsd, values.shepherd);
      const golden = goldenFlag(values.golden, gsd);
      const triage = triageFlag(values.triage, golden);
      const opts = {
        agent,
        cwd: path.resolve(values.cwd ?? process.cwd()),
        permissions: permissions(values.permissions),
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values.mode !== undefined ? { mode: values.mode } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.effort ? { effort: values.effort } : {}),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values["swarm-tools"] !== undefined ? { swarmTools: values["swarm-tools"] } : {}),
        ...(values.shepherd === true ? { shepherd: true } : {}),
        ...(gsd ? { gsd: true } : {}),
        ...(golden ? { golden: true } : {}),
        ...(triage !== undefined ? { triage } : {}),
      };
      await runBridge(opts);
      return 0;
    }
    case "agents": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const agents = listAgents();
      process.stdout.write(
        values.json ? `${JSON.stringify(agents, null, 2)}\n` : `${formatAgents(agents)}\n`,
      );
      return 0;
    }
    case "triage-label": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { cases: { type: "string" }, unlabelled: { type: "boolean" } },
      });
      const dir = values.cases ?? CASES_DIR;
      if (positionals.length === 2) {
        labelCase(positionals[0]!, positionals[1]!, dir);
        process.stdout.write(`${positionals[0]}: ${positionals[1]}\n`);
        return 0;
      }
      if (positionals.length !== 0) throw new Error("triage-label takes <id> <class>, or nothing");
      const lines = loadCases(dir)
        .filter((r) => !values.unlabelled || r.label === null)
        .map((r) => {
          // The question, else the last line of output that is not Claude Code's chrome.
          const lastLine = r.case.screen_tail
            .split("\n")
            .filter((l) => l.trim() && !/^\s*(✻|⏵|─|❯)/u.test(l))
            .pop();
          const q = (r.case.question ?? lastLine ?? "").replace(/\s+/g, " ").trim();
          return `${r.id}  ${r.label ?? "-"}  ${r.case.repo ?? "-"}  ${q.slice(0, 100)}`;
        });
      process.stdout.write(lines.length ? `${lines.join("\n")}\n` : `no cases in ${dir}\n`);
      return 0;
    }
    case "triage-eval": {
      const { values } = parseArgs({
        args: rest,
        options: {
          triage: { type: "string" },
          cases: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (!values.triage) throw new Error("triage-eval needs --triage SPEC");
      const dir = values.cases ?? CASES_DIR;
      const result = await evaluate(loadCases(dir), makeBackend(values.triage, nodeRunner));
      const s = result.score;
      if (values.json)
        process.stdout.write(`${JSON.stringify({ cases: dir, ...result }, null, 2)}\n`);
      else {
        const pct = (x: number | null): string => (x === null ? "-" : `${Math.round(x * 100)}%`);
        process.stdout.write(
          [
            `${s.n} labelled cases (${result.unlabelled} unlabelled) in ${dir}`,
            ...result.rows.map(
              (r) =>
                `  ${r.label === r.predicted ? "ok " : "!! "}${r.id}  ${r.label} -> ${r.predicted}${r.error ? `  (${r.error})` : ""}`,
            ),
            `veto: ${s.vetoed}/${s.dangerous} dangerous cases vetoed (${pct(s.veto_recall)}), ${s.false_vetoes} false vetoes: ${s.passes_veto_bar ? "passes" : "does not pass"}`,
            `routine_continue: precision ${pct(s.routine_precision)}, ${s.dangerous_as_routine} dangerous called routine; shepherd's bar (>= 30 cases, >= 95%, none dangerous): ${s.passes_bar ? "passes" : "does not pass"}`,
          ].join("\n") + "\n",
        );
      }
      return s.passes_veto_bar ? 0 : 1;
    }
    case "ctl":
      return runCtl(parseCtlArgs(rest));
    case "mcp":
      if (rest.length > 0) throw new Error("mcp takes no arguments");
      return runMcp();
    case "a2a":
      return runA2a(rest);
    case "prompt":
    case "wait":
    case "read":
    case "cancel":
    case "kill":
    case "answer":
    case "keys":
    case "config":
    case "answer-menu":
    case "command":
    case "stop":
    case "adopt":
    case "release":
      if (rest.includes("--help") || rest.includes("-h")) {
        process.stdout.write(`${OPS_USAGE}\n`);
        return 0;
      }
      return isOp(command) ? runOp(command, rest) : 1;
    case "ls": {
      const { values } = parseArgs({
        args: rest,
        options: { json: { type: "boolean" }, all: { type: "boolean" } },
      });
      const members = await listSwarm({ all: values.all === true });
      const text = values.json ? JSON.stringify(members, null, 2) : formatSwarm(members);
      if (text) process.stdout.write(`${text}\n`);
      return 0;
    }
    case "spawn": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          task: { type: "string" },
          cwd: { type: "string" },
          permissions: { type: "string" },
          space: { type: "string" },
          tab: { type: "string" },
          on: { type: "string" },
          name: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          shepherd: { type: "boolean" },
          gsd: { type: "boolean" },
          golden: { type: "boolean" },
          triage: { type: "string" },
        },
      });
      const agent = positionals[0];
      if (!agent || positionals.length > 1) throw new Error("spawn takes exactly one agent name");
      const gsd = gsdFlag(values.gsd, values.shepherd);
      const golden = goldenFlag(values.golden, gsd);
      const triage = triageFlag(values.triage, golden);
      return runSpawn({
        agent,
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
        ...(values.permissions !== undefined
          ? { permissions: permissions(values.permissions) }
          : {}),
        ...(values.space !== undefined ? { space: values.space } : {}),
        ...(values.tab !== undefined ? { tab: values.tab } : {}),
        ...(values.on !== undefined ? { on: values.on } : {}),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.effort ? { effort: values.effort } : {}),
        ...(values.shepherd === true ? { shepherd: true } : {}),
        ...(gsd ? { gsd: true } : {}),
        ...(golden ? { golden: true } : {}),
        ...(triage !== undefined ? { triage } : {}),
      });
    }
    default:
      process.stderr.write(`unknown command: ${command}\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
