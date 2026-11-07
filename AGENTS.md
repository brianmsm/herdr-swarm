# herdr-swarm

TypeScript ESM CLI (Node >= 22, pnpm) that runs ACP agents inside herdr-core
terminals and serves a control socket per agent. One bundle:
`dist/herdr-swarm.js`. Default branch `main`.

## Layout

- `docs/design.md`: goals, architecture, phases, decisions. The contract.
- `docs/bridge-protocol.md`: the socket protocol (`hello`, `prompt`,
  `state`, notifications, OSC 7501 mapping). The contract.
- `src/cli.ts`: entry point; dispatches `run`, `agents`, `ctl`, `spawn`,
  `ls`, `mcp`.
- `src/bridge.ts`: `run`: spawns the adapter, ACP client, turn queue,
  permissions, PTY stdin/stdout, signals, exit paths, MCP server injection.
- `src/stdin.ts`: `PromptReader`: PTY bytes to prompts; a bracketed paste
  is one prompt.
- `src/swarm.ts`: the swarm library: `listSwarm`, `spawnChild`, `prompt`,
  `wait`, `read`, `cancel`, `kill`, `answerPermission`, `formatTranscript`.
  Bridges over their socket, other terminals through hc.
- `src/mcp.ts`: `mcp`: the stdio MCP server (eight tools) over `swarm.ts`.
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
- `test/fake-hc.ts`: in-process fake herdr-core plus the `hc` shim it
  serves (`startFakeHc`); tests never touch the real `hc` or `~/.herdr`.
- `test/helpers.ts`: sandbox, bridge launcher, test socket client.
- `test/*.test.ts`: bridge end-to-end, stdin reader, swarm library and
  `ls` (fake hc), MCP server (MCP client over stdio), registry, ctl/spawn
  args, state/osc.
- `templates/`: role templates (`reviewer`, `implementer`, `researcher`)
  copied to `~/.config/herdr-core/templates/` by `script/install` when
  missing.
- `mods/acp/`: the Herdr agent pane (`main.js` UI, `bridge.js` socket client
  and model). `mods/acp-new/`: the spawn dialog. `tools/mock-bridge.mjs`:
  a protocol mock for mod development. `script/install` copies the mods
  into `~/.config/herdr-app/mods/` (Herdr does not hot-reload symlinks).
- `script/`: `build`, `test`, `lint`, `install`.

## Commands

- `pnpm install`
- `script/build`: esbuild bundle with version injected.
- `script/test`: `vitest run`.
- `script/lint`: `tsc --noEmit`, `eslint src test`, `prettier --check`, then
  `tsc -p mods/<name>/jsconfig.json` per mod (skipped, with a note, while its
  `gpui-kit.d.ts` is missing: `herdr-app check mods/<name>` writes it).
- `script/install`: build, install `~/.local/bin/herdr-swarm`, the mods
  and the missing templates.
- `prek run --all-files`: pre-commit hooks (`.pre-commit-config.yaml`).

## Constraints

- Source runs under plain `node` type stripping: no enums, parameter
  properties or namespaces (`erasableSyntaxOnly`). Imports use `.ts`.
- `src/**` and `test/**` are linted; `mods/**` is type-checked only (plain JS
  with JSDoc under Herdr's strict `jsconfig.json`, committed; `gpui-kit.d.ts`
  is not); `tools/**`, `dist/**` are neither.
- Registry override file: `~/.config/herdr-swarm/agents.json` or
  `HERDR_SWARM_CONFIG`. Token files: `~/.herdr/swarm/<id>.token`.
