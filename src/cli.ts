import path from "node:path";
import { parseArgs } from "node:util";

import { runA2a } from "./a2a.ts";
import { runClipboard } from "./clipboard.ts";
import { formatAgents, listAgents } from "./agents.ts";
import { runBridge, type Permissions } from "./bridge.ts";
import { parseCtlArgs, runCtl } from "./ctl.ts";
import {
  CASES_DIR,
  evaluate,
  formatCase,
  formatEvaluation,
  labelCase,
  loadCases,
} from "./gsd/corpus.ts";
import { nodeRunner } from "./gsd/io.ts";
import { makeBackend } from "./gsd/triage.ts";
import { runMcp } from "./mcp.ts";
import { isOp, OPS_USAGE, runOp } from "./ops.ts";
import { requireFolder, runSpawn, shepherdFlags } from "./spawn.ts";
import { formatSwarm, listSwarm } from "./swarm.ts";
import { runTunnel } from "./tunnel.ts";
import { ensureNodeOnPath } from "./paths.ts";
import { listSessions } from "./sessions.ts";
import { VERSION } from "./version.ts";
import { errorMessage } from "./util.ts";

const USAGE = `herdr-swarm ${VERSION}

usage:
  herdr-swarm run <agent> [--resume ID] [--additional-directory DIR] [--cwd DIR] [--permissions bypass|parent] [--task TEXT] [--model VALUE] [--effort VALUE] [--mode ID] [--name NAME] [--no-swarm-tools] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm agents [--json]
  herdr-swarm sessions <agent> [--cwd DIR] [--all] [--cursor TOKEN] [--json]
  herdr-swarm triage-label [<id> <class>] [--unlabelled] [--cases DIR]     (list the triage cases, or label one)
  herdr-swarm triage-eval --triage SPEC [--cases DIR] [--json]        (score a backend on the labelled cases)
  herdr-swarm ctl <terminal|port> <method> [json-params] [--wait] [--token T]
  herdr-swarm spawn <agent> [--resume ID] [--additional-directory DIR] [--template NAME] [--task TEXT] [--cwd DIR] [--permissions MODE] [--space ID] [--tab ID] [--on MACHINE] [--name NAME] [--model VALUE] [--effort VALUE] [--shepherd [--gsd [--golden [--triage SPEC]]]]
  herdr-swarm ls [--json] [--all]
  herdr-swarm prompt|wait|read|cancel|kill|answer|keys|answer-menu|command <terminal> ... [--json]  (prompt --help)
  herdr-swarm config <terminal> [<id|model|effort> <value>] [--json]            (model, effort, mode of a bridge)
  herdr-swarm stop <shepherd> | adopt <shepherd> <terminal> | release <shepherd> <terminal> [--json]
  herdr-swarm tunnel <machine>/<terminal>                             (a loopback port here to a bridge on an ssh machine)
  herdr-swarm mcp
  herdr-swarm a2a start|stop|status|serve|remotes|card|send|task|cancel ... (a2a --help)
`;

