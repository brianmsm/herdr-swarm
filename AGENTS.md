# herdr-swarm

TypeScript ESM CLI (Node >= 22.4, pnpm) that runs ACP agents inside herdr-core
terminals, serves a control socket per agent, gives agents MCP tools over
the swarm, and bridges it to A2A agents outside Herdr. One bundle:
`dist/herdr-swarm.js`. Default branch `main`; PRs land as merge commits.

## Layout

- `docs/design.md`: goals, architecture, phases, decisions. The contract.
- `CONTRIBUTING.md`: the contributor's path: setup, checks, sandbox rules,
  which docs change with behaviour.
- `examples/`: placeholder `agents.json` and `remotes.json` plus a README
  on adapting them; `test/docs-examples.test.ts` loads them and checks the
  Markdown links and JSON blocks.
- `docs/bridge-protocol.md`: the bridge's socket protocol and OSC 7501
  mapping. The contract.
- `src/`: the CLI, bundled from `src/cli.ts`.
- `test/`: vitest suites, a scripted ACP agent and a fake herdr-core.
- `mods/`: Herdr mods (`acp`, `acp-new`, `swarm`, `shepherd`): plain JS,
  clients of the bridge socket.
- `tools/mock-bridge.mjs`: speaks the bridge protocol without an agent, for
  mod development.
- `templates/`: role templates for `hc run <name> "<task>"`; the body is the
  role prompt. Every `*.md` here is installed as a template, so no index
  file lives in it.
- `script/`: `build`, `test`, `lint`, `check-mods`, `install`,
  `dock-swarm`, `install-remote`; `lib-templates.sh` is sourced by the two installers;
  `claude-inbound.cjs` sets Claude Code's `crossSessionInbound` for `install`
  (Swarmr's Setup carries a copy).

## Required

- `prek install` once: the hooks run `script/lint` and require
  conventional-commit messages.
- CI (`.github/workflows/ci.yaml`) runs `script/lint`, `script/build` and
  `script/test` on every pull request and on `main`, on Linux. Merge on
  green: the suite takes about a minute locally, eight there.
- `docs/design.md` and `docs/bridge-protocol.md` change in the same commit
  as the behaviour they describe. A protocol change also touches
  `src/state.ts`, each `mods/*/bridge.js` and `tools/mock-bridge.mjs`.
- User-facing changes (commands, flags, tools, mods) update `README.md` in
  the same commit.
- Source runs under plain `node` type stripping: no enums, parameter
  properties or namespaces (`erasableSyntaxOnly`). Imports use `.ts`.
- `script/install`, `script/dock-swarm` and `script/install-remote` change
  the live setup (`~/.local/bin`, `~/.herdr/swarm`, `~/.config/herdr-app`,
  `~/.config/herdr-core`, `~/.claude/settings.json`, an hc machine). Tests
  never do.

## Commands

```sh
pnpm install
script/build                 # esbuild bundle, version injected
script/test                  # vitest run; args pass through: script/test test/swarm.test.ts
script/lint                  # tsc, eslint, prettier on src and test; tsc per mod
script/check-mods            # load and type-check each mod on a scratch copy (needs herdr-app)
prek run --all-files         # the pre-commit hooks
script/install               # build, wrapper in ~/.local/bin, mods, missing or unedited templates, dock,
                             # crossSessionInbound "accept" in ~/.claude/settings.json while unset
script/install-remote <machine>
```

`script/lint` skips a mod, with a note, while its `gpui-kit.d.ts` is
missing, which is the normal state of a checkout and of CI: after a
change under `mods/`, run `script/check-mods`. See `mods/AGENTS.md`.

## Key libraries

- `@agentclientprotocol/sdk`: the ACP client in the bridge and the fake
  agent in tests.
- `@modelcontextprotocol/server` 2.x with zod 4: the `mcp` stdio server
  (`@modelcontextprotocol/client` in tests only).
- `@a2a-js/sdk`: through `.`, `./server` and `./client` only; the Express,
  gRPC and database subpaths stay out of the bundle.
- `hc` (herdr-core) is a program, not a dependency: every call goes through
  `src/hc.ts`. `hc --skill` prints its manual, `hc schema` its API.

## Files outside the repo

- Registry overrides: `~/.config/herdr-swarm/agents.json` or
  `HERDR_SWARM_CONFIG`.
- A2A remotes: `~/.config/herdr-swarm/remotes.json` or `HERDR_SWARM_REMOTES`.
- Tokens: `~/.herdr/swarm/<terminal>.token`; the A2A daemon's is `a2a.token`.
- `~/.herdr/swarm/agents/<agent>.json`: what each registry agent offered
  at its last session start (models, efforts, modes), written by every
  bridge and read by `mcp.ts` and `mods/acp-new`.
- `~/.herdr/swarm/repo`: this repo's path, written by `script/install`.

## Navigation

- [src/AGENTS.md](src/AGENTS.md): modules and dependency direction.
- [test/AGENTS.md](test/AGENTS.md): the sandbox, the fakes, what each suite
  drives.
- [mods/AGENTS.md](mods/AGENTS.md): mod conventions and how to check a mod.

## Maintaining this index

- Update the affected `AGENTS.md` files in the same change when paths,
  responsibilities, commands, dependencies, or conventions change.
- Keep indexes brief: record semantic entry points and non-obvious
  constraints; link to existing documentation instead of duplicating it.
- Add a directory index only when it provides useful navigation beyond its
  parent; omit generated, vendored, and fixture trees.
- Do not add `CLAUDE.md` files; Claude Code reads `AGENTS.md` natively, and
  a `CLAUDE.md` anywhere in the tree stops every `AGENTS.md` from loading.
