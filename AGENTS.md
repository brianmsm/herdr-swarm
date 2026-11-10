# herdr-swarm

TypeScript ESM CLI (Node >= 22, pnpm) that runs ACP agents inside herdr-core
terminals, serves a control socket per agent, gives agents MCP tools over
the swarm, and bridges it to A2A agents outside Herdr. One bundle:
`dist/herdr-swarm.js`. Default branch `main`.

## Layout

- `docs/design.md`: goals, architecture, phases, decisions. The contract.
- `docs/bridge-protocol.md`: the socket protocol (`hello`, `prompt`,
  `state`, notifications, OSC 7501 mapping). The contract.
- `src/cli.ts`: entry point; dispatches `run`, `agents`, `ctl`, `spawn`,
  `ls`, `mcp`, `a2a` and the ops `prompt`, `wait`, `read`, `cancel`,
  `kill`, `answer`.
- `src/bridge.ts`: `run`: spawns the adapter, ACP client, turn queue,
  permissions, PTY stdin/stdout, signals, exit paths, MCP server injection.
- `src/stdin.ts`: `PromptReader`: PTY bytes to prompts; a bracketed paste
  is one prompt.
- `src/swarm.ts`: the swarm library: `listSwarm`, `spawnChild`, `prompt`,
  `wait`, `read`, `lastAgentText`, `cancel`, `kill`, `answerPermission`,
  `formatTranscript`. Bridges over their socket, other terminals through
  hc, bridges on a machine (`machine/tX`) through `remote.ts`.
- `src/remote.ts`: driving a remote bridge: `remoteOp` runs `herdr-swarm
  <op> tX --json` there with `hc exec --on`; machines without herdr-swarm
  are remembered (`NoSwarmThere`) and fall back to hc.
- `src/ops.ts`: the CLI ops `prompt|wait|read|cancel|kill|answer` with
  stable JSON (the MCP tools' shapes).
- `src/mcp.ts`: `mcp`: the stdio MCP server (twelve tools: eight over
  `swarm.ts`, `remotes` and `delegate*` over `a2a-client.ts`).
- `src/a2a-server.ts`: `a2a serve`: the A2A daemon over `node:http` and
  the `@a2a-js/sdk` core handlers (cards per role, token auth, the
  executor mapping contexts to child terminals and tasks to turns, the
  idle reaper, `GET /status`).
- `src/a2a-client.ts`: remotes file, target resolution, `delegate`,
  `delegateWait`, `delegateCancel`, `delegateTask`, `remoteCard`,
  `listRemotes` over the SDK client.
- `src/a2a.ts`: the `a2a` CLI: `start` (hc run of the daemon), `stop`,
  `status`, `serve` flags, `remotes`, `card`, `send`, `task`, `cancel`.
- `src/rpc-server.ts`: the TCP line-JSON-RPC server, token auth, broadcast.
- `src/state.ts`: merged session snapshot (`State`, `Entry`) and merge rules.
- `src/handlers.ts`: ACP client handlers `fs/*` and `terminal/*`.
- `src/osc.ts`: OSC 7501 encoding and a parser for tests.
- `src/registry.ts`: built-in agent table, user overrides, PATH lookup
  with the install-directory fallback (`findCommand`).
- `src/ctl.ts`: `ctl` argument parsing, endpoint resolution, socket client.
- `src/spawn.ts`: `spawn`: builds and runs `hc run --bg --json`.
- `src/agents.ts`: `agents` listing. `src/hc.ts`: `hc` helpers, `hcExec`
  (`hc exec --on`), `hcMachines`, remote address helpers.
- `src/paths.ts`: config, remotes and token file paths. `src/version.ts`.
- `test/fake-agent.ts`: scripted ACP agent for tests (env `FAKE_*`).
- `test/fake-hc.ts`: in-process fake herdr-core plus the `hc` shim it
  serves (`startFakeHc`); simulates machines (`--on`, `machine/tX`,
  `exec`, `file write`, `machine ls`); tests never touch the real `hc`
  or `~/.herdr`.
- `test/helpers.ts`: sandbox, bridge launcher, test socket client.
- `test/*.test.ts`: bridge end-to-end, stdin reader, swarm library and
  `ls` (fake hc), MCP server (MCP client over stdio), registry, ctl/spawn
  args, state/osc, the A2A daemon (in-process, SDK client over a real
  port, fake hc), the A2A client (against a scripted SDK server), the
  `a2a` CLI (`start`/`status`/`stop` under the fake hc), the CLI ops'
  JSON, remote driving (a fake machine with and without herdr-swarm) and
  `script/install-remote` against a fake machine.
- `templates/`: role templates (`reviewer`, `implementer`, `researcher`)
  copied to `~/.config/herdr-core/templates/` by `script/install` when
  missing.
- `mods/acp/`: the Herdr agent pane (`main.js` UI, `bridge.js` socket client
  and model). `mods/acp-new/`: the spawn dialog. `tools/mock-bridge.mjs`:
  a protocol mock for mod development. `script/install` copies the mods
  into `~/.config/herdr-app/mods/` (Herdr does not hot-reload symlinks).
- `script/`: `build`, `test`, `lint`, `install`, `dock-swarm`, `install-remote`.

## Commands

- `pnpm install`
- `script/build`: esbuild bundle with version injected.
- `script/test`: `vitest run`.
- `script/lint`: `tsc --noEmit`, `eslint src test`, `prettier --check`, then
  `tsc -p mods/<name>/jsconfig.json` per mod (skipped, with a note, while its
  `gpui-kit.d.ts` is missing: `herdr-app check mods/<name>` writes it).
- `script/install`: build, install `~/.local/bin/herdr-swarm`, record the
  repo path in `~/.herdr/swarm/repo` (the acp mod runs the mock from it),
  install the mods and the missing templates.
- `script/install-remote <machine>`: build, then install the bundle, a
  node-pinned wrapper and the missing templates on an hc machine.
- `prek run --all-files`: pre-commit hooks (`.pre-commit-config.yaml`).

## Constraints

- Source runs under plain `node` type stripping: no enums, parameter
  properties or namespaces (`erasableSyntaxOnly`). Imports use `.ts`.
- `src/**` and `test/**` are linted; `mods/**` is type-checked only (plain JS
  with JSDoc under Herdr's strict `jsconfig.json`, committed; `gpui-kit.d.ts`
  is not); `tools/**`, `dist/**` are neither.
- Registry override file: `~/.config/herdr-swarm/agents.json` or
  `HERDR_SWARM_CONFIG`. A2A remotes: `~/.config/herdr-swarm/remotes.json`
  or `HERDR_SWARM_REMOTES`. Token files: `~/.herdr/swarm/<id>.token`;
  the A2A daemon's is `a2a.token`.
- `@a2a-js/sdk` is used through `.`, `./server` and `./client` only; the
  Express, gRPC and database subpaths stay out of the bundle.
