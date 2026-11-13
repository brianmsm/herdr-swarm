import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { makeSandbox, type Sandbox } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "script", "install-remote");
const BIG = { maxBuffer: 16 * 1024 * 1024 };

let sb: Sandbox;
let fake: FakeHc;
let env: NodeJS.ProcessEnv;

/** One scripted answer of `hc exec`: the first `match` on the program line wins. */
interface Answer {
  match: RegExp;
  code: number;
  stdout?: string;
}

/**
 * An `hc` whose `exec` answers the node probes by table (the real login
 * shells of this host must not decide the test) and hands every other call,
 * and any exec it has no answer for, to the fake. Returns the PATH to use.
 */
function scriptedHc(answers: Answer[]): string {
  const dir = mkdtempSync(path.join(sb.dir, "scripted-hc-"));
  const table = path.join(dir, "answers.json");
  writeFileSync(
    table,
    JSON.stringify(
      answers.map((a) => ({ match: a.match.source, code: a.code, stdout: a.stdout ?? "" })),
    ),
  );
  const stub = path.join(dir, "stub.mjs");
  writeFileSync(
    stub,
    [
      'import { readFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      `const real = ${JSON.stringify(path.join(fake.binDir, "hc"))};`,
      `const answers = JSON.parse(readFileSync(${JSON.stringify(table)}, "utf8"));`,
      "const dash = args.indexOf('--');",
      "if (args[0] === 'exec' && dash >= 0) {",
      "  const line = args.slice(dash + 1).join(' ');",
      "  const hit = answers.find((a) => new RegExp(a.match).test(line));",
      "  if (hit) {",
      "    const out = Buffer.from(hit.stdout, 'utf8').toString('base64');",
      "    process.stdout.write(JSON.stringify({ code: hit.code, ms: 1, signal: null, stderr: '', stdout: out, timed_out: false, truncated: false }) + '\\n');",
      "    process.exit(0);",
      "  }",
      "}",
      "const res = spawnSync(real, args, { stdio: 'inherit' });",
      "process.exit(res.status ?? 1);",
    ].join("\n"),
  );
  writeFileSync(path.join(dir, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, {
    mode: 0o755,
  });
  return `${dir}${path.delimiter}${env.PATH ?? ""}`;
}

/** The shells all without node, as on a stock Mac with nothing configured. */
const NO_SHELL_NODE: Answer[] = [{ match: /^(sh -lc|zsh -lic|bash -lic) node -p/, code: 127 }];
/** A login sh with node, so the session check is all a run exercises. */
const SH_NODE: Answer[] = [
  { match: /^sh -lc node -p/, code: 0, stdout: "/opt/node/bin/node\n" },
  { match: /^test -x \/opt\/node\/bin\/node$/, code: 0 },
];

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, {
    env: sb.env,
    // lab: a Mac in the GUI session; bgmac: its core started over ssh; tux: not a Mac.
    machines: { lab: {}, bgmac: { session: "Background" }, tux: { os: "Linux" } },
  });
  env = {
    ...sb.env,
    PATH: `${fake.binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${sb.env.PATH ?? ""}`,
    HOME: fake.home,
  };
});

afterAll(async () => {
  await fake.close();
  sb.cleanup();
});

