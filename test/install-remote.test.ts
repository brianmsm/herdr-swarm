import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startFakeHc, type FakeHc } from "./fake-hc.ts";
import { makeSandbox, type Sandbox } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "script", "install-remote");

let sb: Sandbox;
let fake: FakeHc;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  sb = makeSandbox();
  fake = await startFakeHc(sb.dir, { env: sb.env, machines: { lab: {} } });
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

    const { stdout } = await execFileAsync(SCRIPT, ["lab"], {
      env,
      cwd: ROOT,
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(stdout).toContain(`node on lab: ${process.execPath}`);
    expect(stdout).toContain("installed lab:~/.local/bin/herdr-swarm");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/implementer.md");
    expect(stdout).toContain("installed lab:~/.config/herdr-core/templates/researcher.md");
    expect(stdout).not.toContain("templates/reviewer.md");
    // The closing `herdr-swarm agents --json` ran there and printed the registry.
    const agents = JSON.parse(stdout.slice(stdout.indexOf("["))) as { name: string }[];
    expect(agents.map((a) => a.name)).toContain("fake");

    const bundle = path.join(lab.home, ".local", "lib", "herdr-swarm", "herdr-swarm.js");
    expect(statSync(bundle).size).toBeGreaterThan(100_000);
    const wrapper = path.join(lab.home, ".local", "bin", "herdr-swarm");
    expect(statSync(wrapper).mode & 0o777).toBe(0o755);
    expect(readFileSync(wrapper, "utf8")).toBe(
      `#!/bin/sh\nexec "${process.execPath}" "$HOME/.local/lib/herdr-swarm/herdr-swarm.js" "$@"\n`,
    );
    expect(readFileSync(path.join(templates, "reviewer.md"), "utf8")).toContain("command: mine");
    expect(existsSync(path.join(templates, "implementer.md"))).toBe(true);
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
    expect(execArgv[0]).toEqual(["sh", "-lc", "node -p process.execPath"]);
    expect(execArgv.at(-1)).toEqual(["herdr-swarm", "agents", "--json"]);

    // Running it again changes nothing and still ends with the listing.
    const again = await execFileAsync(SCRIPT, ["lab"], {
      env,
      cwd: ROOT,
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(again.stdout).not.toContain("templates/");
    expect(again.stdout).toContain('"name"');
    await expect(execFileAsync(SCRIPT, [], { env, cwd: ROOT })).rejects.toMatchObject({ code: 2 });
  }, 60_000);
});