/** The shepherd flags of `run` and `spawn`, for `parseArgs`. */
const SHEPHERD_OPTIONS = {
  shepherd: { type: "boolean" },
  gsd: { type: "boolean" },
  golden: { type: "boolean" },
  triage: { type: "string" },
} as const;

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
          resume: { type: "string" },
          "additional-directory": { type: "string", multiple: true },
          permissions: { type: "string" },
          task: { type: "string" },
          mode: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          name: { type: "string" },
          "swarm-tools": { type: "boolean" },
          ...SHEPHERD_OPTIONS,
        },
      });
      const agent = positionals[0];
      if (!agent || positionals.length > 1) throw new Error("run takes exactly one agent name");
      if (values.cwd !== undefined) requireFolder({ cwd: values.cwd });
      if (values.resume !== undefined && !values.resume.trim())
        throw new Error("--resume needs a session ID");
      if (values["additional-directory"]?.length && !values.resume)
        throw new Error("--additional-directory requires --resume");
      if (values["additional-directory"]?.some((d) => !path.isAbsolute(d)))
        throw new Error("Additional directories must be absolute");
      const opts = {
        agent,
        cwd: path.resolve(values.cwd ?? process.cwd()),
        permissions: permissions(values.permissions ?? (values.resume ? "parent" : undefined)),
        ...(values.resume ? { resume: values.resume } : {}),
        ...(values["additional-directory"]?.length
          ? { additionalDirectories: values["additional-directory"] }
          : {}),
        ...(values.task !== undefined ? { task: values.task } : {}),
        ...(values.mode !== undefined ? { mode: values.mode } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.effort ? { effort: values.effort } : {}),
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values["swarm-tools"] !== undefined ? { swarmTools: values["swarm-tools"] } : {}),
        ...shepherdFlags(values),
      };
      // The bridge starts the adapters: a `node` on PATH must be one that starts in their folder.
      ensureNodeOnPath(process.env, opts.cwd);
      await runBridge(opts);
      return 0;
    }
    case "sessions": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          cwd: { type: "string" },
          all: { type: "boolean" },
          cursor: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (positionals.length !== 1) throw new Error("sessions takes exactly one agent");
      const cwd = path.resolve(values.cwd ?? process.cwd());
      requireFolder({ cwd });
      ensureNodeOnPath(process.env, cwd);
      const page = await listSessions(positionals[0]!, cwd, values.all === true, values.cursor);
      process.stdout.write(JSON.stringify(page, null, values.json ? 2 : 0) + "\n");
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
        .map(formatCase);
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
      process.stdout.write(
        values.json
          ? `${JSON.stringify({ cases: dir, ...result }, null, 2)}\n`
          : `${formatEvaluation(result, dir)}\n`,
      );
      return result.score.passes_veto_bar ? 0 : 1;
    }
    case "clipboard":
      return runClipboard(rest);
    case "ctl":
      return runCtl(parseCtlArgs(rest));
    case "mcp":
      if (rest.length > 0) throw new Error("mcp takes no arguments");
      return runMcp();
    case "a2a":
      return runA2a(rest);
    case "tunnel": {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length !== 1)
        throw new Error("tunnel takes exactly one <machine>/<terminal>");
      return runTunnel(positionals[0]!);
    }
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
          resume: { type: "string" },
          "additional-directory": { type: "string", multiple: true },
          permissions: { type: "string" },
          space: { type: "string" },
          tab: { type: "string" },
          on: { type: "string" },
          name: { type: "string" },
          model: { type: "string" },
          effort: { type: "string" },
          template: { type: "string" },
          ...SHEPHERD_OPTIONS,
        },
      });
      const agent = positionals[0];
      if (!agent || positionals.length > 1) throw new Error("spawn takes exactly one agent name");
      const template = values.template;
      if (template === "") throw new Error("--template needs a name");
      if (values.resume !== undefined && !values.resume.trim())
        throw new Error("--resume needs a session ID");
      if (values.resume && template !== undefined)
        throw new Error("--resume cannot be combined with --template");
      if (values["additional-directory"]?.length && !values.resume)
        throw new Error("--additional-directory requires --resume");
      if (values["additional-directory"]?.some((d) => !path.isAbsolute(d)))
        throw new Error("Additional directories must be absolute");
      // With a template, the shepherd flags are checked once merged with its own.
      const shepherd =
        template !== undefined
          ? {
              ...(values.shepherd ? { shepherd: true } : {}),
              ...(values.gsd ? { gsd: true } : {}),
              ...(values.golden ? { golden: true } : {}),
              ...(values.triage !== undefined ? { triage: values.triage } : {}),
            }
          : shepherdFlags(values);
      return runSpawn({
        agent,
        ...(template !== undefined ? { template } : {}),
        ...(values.resume ? { resume: values.resume } : {}),
        ...(values["additional-directory"]?.length
          ? { additionalDirectories: values["additional-directory"] }
          : {}),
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
        ...shepherd,
      });
    }
    default:
      // The ops: `ops.ts` holds their one list.
      if (isOp(command)) {
        if (rest.includes("--help") || rest.includes("-h")) {
          process.stdout.write(`${OPS_USAGE}\n`);
          return 0;
        }
        return runOp(command, rest);
      }
      process.stderr.write(`unknown command: ${command}\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`error: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  },
);
