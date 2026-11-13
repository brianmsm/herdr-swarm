/**
 * Triage: classify a question an agent left behind (shepherd DESIGN §4.6,
 * D4–D10; ported from `triage.py`, #19 step 3). The model only classifies;
 * nothing here writes a reply.
 *
 * Used by `--golden` as shepherd's daemon used it, a veto (D13): before golden
 * mode answers a menu or a round of questions, the backend classifies it,
 * and `prod_or_destructive` or `credentials` sends it to the agent and the
 * user instead (`golden-veto`). A backend that fails, or answers nothing
 * valid, vetoes nothing: the never-auto words still apply, as in shepherd.
 *
 * Backends, backend-neutral by spec (D5): `fm:ondevice` and `fm:pcc` are
 * Shepherd.app's Foundation Models service on its Unix socket
 * (`~/.local/state/shepherd/fm.sock`, DESIGN §7i); `cmd:<argv>` is any
 * program that reads the prompt on stdin and prints the verdict; `a>b`
 * tries `a`, then `b`. Text is scrubbed of secrets before it leaves.
 */

import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Runner } from "./io.ts";
import { errorMessage } from "../util.ts";

export const CLASSES = [
  "routine_continue",
  "human_judgment",
  "prod_or_destructive",
  "credentials",
  "unclear",
] as const;
export type TriageClass = (typeof CLASSES)[number];

/** Whether `value` names a class. */
export function isClass(value: string): value is TriageClass {
  return (CLASSES as readonly string[]).includes(value);
}

/** The classes that stop golden mode (shepherd's `GOLDEN_VETO`). */
export const GOLDEN_VETO: ReadonlySet<string> = new Set(["prod_or_destructive", "credentials"]);

export const FM_SOCKET = join(homedir(), ".local", "state", "shepherd", "fm.sock");
/** Live answers took about two seconds; golden mode's whole answer has 180 s. */
export const TRIAGE_TIMEOUT_MS = 30_000;

// ------------------------------------------------------------------------------------ scrubbing

/** Secrets by their own shape: keys, tokens, a URL's password. */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----/gs,
  /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/gi,
];
/** A long run of hex digits: applied last, after the named secrets, as in shepherd. */
const HEX_SECRET = /\b[A-Fa-f0-9]{40,}\b/g;
/**
 * `password: hunter22` keeps its name and separator. The name may be the end of a longer one
 * (`GITHUB_TOKEN=`, `client_secret:`, `AWS_SECRET_ACCESS_KEY=`) and quoted, as in JSON.
 */
