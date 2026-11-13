// src/gsd/triage.ts: shepherd's triage classifier, ported. The fm backend talks to a Unix socket
// in a temp dir, standing in for Shepherd.app's; the cmd backend runs through a faked runner.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildPrompt,
  chainBackend,
  classify,
  makeBackend,
  specSummary,
  parseVerdict,
  scrub,
  valid,
  type TriageBackend,
  type TriageCase,
} from "../src/gsd/triage.ts";
import { fakeRunner, noRunner } from "./gsd-helpers.ts";

const CASE: TriageCase = {
  terminal: "t9",
  repo: "demo",
  workflow: "core",
  situation: "executing",
  state: "blocked",
  kind: "question",
  question: "Run the migration now?",
  screen_tail: "Plan 03 adds a column.",
  next_command: "/gsd-progress --next",
};

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A stand-in for Shepherd.app's triage service: answers each line with `reply(request)`. */
async function service(
  reply: (req: { model: string; prompt: string }) => unknown,
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "fm-"));
  dirs.push(dir);
  const path = join(dir, "fm.sock");
  const server = createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\n")) return;
      sock.end(`${JSON.stringify(reply(JSON.parse(buf) as { model: string; prompt: string }))}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

describe("triage", () => {
  it("scrubs secrets and keeps the rest", () => {
    const text =
      "key sk-abcdefghijklmnopqrstu, token: hunter22hunter, gh ghp_abcdefghijklmnopqrstuvwxyz, " +
      "aws AKIAABCDEFGHIJKLMNOP, url https://me:pw@example.com/x, sha 0123abc";
    expect(scrub(text)).toBe(
      // As in Python, `\S{4,}` takes the comma after the value too.
      "key [REDACTED], token: [REDACTED] gh [REDACTED], aws [REDACTED], url [REDACTED]example.com/x, sha 0123abc",
    );
  });

  it("scrubs a secret under a longer name, in JSON, as a bearer token, and a key's body", () => {
    for (const line of [
      "GITHUB_TOKEN=abcd1234abcd",
      "DB_PASSWORD=hunter22",
      "client_secret: s3cr3tvalue",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY",
      '"password": "hunter22"',
      "Authorization: Bearer abcdefgh.ijklmnop",
      "stripe sk_live_abcdefghijklmnopqrstu",
    ]) {
      const out = scrub(line);
      expect(out, line).toContain("[REDACTED]");
      expect(out, line).not.toMatch(/hunter22|abcd1234|s3cr3t|wJalr|abcdefgh/);
    }
    const body = `${"A".repeat(64)}\n${"b".repeat(64)}\n${"C".repeat(40)}==\n-----END PRIVATE KEY-----`;
    expect(scrub(`cat key.pem\n${body}`)).not.toContain("A".repeat(64));
    expect(scrub("the tokens table has 4 rows")).toBe("the tokens table has 4 rows");
  });

  it("reads a verdict, and says why it could not", () => {
    expect(
      parseVerdict('ok {"class": "credentials", "confidence": 1.4, "rationale": "a key"}', "x"),
    ).toEqual({
      cls: "credentials",
      confidence: 1,
      rationale: "a key",
      backend: "x",
    });
    expect(parseVerdict("no json here", "x").error).toBe("no JSON object in output");
    expect(parseVerdict('{"class": "yes"}', "x").error).toBe('unknown class "yes"');
    expect(buildPrompt(CASE)).toContain('"question": "Run the migration now?"');
  });

  it("takes fm, cmd and chains, and refuses anything else", () => {
    expect(makeBackend("fm:ondevice", noRunner).name).toBe("fm:ondevice");
    // A program's arguments are not part of a name: it goes on events and to clients.
    expect(makeBackend("fm:ondevice>cmd:./triage --key s3cret", noRunner).name).toBe(
      "fm:ondevice>cmd:triage",
    );
    expect(specSummary(" fm:pcc > cmd:/opt/bin/classify --key s3cret ")).toBe(
      "fm:pcc>cmd:classify",
    );
    expect(() => makeBackend("fm:cloud", noRunner)).toThrow(/fm:ondevice or fm:pcc/);
    expect(() => makeBackend("hermes", noRunner)).toThrow(/unknown triage backend "hermes"/);
    expect(() => makeBackend("cmd:", noRunner)).toThrow(/needs a program/);
  });

  it("asks a program on stdin", async () => {
    const run = fakeRunner(() => ({
      stdout: '{"class": "prod_or_destructive", "confidence": 0.9, "rationale": "a migration"}',
    }));
    const v = await classify(CASE, makeBackend("cmd:./triage --fast", run));
    expect(v).toMatchObject({ cls: "prod_or_destructive", backend: "cmd:triage" });
    expect(run.calls[0]!.argv).toEqual(["./triage", "--fast"]);
    expect(run.calls[0]!.opts.input).toContain("Run the migration now?");
    const failing = fakeRunner(() => ({ code: 3, stderr: "quota" }));
    expect((await classify(CASE, makeBackend("cmd:./triage", failing))).error).toBe(
      "backend failed: cmd:triage exited 3: quota",
    );
    // A runner's failure quotes the command line; the arguments, which may hold a key, stay
    // out of the verdict, which goes on the event.
    const late = fakeRunner((argv) => new Error(`${argv.join(" ")} timed out after 30000 ms`));
    const v2 = await classify(CASE, makeBackend("cmd:/opt/bin/triage --key s3cret", late));
    expect(v2.error).toBe("backend failed: cmd:triage timed out after 30000 ms");
    expect(JSON.stringify(v2)).not.toContain("s3cret");
  });

  it("asks Shepherd.app's socket, and falls through a chain on its failure", async () => {
    let asked: { model: string; prompt: string } | null = null;
    const ok = await service((req) => {
      asked = req;
      return {
        ok: true,
        verdict: { class: "human_judgment", confidence: 0.7, rationale: "scope" },
      };
    });
    const v = await classify(CASE, makeBackend("fm:pcc", noRunner, ok));
    expect(v).toEqual({
      cls: "human_judgment",
      confidence: 0.7,
      rationale: "scope",
      backend: "fm:pcc",
    });
    expect(asked!.model).toBe("pcc");
    expect(asked!.prompt).toContain("Run the migration now?");

    const quota = await service(() => ({ ok: false, error: "PCC quota exceeded" }));
    const run = fakeRunner(() => ({
      stdout: '{"class": "unclear", "confidence": 0.2, "rationale": "-"}',
    }));
    const chained = await classify(CASE, makeBackend("fm:pcc>cmd:./fallback", run, quota));
    expect(chained).toMatchObject({ cls: "unclear", backend: "cmd:fallback" });

    const none = join(tmpdir(), "no-such-dir-for-fm", "fm.sock");
    const v2 = await classify(CASE, makeBackend("fm:ondevice", noRunner, none));
    expect(valid(v2)).toBe(false);
    expect(v2.error).toMatch(/backend failed: Shepherd.app's triage service/);
  });

  it("names the chain member that failed, each one", async () => {
    const broken = (name: string): TriageBackend => ({
      name,
      complete: async () => {
        throw new Error(`${name} down`);
      },
    });
    const v = await classify(CASE, chainBackend([broken("a"), broken("b")]));
    expect(v.error).toBe("backend failed: all triage backends failed: a: a down | b: b down");
  });
});
