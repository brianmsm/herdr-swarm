# herdr-swarm

TypeScript ESM CLI (Node >= 22, pnpm) that runs ACP agents inside herdr-core
terminals and serves a control socket per agent. One bundle:
`dist/herdr-swarm.js`. Default branch `main`.

## Layout

- `docs/design.md`: goals, architecture, phases, decisions. The contract.
- `docs/bridge-protocol.md`: the socket protocol (`hello`, `prompt`,
  `state`, notifications, OSC 7501 mapping). The contract.
- `src/cli.ts`: entry point; dispatches `run`, `agents`, `ctl`, `spawn`.
- `src/bridge.ts`: `run`: spawns the adapter, ACP client, turn queue,
  permissions, PTY stdin/stdout, signals, exit paths.
- `src/rpc-server.ts`: the TCP line-JSON-RPC server, token auth, broadcast.
- `src/state.ts`: merged session snapshot (`State`, `Entry`) and merge rules.
- `src/handlers.ts`: ACP client handlers `fs/*` and `terminal/*`.
- `src/osc.ts`: OSC 7501 encoding and a parser for tests.
- `src/registry.ts`: built-in agent table, user overrides, PATH lookup.
- `src/ctl.ts`: `ctl` argument parsing, endpoint resolution, socket client.
- `src/spawn.ts`: `spawn`: builds and runs `hc run --bg --json`.
- `src/agents.ts`: `agents` listing. `src/hc.ts`: `hc` helpers.
- `src/paths.ts`: config file and token paths. `src/version.ts`.
- `test/fake-agent.ts`: scripted ACP agent for tests (env `FAKE_*`).
- `test/helpers.ts`: sandbox, bridge launcher, test socket client.
- `test/*.test.ts`: bridge end-to-end, registry, ctl/spawn args, state/osc.
- `mods/acp/`: the Herdr agent pane (`main.js` UI, `bridge.js` socket client
  and model). `mods/acp-new/`: the spawn dialog. `tools/mock-bridge.mjs`:
  a protocol mock for mod development. `script/install` copies the mods
  into `~/.config/herdr-app/mods/` (Herdr does not hot-reload symlinks).
- `script/`: `build`, `test`, `lint`, `install`.

## Commands

- `pnpm install`
- `script/build`: esbuild bundle with version injected.
- `script/test`: `vitest run`.
- `script/lint`: `tsc --noEmit`, `eslint src test`, `prettier --check`.
- `script/install`: build, link `~/.local/bin/herdr-swarm` and the mod.
- `prek run --all-files`: pre-commit hooks (`.pre-commit-config.yaml`).

## Constraints

- Source runs under plain `node` type stripping: no enums, parameter
  properties or namespaces (`erasableSyntaxOnly`). Imports use `.ts`.
- `src/**` and `test/**` are linted; `mods/**`, `tools/**`, `dist/**` are not.
- Registry override file: `~/.config/herdr-swarm/agents.json` or
  `HERDR_SWARM_CONFIG`. Token files: `~/.herdr/swarm/<id>.token`.