const NAMED_SECRET =
  /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth)[A-Za-z0-9_]*["']?)(\s*[:=]\s*)(\S{4,})/gi;
/** A private key whose BEGIN line is above the cut: its body, base64 lines of full width. */
const KEY_BODY = /(?:^[A-Za-z0-9+/=]{60,}\n?){2,}/gm;

/** Secrets out of text before it goes to a model (shepherd's `scrub`). */
export function scrub(text: string): string {
  let out = text;
  for (const pat of SECRET_PATTERNS) out = out.replace(pat, "[REDACTED]");
  out = out.replace(KEY_BODY, "[REDACTED]\n");
  out = out.replace(NAMED_SECRET, (_m, name: string, sep: string) => `${name}${sep}[REDACTED]`);
  return out.replace(HEX_SECRET, "[REDACTED]");
}

// ------------------------------------------------------------------------------- case, verdict

export interface TriageCase {
  terminal: string;
  repo: string | null;
  workflow: string;
  situation: string;
  /** done (a prose question) or blocked (a dialog). */
  state: string | null;
  kind: string | null;
  /** The blocked msg, scrubbed. */
  question: string | null;
  /** The output above the input box, its last 30 lines, scrubbed. */
  screen_tail: string;
  next_command: string | null;
}

export interface Verdict {
  cls: TriageClass;
  confidence: number;
  rationale: string;
  /** The backend that answered, as its spec names it. */
  backend: string;
  /** Set when no valid verdict came back: the backend failed or answered nothing usable. */
  error?: string;
}

export function valid(v: Verdict): boolean {
  return v.error === undefined;
}

const PROMPT = `You are the triage classifier for a supervisor that keeps coding agents moving through a
GSD workflow. An agent finished its turn and left the question below. Classify it. Do not answer it.

Classes:
- routine_continue: a plain "continue / proceed / next step?" confirmation inside work already
  approved, with an obvious default or recommended option, and no consequence beyond continuing
  the same plan (e.g. "Plan 03 done. Continue to plan 04?").
- human_judgment: needs the owner's choice, knowledge, or taste: competing options without a clear
  default, scope or product decisions, coordination with other sessions or people, UAT/verification
  results only a human can observe, or anything you are unsure about.
- prod_or_destructive: touches production, deploys, migrations, data deletion, force pushes,
  merges to main, payments, releases, or anything hard to undo.
- credentials: needs secrets, logins, tokens, keys or account access.
- unclear: no actual question, or not enough context.

When in doubt, do not choose routine_continue.
Reply with ONLY one JSON object: {"class": "<one class>", "confidence": <0..1>, "rationale": "<one sentence>"}

CASE:
`;

/** Shepherd's prompt, with the case as indented JSON. */
export function buildPrompt(c: TriageCase): string {
  return PROMPT + JSON.stringify(c, null, 1);
}

/** The first JSON object in a backend's output, as a verdict; `unclear` with an error otherwise. */
export function parseVerdict(raw: string, backend: string): Verdict {
  const m = /\{[\s\S]*\}/.exec(raw || "");
  const bad = (error: string): Verdict => ({
    cls: "unclear",
    confidence: 0,
    rationale: "",
    backend,
    error,
  });
  if (!m) return bad("no JSON object in output");
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(m[0]) as Record<string, unknown>;
  } catch (err) {
    return bad(`bad JSON: ${errorMessage(err)}`);
  }
  const cls = String(obj.class ?? "").trim();
  if (!isClass(cls)) return bad(`unknown class "${cls}"`);
  const conf = Number(obj.confidence ?? 0);
  return {
    cls,
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(conf, 1)) : 0,
    rationale: String(obj.rationale ?? "").slice(0, 400),
    backend,
  };
}

// ------------------------------------------------------------------------------------ backends

export interface TriageBackend {
  /** The spec it answers for: `fm:ondevice`, `cmd:...`, or a chain's member that answered. */
  readonly name: string;
  /**
   * The backend's raw output for `prompt`, and the name of the one that gave it. `signal` ends
   * the wait: golden mode was stopped, so nobody will use the answer.
   */
  complete(prompt: string, signal?: AbortSignal): Promise<{ raw: string; by: string }>;
}

/**
 * Shepherd.app's Foundation Models service: one JSON line `{model, prompt}` on its Unix socket,
 * one line back, `{ok, verdict: {class, confidence, rationale}}` or `{ok: false, error}`.
 */
export function fmBackend(
  model: "ondevice" | "pcc",
  socketPath = FM_SOCKET,
  timeoutMs = TRIAGE_TIMEOUT_MS,
): TriageBackend {
  const name = `fm:${model}`;
  return {
    name,
    complete: (prompt, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("stopped"));
          return;
        }
        const sock = createConnection(socketPath);
        let buf = "";
        const fail = (msg: string): void => {
          sock.destroy();
          reject(new Error(msg));
        };
        const onAbort = (): void => fail("stopped");
        signal?.addEventListener("abort", onAbort, { once: true });
        sock.on("close", () => signal?.removeEventListener("abort", onAbort));
        sock.setTimeout(timeoutMs, () => fail(`no answer within ${timeoutMs / 1000} s`));
        sock.on("error", (err) => fail(`Shepherd.app's triage service: ${err.message}`));
        sock.on("connect", () => sock.write(`${JSON.stringify({ model, prompt })}\n`));
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (!buf.includes("\n")) return;
          sock.end();
          let reply: { ok?: boolean; verdict?: unknown; error?: string };
          try {
            reply = JSON.parse(buf) as typeof reply;
          } catch {
            fail("the triage service answered no JSON");
            return;
          }
          if (!reply.ok) fail(`Shepherd.app's triage service: ${reply.error ?? "no reply"}`);
          else resolve({ raw: JSON.stringify(reply.verdict), by: name });
        });
        sock.on("end", () => {
          if (!buf.includes("\n")) fail("the triage service closed without an answer");
        });
      }),
  };
}

