# Contributing

Read [docs/design.md](docs/design.md) (the contract) and skim
[AGENTS.md](AGENTS.md) (the layout). This file is the short path from a
clone to a mergeable pull request.

## Setup

```sh
pnpm install
prek install        # once: runs script/lint and the commit-message check on each commit
```

Node 22.4 or newer and pnpm 10. Source runs under plain `node` type
stripping, so keep to erasable TypeScript: no enums, parameter properties
or namespaces. Imports use `.ts` extensions.

## Commit messages

Conventional commits, enforced by the `prek` hook: `feat(mods): ...`,
`fix(hc): ...`, `docs: ...`. Pull requests land as merge commits on `main`.

## Checks

| Command | What it runs |
| --- | --- |
| `script/lint` | `tsc --noEmit`, eslint and prettier on `src` and `test`, then each mod that has its `gpui-kit.d.ts` |
| `script/build` | the esbuild bundle, `dist/herdr-swarm.js` |
| `script/test` | the vitest suites |
| `script/check-mods` | load and type-check each mod on a scratch copy (needs `herdr-app`) |

CI runs `script/lint`, `script/build`, then `script/test` with
`HERDR_SWARM_TEST_BUNDLE=1`, so the suites drive the bundle that ships.
Reproduce that locally with:

```sh
script/build
HERDR_SWARM_TEST_BUNDLE=1 script/test
```

Run a single suite by passing its path through: `script/test
test/swarm.test.ts`. Without the variable, the suites run the source.

### Mods

`script/lint` skips a mod's type check, with a note, while
`mods/<name>/gpui-kit.d.ts` is missing. That file is written by Herdr and
is not in git, so it is missing in a fresh checkout and in CI. After any
change under `mods/`, run `script/check-mods`; it is the real check. See
[mods/AGENTS.md](mods/AGENTS.md).

## Tests and the sandbox

- Tests never touch live setup: not the real `hc`, `~/.herdr`,
  `~/.config`, `~/.local/bin`, or `~/.claude/settings.json`. Build the
  environment from `makeSandbox().env` (a temporary `HOME`) and pass it to
  `startFakeHc`. `script/install`, `script/dock-swarm` and
  `script/install-remote` are never run from a test.
- Use the fakes in `test/`: `fake-hc.ts` for herdr-core, `fake-agent.ts`
  for an ACP agent. Test network code against a local server, not a live
  service.
- The suites are described in [test/AGENTS.md](test/AGENTS.md).

## Docs travel with behaviour

- A behaviour change updates [docs/design.md](docs/design.md) in the same
  commit. A socket-protocol change also updates
  [docs/bridge-protocol.md](docs/bridge-protocol.md), `src/state.ts`, each
  `mods/*/bridge.js` and `tools/mock-bridge.mjs`.
- User-facing changes (commands, flags, tools, mods) update
  [README.md](README.md) in the same commit.
- The example configs in [examples/](examples/) are checked by
  `test/docs-examples.test.ts`; keep them loadable when a config field
  changes.

## Pull requests

Branch from `main`, keep the commit set focused, and open a pull request.
Merge once CI is green.