describe("script/install-remote", () => {
  it("builds, writes the bundle, a node-pinned wrapper and the missing templates there, then lists the agents", async () => {
    const lab = fake.machine("lab");
    // One template is already the user's own there: it must be left alone.
    const templates = path.join(lab.home, ".config", "herdr-core", "templates");
    mkdirSync(templates, { recursive: true });
    writeFileSync(
      path.join(templates, "reviewer.md"),
      "---\nname: reviewer\ncommand: mine\n---\nmine\n",
    );

    const { stdout, stderr } = await execFileAsync(SCRIPT, ["lab"], { env, cwd: ROOT, ...BIG });
    // This host's login sh finds node; the route is named.
    expect(stdout).toMatch(/^node on lab: \S+ \((sh -lc|zsh -lic|bash -lic)\)$/m);
    // The core there is in the GUI session: said, and no warning.
    expect(stdout).toContain("session: Aqua");
    expect(stderr).not.toContain("install-remote: warning");
    expect(stdout).toContain("installed lab:~/.local/bin/herdr-swarm");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/implementer.md");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/researcher.md");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/shepherd.md");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/claude-tui.md");
    expect(stdout).not.toContain("templates/reviewer.md");
    // The closing `herdr-swarm agents --json` ran there and printed the registry.
    const agents = JSON.parse(stdout.slice(stdout.indexOf("["))) as { name: string }[];
    expect(agents.map((a) => a.name)).toContain("fake");

    const bundle = path.join(lab.home, ".local", "lib", "herdr-swarm", "herdr-swarm.js");
    expect(statSync(bundle).size).toBeGreaterThan(100_000);
    const wrapper = path.join(lab.home, ".local", "bin", "herdr-swarm");
    expect(statSync(wrapper).mode & 0o777).toBe(0o755);
    const nodeBin = /^node on lab: (\S+) /m.exec(stdout)![1]!;
    expect(readFileSync(wrapper, "utf8")).toBe(
      `#!/bin/sh\nexec "${nodeBin}" "$HOME/.local/lib/herdr-swarm/herdr-swarm.js" "$@"\n`,
    );
    expect(readFileSync(path.join(templates, "reviewer.md"), "utf8")).toContain("command: mine");
    expect(existsSync(path.join(templates, "implementer.md"))).toBe(true);
    expect(readFileSync(path.join(templates, "shepherd.md"), "utf8")).toContain(
      "command: herdr-swarm run claude-acp --shepherd",
    );
    expect(readFileSync(path.join(templates, "claude-tui.md"), "utf8")).toContain(
      "command: claude --name swarm-worker\n",
    );
    // The wrapper runs the installed bundle with that home.
    const version = await execFileAsync(wrapper, ["--version"], {
      env: { ...env, HOME: lab.home },
    });
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

    // The calls went through hc on the machine: exec for node and the final listing, file write for the rest.
    const calls = fake.state.commands.filter((c) => c[0] === "exec" || c[0] === "file");
    expect(calls.map((c) => c.slice(0, 3))).toEqual(
      expect.arrayContaining([
        ["exec", "--on", "lab"],
        ["file", "write", "--on"],
      ]),
    );
    const execArgv = calls.filter((c) => c[0] === "exec").map((c) => c.slice(c.indexOf("--") + 1));
    // The reachability probe comes first, then the node probes, then the listing.
    expect(execArgv[0]).toEqual(["uname", "-s"]);
    expect(execArgv[1]).toEqual(["sh", "-lc", "node -p process.execPath"]);
    expect(execArgv.at(-1)).toEqual(["herdr-swarm", "agents", "--json"]);
    // The session check ran in a terminal there (hc exec would show the core's own
    // session, not the holder's), and that terminal was removed afterwards.
    expect(fake.state.commands).toContainEqual([
      "run",
      "--on",
      "lab",
      "--json",
      "--",
      "launchctl",
      "managername",
    ]);
    expect(fake.state.commands.some((c) => c[0] === "rm" && /^lab\/t\d+$/.test(c[1] ?? ""))).toBe(
      true,
    );
    expect(lab.terminals.size).toBe(0);

    // Running it again changes nothing and still ends with the listing.
    const again = await execFileAsync(SCRIPT, ["lab"], { env, cwd: ROOT, ...BIG });
    expect(again.stdout).not.toContain("templates/");
    expect(again.stdout).toContain('"name"');
    await expect(execFileAsync(SCRIPT, [], { env, cwd: ROOT })).rejects.toMatchObject({ code: 2 });
  }, 60_000);

  it("replaces a template there that is still an earlier shipped version, and keeps an edited one", async () => {
    const lab = fake.machine("lab");
    const templates = path.join(lab.home, ".config", "herdr-core", "templates");
    mkdirSync(templates, { recursive: true });
    const rel = "templates/claude-tui.md";
    const { stdout: revs } = await execFileAsync("git", ["log", "--format=%H", "--", rel], {
      cwd: ROOT,
    });
    const first = revs.trim().split("\n").at(-1)!;
    const { stdout: shipped } = await execFileAsync("git", ["show", `${first}:${rel}`], {
      cwd: ROOT,
    });
    const now = readFileSync(path.join(ROOT, rel), "utf8");
    // The file's first committed version differs from today's, or there is nothing to tell apart.
    expect(shipped).not.toBe(now);
    writeFileSync(path.join(templates, "claude-tui.md"), shipped);
    const edited = `${now}\nAnd one line of my own.\n`;
    writeFileSync(path.join(templates, "shepherd.md"), edited);

    const { stdout } = await execFileAsync(SCRIPT, ["lab"], { env, cwd: ROOT, ...BIG });
    expect(stdout).toContain("updated lab:~/.config/herdr-core/templates/claude-tui.md");
    expect(readFileSync(path.join(templates, "claude-tui.md"), "utf8")).toBe(now);
    expect(stdout).not.toContain("templates/shepherd.md");
    expect(readFileSync(path.join(templates, "shepherd.md"), "utf8")).toBe(edited);
  }, 60_000);

  it("warns when the core on a Mac is outside the GUI session, and skips the check elsewhere", async () => {
    const PATH = scriptedHc(SH_NODE);
    const opts = { env: { ...env, PATH }, cwd: ROOT, ...BIG };

    // A core started over ssh: Background session, locked keychain. Said on stderr;
    // the install still completes and ends with the listing (exit 0).
    const background = await execFileAsync(SCRIPT, ["bgmac"], opts);
    expect(background.stderr).toContain(
      "install-remote: warning: the hc core on bgmac runs in a Background session, not the GUI (Aqua) session.",
    );
    expect(background.stderr).toContain(
      "Agents that log in through the keychain (claude) fail there",
    );
    expect(background.stderr).toContain("old hc hold process");
    expect(background.stdout).not.toContain("session: Aqua");
    expect(background.stdout).toContain("installed bgmac:~/.local/bin/herdr-swarm");
    expect(background.stdout).toContain('"name"');
    expect(fake.machine("bgmac").terminals.size).toBe(0);

    // Not a Mac: no launchd, nothing to check, one note line.
    const linux = await execFileAsync(SCRIPT, ["tux"], opts);
    expect(linux.stdout).toContain("session: not checked (Linux, not Darwin)");
    expect(linux.stderr).not.toContain("install-remote: warning");
    expect(linux.stdout).toContain('"name"');
    expect(fake.state.commands.filter((c) => c[0] === "run" && c.includes("tux"))).toEqual([]);
  }, 90_000);

  it("stops before any discovery when hc cannot reach the machine", async () => {
    // hc refuses `--on` a machine it does not have (or cannot reach) with one JSON
    // error on stderr: said in hc's words and ours, exit 1, nothing probed or written.
    const before = fake.state.commands.length;
    await expect(execFileAsync(SCRIPT, ["nope"], { env, cwd: ROOT, ...BIG })).rejects.toMatchObject(
      {
        code: 1,
        stderr: expect.stringMatching(
          /^hc: unknown machine "nope" \(machines: lab, bgmac, tux\)\ninstall-remote: cannot reach nope; hc machine ls shows when it comes back$/m,
        ),
        stdout: expect.not.stringContaining("node not found"),
      },
    );
    expect(fake.state.commands.slice(before)).toEqual([
      ["exec", "--on", "nope", "--json", "--timeout", "120", "--", "uname", "-s"],
    ]);
  }, 60_000);

  it("finds node through zsh when a login sh has none", async () => {
    // A login sh (bash in POSIX mode) reads no ~/.zshrc: node only shows up in zsh.
    const PATH = scriptedHc([
      { match: /^sh -lc node -p/, code: 127 },
      { match: /^zsh -lic node -p/, code: 0, stdout: "/opt/node/bin/node\n" },
      { match: /^test -x \/opt\/node\/bin\/node$/, code: 0 },
    ]);
    const { stdout } = await execFileAsync(SCRIPT, ["lab"], {
      env: { ...env, PATH },
      cwd: ROOT,
      ...BIG,
    });
    expect(stdout).toContain("node on lab: /opt/node/bin/node (zsh -lic)");
    expect(
      readFileSync(path.join(fake.machine("lab").home, ".local", "bin", "herdr-swarm"), "utf8"),
    ).toBe(
      '#!/bin/sh\nexec "/opt/node/bin/node" "$HOME/.local/lib/herdr-swarm/herdr-swarm.js" "$@"\n',
    );
  }, 60_000);

  it("falls back to the usual places, then nodenv, and says when there is none", async () => {
    const fixed = scriptedHc([
      ...NO_SHELL_NODE,
      { match: /^test -x \/opt\/homebrew\/bin\/node$/, code: 1 },
      { match: /^test -x \/usr\/local\/bin\/node$/, code: 0 },
    ]);
    const viaFixed = await execFileAsync(SCRIPT, ["lab"], {
      env: { ...env, PATH: fixed },
      cwd: ROOT,
      ...BIG,
    });
    expect(viaFixed.stdout).toContain("node on lab: /usr/local/bin/node (fixed path)");

    const nodenv = scriptedHc([
      ...NO_SHELL_NODE,
      { match: /^test -x \/(opt\/homebrew|usr\/local)\/bin\/node$/, code: 1 },
      {
        match: /nodenv" which node$/,
        code: 0,
        stdout: "/home/u/.nodenv/versions/24.7.0/bin/node\n",
      },
      { match: /^test -x \/home\/u\/\.nodenv\/versions\/24\.7\.0\/bin\/node$/, code: 0 },
    ]);
    const viaNodenv = await execFileAsync(SCRIPT, ["lab"], {
      env: { ...env, PATH: nodenv },
      cwd: ROOT,
      ...BIG,
    });
    expect(viaNodenv.stdout).toContain(
      "node on lab: /home/u/.nodenv/versions/24.7.0/bin/node (nodenv)",
    );

    const none = scriptedHc([
      ...NO_SHELL_NODE,
      { match: /^test -x /, code: 1 },
      { match: /nodenv" which node$/, code: 1 },
    ]);
    await expect(
      execFileAsync(SCRIPT, ["lab"], { env: { ...env, PATH: none }, cwd: ROOT, ...BIG }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "node not found on lab (login sh, zsh, bash; /opt/homebrew/bin; /usr/local/bin; nodenv)",
      ),
    });
  }, 90_000);
});