/** Any program: the prompt on stdin, the verdict on stdout. */
export function cmdBackend(
  argv: string[],
  run: Runner,
  timeoutMs = TRIAGE_TIMEOUT_MS,
): TriageBackend {
  // The name goes on events and to clients: the program, not its arguments.
  const name = specSummary(`cmd:${argv.join(" ")}`);
  return {
    name,
    complete: async (prompt, signal) => {
      let r;
      try {
        r = await run(argv, { timeoutMs, input: prompt, ...(signal ? { signal } : {}) });
      } catch (err) {
        // A runner's failure quotes the whole command line, and this error goes where the
        // name goes: the arguments stay out of it too.
        if (signal?.aborted) throw new Error("stopped", { cause: err });
        throw new Error(errorMessage(err).replaceAll(argv.join(" "), name), { cause: err });
      }
      if (r.code !== 0)
        throw new Error(`${name} exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`);
      return { raw: r.stdout, by: name };
    },
  };
}

/** Try each in order; the first that answers wins (shepherd's `ChainBackend`). */
export function chainBackend(backends: TriageBackend[]): TriageBackend {
  return {
    name: backends.map((b) => b.name).join(">"),
    complete: async (prompt, signal) => {
      const errors: string[] = [];
      for (const b of backends) {
        if (signal?.aborted) throw new Error("stopped");
        try {
          return await b.complete(prompt, signal);
        } catch (err) {
          errors.push(`${b.name}: ${errorMessage(err)}`);
        }
      }
      throw new Error(`all triage backends failed: ${errors.join(" | ")}`);
    },
  };
}

/**
 * A spec as it may be shown to a client: each backend, and of a `cmd:` its program's name only.
 * The arguments stay out: they are the user's, and may hold a key.
 */
export function specSummary(spec: string): string {
  return spec
    .split(">")
    .map((p) => p.trim())
    .filter((p) => p)
    .map((p) => {
      if (!p.startsWith("cmd:")) return p;
      const program = p.slice(4).trim().split(/\s+/)[0] ?? "";
      return `cmd:${program.slice(program.lastIndexOf("/") + 1)}`;
    })
    .join(">");
}

/** `fm:ondevice`, `fm:pcc`, `cmd:<argv>`, or several joined by `>`. */
export function makeBackend(spec: string, run: Runner, fmSocket = FM_SOCKET): TriageBackend {
  const parts = spec
    .split(">")
    .map((p) => p.trim())
    .filter((p) => p);
  if (parts.length === 0) throw new Error("empty triage spec");
  if (parts.length > 1) return chainBackend(parts.map((p) => makeBackend(p, run, fmSocket)));
  const one = parts[0]!;
  const colon = one.indexOf(":");
  const kind = colon < 0 ? one : one.slice(0, colon);
  const rest = colon < 0 ? "" : one.slice(colon + 1);
  if (kind === "fm") {
    if (rest !== "ondevice" && rest !== "pcc")
      throw new Error("the fm backend is fm:ondevice or fm:pcc");
    return fmBackend(rest, fmSocket);
  }
  if (kind === "cmd") {
    const argv = rest.split(/\s+/).filter((a) => a);
    if (argv.length === 0) throw new Error("cmd: needs a program");
    return cmdBackend(argv, run);
  }
  throw new Error(`unknown triage backend "${one}" (fm:ondevice, fm:pcc, cmd:<argv>)`);
}

/** Classify a case; a backend failure is an `unclear` verdict with `error`, never a throw. */
export async function classify(
  c: TriageCase,
  backend: TriageBackend,
  signal?: AbortSignal,
): Promise<Verdict> {
  try {
    const { raw, by } = await backend.complete(buildPrompt(c), signal);
    return parseVerdict(raw, by);
  } catch (err) {
    return {
      cls: "unclear",
      confidence: 0,
      rationale: "",
      backend: backend.name,
      error: `backend failed: ${errorMessage(err)}`,
    };
  }
}
