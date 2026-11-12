// Port of shepherd tests/test_resolver.py, with git and the file system faked.

import { describe, expect, it } from "vitest";

import type { GsdDeps } from "../src/gsd/io.ts";
import { resolve } from "../src/gsd/resolver.ts";
import { deps, fakeFs, fakeRunner } from "./gsd-helpers.ts";

const TMP = "/sandbox/tmp";
const ROOT = `${TMP}/repo`;

/** git that knows the repositories in `repos` and nothing else. */
function fakeGit(repos: string[]) {
  return fakeRunner((argv) => {
    const [cmd, flag, cwd, ...rest] = argv;
    if (cmd !== "git" || flag !== "-C" || rest.join(" ") !== "rev-parse --show-toplevel") {
      return new Error(`unexpected: ${argv.join(" ")}`);
    }
    const top = repos.find((r) => cwd === r || cwd?.startsWith(`${r}/`));
    if (!top) return { code: 128, stderr: "fatal: not a git repository\n" };
    return { stdout: `${top}\n` };
  });
}

function setup(files: string[] = []): GsdDeps & { fs: ReturnType<typeof fakeFs> } {
  return { ...deps({ run: fakeGit([ROOT]), home: "/sandbox" }), fs: fakeFs(files) };
}

describe("resolve", () => {
  it("core", async () => {
    const d = setup([`${ROOT}/.planning/STATE.md`]);
    expect(await resolve(`${ROOT}/src/deep`, d)).toEqual({ root: ROOT, workflow: "core" });
  });

  it("path wins over core", async () => {
    const d = setup([`${ROOT}/.planning/STATE.md`, `${ROOT}/.project/STATE.md`]);
    expect(await resolve(ROOT, d)).toEqual({ root: ROOT, workflow: "path" });
  });

  it("git repo without markers", async () => {
    expect(await resolve(ROOT, setup())).toEqual({ root: ROOT, workflow: "none" });
  });

  it("non-git folder with marker", async () => {
    const plain = `${TMP}/plain`;
    const d = setup([`${plain}/.planning/STATE.md`]);
    expect(await resolve(`${plain}/a`, d)).toEqual({ root: plain, workflow: "core" });
  });

  it("empty cwd", async () => {
    const d = setup();
    expect(await resolve("", d)).toEqual({ root: null, workflow: "none" });
    expect((d.run as ReturnType<typeof fakeRunner>).calls).toEqual([]);
  });

  // Not in the Python suite: the walk up stops at home, and git failing to start is "not git".
  it("walk up stops at home", async () => {
    const d = setup(["/.planning/STATE.md"]);
    expect(await resolve("/sandbox/x/y", d)).toEqual({ root: null, workflow: "none" });
    const outside = setup(["/.planning/STATE.md"]);
    expect(await resolve("/elsewhere/y", outside)).toEqual({ root: "/", workflow: "core" });
  });

  it("git that cannot start counts as no repository", async () => {
    const d = {
      ...setup([`${ROOT}/.planning/STATE.md`]),
      run: fakeRunner(() => new Error("spawn git ENOENT")),
    };
    expect(await resolve(`${ROOT}/src`, d)).toEqual({ root: ROOT, workflow: "core" });
  });
});
