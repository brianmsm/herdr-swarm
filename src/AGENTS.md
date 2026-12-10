# src

## Layout

- `cli.ts`: the only entry point; dispatches `run`, `agents`, `ctl`,
  `spawn`, `ls`, `mcp`, `a2a`, `tunnel` and the ops (`prompt`, `wait`, `read`,
  `cancel`, `kill`, `answer`, `keys`, `answer-menu`, `command`, `config`, and a
  shepherd's `stop`, `adopt`, `release`), and `triage-label` and
  `triage-eval` over `gsd/corpus.ts`.
- `sessions.ts`: one-shot native ACP session listing, local resume lock and live-session guard.
- `bridge.ts`: `run`, one process per agent: spawns the adapter, the ACP
  client, the turn queue, permissions, PTY stdin/stdout, signals, exit
  paths, and the MCP server it injects into the session. The agent's
  config options: `State.config` from `session/new`, `--model` and
  `--effort` set before the session is published (`startOption`),
  `config.set`, and the record of what the agent offers (`writeAgentCache`).
  With
  `--shepherd`: the `Watcher`, the event buffer and its flush as one
  `event` turn, `State.shepherd`, the waiting status rule, the
  `shepherd.*` requests (pause, resume, stop, adopt, release), with
  `--gsd` the watcher's advisor (`Caps` and `nextFor` from
  `gsd/next.ts`; with `--golden`, `Golden` from `gsd/golden.ts`, and
  handled events held as notes, `due()`), and, when
  it exits, the interrupt and release of adopted members and the removal
  of its own role label (`leave`, started by `beginClose`).
- `replay-media.ts`: native user-media replay, exact Codex historical wrapper
  recognition, bounded raster preparation queue and compact display metadata.
- `attachment-preview.ts`, `preview-ledger.ts`: bounded private raster
  copies and atomic acknowledged-turn display metadata for local previews;
  separate from ACP payloads and keyed to the exact bridge incarnation.
- `clipboard.ts`, `native-worker.ts`, `image-normalize.ts`: one-shot local
  paste staging and bounded optional image reduction, outside agent RPC
  clipboard access. Native helpers live in `tools/clipboard/`.
- `prompt-files.ts`: validation and bounded reads of explicitly selected
  local prompt files; maps them to ACP image blocks or resource links.
- `rpc-server.ts`: the bridge's TCP line-JSON-RPC server: token auth,
  broadcast.
- `state.ts`: the merged session snapshot (`State`, `Entry`, `Shepherd`,
  `ConfigOption`) late clients get, and its merge rules. `normalizeConfig`
  turns ACP's `configOptions` into `ConfigOption[]`; `findConfigOption`
  resolves `model`, `effort`, an id or a category to an option.
- `stdin.ts`: `PromptReader`: PTY bytes to prompts; a bracketed paste is one
  prompt. `LineEditor`: the echo and line editing of a bridge that holds
  its terminal in raw mode.
- `osc.ts`: OSC 7501 status encoding, and a parser used by tests.
- `handlers.ts`: ACP client handlers `fs/*` and `terminal/*`.
- `ring.ts`: byte ring buffer: the adapter's stderr tail and an ACP
  terminal's output. `decodeTail`: text from bytes cut at the front.
- `render.ts`: `MarkdownStream`, what the bridge prints of agent text on a
  real terminal: light markdown styling and word wrap, streamed.
- `width.ts`: `charWidth`, the terminal columns of a character, for the
  wrap and for erasing typed text.
- `swarm.ts`: the swarm library: list, spawn, prompt, wait, read, cancel,
  kill, answer a permission, list pending permissions, read and set a
  bridge's config options (`getConfig`, `setConfig`), press keys in a
  plain terminal of the caller's swarm (`pressKeys`) and answer its
  question menu (`answerMenu`, over `gsd/menu.ts`), both behind
  `requireKeysTarget`, the one check of whose terminal it is; format a
  transcript, and a shepherd's stop, adopt and release. `listSwarm` marks
  the members of live shepherds (`shepherd`, `via`). Picks the route per
  target (see Conventions).
- `shepherd.ts`: `Watcher`, a shepherd's members (children plus terminals
  labelled `herdr.swarm.shepherd`) followed through three `hc events`
  processes: the member map, the `SwarmEvent`s with their fetched details,
  restart and reconciliation, adopt (and what it refuses), release,
  interrupt, and hc's `first_message` of a template member (`joined` with
  `task`, then `ready`). With an injected `GsdAdvisor` (`--gsd`): `next`
  on a TUI member's `done`, `Member.held` on a cap, and the member's next
  `working` after an advance suggestion recorded in its `Caps`. Also
  `formatEventPrompt`, the text of an event turn, with its `<next>` line.
- `remote.ts`: driving a bridge on another machine by running
  `herdr-swarm <op> tX --json` there with `hc exec --on`.
- `tunnel.ts`: `tunnel <machine>/<tX>`, a loopback port here to a bridge
  on an ssh machine for a client that must stream (the `acp` pane): the
  ssh target from `hcMachines`, the port label, the token read there
  with `hc file read --on`, one `ssh -W` per connection (`sshArgs`;
  `HERDR_SWARM_SSH` replaces the program; `MAX_CONNECTIONS` at a time),
  the `herdr.swarm.tunnel` and
  `.tunnel.port` labels on its own terminal, and its exit with the
  bridge's terminal or after `SSH_FAILURES` connections in a row that
  ssh failed. `close` is every way out: the token file and both labels
  go there. The mods repeat `sshTarget`'s refusals (`noTunnel`). Uses `hc.ts`, `paths.ts` and `util.ts`.
- `ops.ts`: the CLI ops `prompt|wait|read|cancel|kill|answer|keys|answer-menu|command|config` and a
  shepherd's `stop|adopt|release` with stable JSON; the MCP tools return
  the same shapes. `remote.ts` runs these on a machine, so an op added
  here is one a remote route can use.
- `mcp.ts`: the stdio MCP server an agent gets: swarm tools over
  `swarm.ts`, `remotes` and `delegate*` over `a2a-client.ts`, and the
  short instructions and the `guide` tool's text (per installed agent,
  the models and efforts in its record). In shepherd mode (`HERDR_SWARM_SHEPHERD=1`, set by a
  shepherd bridge): `adopt` and `release`, `spawn` defaulting to `parent`
  permissions, and the shepherd's rules in `guide`; with
  `HERDR_SWARM_GSD=1` as well (`--gsd`), what to do with `<next>`.
- `membership.ts`: the `herdr.swarm.shepherd` label: the value a shepherd
  writes (`t5`, or `t5@<origin>` on another machine's terminal) and how a
  value is read. Also the role and origin labels of a shepherd's own terminal and
  `isShepherd`, a record of a live one. Uses `hc.ts` only; `shepherd.ts` and `swarm.ts` use it.
- `rules.ts`: the shepherd's rules as text, no imports. `bridge.ts` puts
  them at the head of a shepherd's first prompt; `mcp.ts` repeats them in
  `guide`. Also the length limit of the MCP instructions.
- `a2a-server.ts`: `a2a serve`, the A2A daemon over `node:http` and the SDK
  core handlers: a card per role, token auth, contexts mapped to child
  terminals and tasks to turns, the idle reaper, `GET /status`.
- `a2a-client.ts`: the remotes file, target resolution, `delegate*`.
- `a2a.ts`: the `a2a` CLI (`start`, `stop`, `status`, `serve`, `remotes`,
  `card`, `send`, `task`, `cancel`).
- `hc.ts`: every `hc` invocation (`hc`, `hcJson`, `hcGet`, `hcExec`,
  `hcMachines`, `hcSendUntagged`, the long-lived `hcEvents`), `HcError` with hc's error
  `kind`, and address helpers (`splitAddress`: `machine/tX`).
- `spawn.ts`: builds `hc run --bg --json` argument lists for agents and
  templates. It also has `shepherdFlags`, the check of the shepherd
  flag chain, and `templateSpawnOptions` for `spawn --template`.
- `template.ts`: `spawn <agent> --template NAME`. It checks the template
  against `hc templates`, reads its file, merges its `herdr-swarm run`
  flags under the caller's (`mergeTemplateFlags`) and frames the body
  plus the task as hc does (`templatePrompt`). It uses `hc.ts`,
  `paths.ts` and types from `bridge.ts`, and is used by `spawn.ts`.
- `ctl.ts`: `ctl` argument parsing, endpoint resolution (port label, token
  file), the socket client.
- `registry.ts`: the built-in agent table, user overrides, PATH lookup with
  the install-directory fallback (`findCommand`).
- `gsd/`: the GSD rules layer ported from shepherd, wired into a
  `--gsd` shepherd through `next.ts` (`nextFor`: a terminal record to the
  suggestion a `done` carries, `GsdNext`; `Caps`, the confirmed advances
  that feed the stall guard and rate limits; `wantsClear`);
  `resolver.ts` (cwd to root and workflow), `router.ts` (each workflow's
  router to a `NextStep`), `policy.ts` (`decide`), `space.ts` (checkouts,
  siblings, the branch pin), `history.ts` (stall and rate inputs),
  `menu.ts` (the AskUserQuestion parser and closed-loop answerer over an
  injected `MenuIo`), `types.ts` (`viewOf` an `HcTerminal`); programs
  and files only through the injected `io.ts` runner and fs. `py.ts`: the
  Python behaviours the port reproduces (formatting, slicing, sorted
  JSON). `triage.ts` (`--triage`): the classifier backends, the prompt,
  `scrub` and `classify`, whose verdict can veto a golden answer. `corpus.ts`: the triage
  cases, their scores and the text `triage-label` and `triage-eval` print. `golden.ts`
  (`--golden`): acts on the suggestion through injected `GoldenActs`,
  `liveGoldenActs` being `swarm.ts`'s `sendCommand`, `answerMenu` and
  `prompt`.
- `agents.ts`: the `agents` listing, and the record of what each agent
  offers (`writeAgentCache`, `readAgentCache`, `cachedValues`):
  `~/.herdr/swarm/agents/<agent>.json`. `paths.ts`: config, remotes, token
  and agent-record paths, and `ensureNodeOnPath`, the running node's
  directory on `PATH` (in front of a `node` that cannot start in the agent's folder, for `run`). `version.ts`. `util.ts`: `errorMessage`,
  `toError`, `tokenMatches`, `positiveNumber`, `printJson`, `formatTable`, `tailChars`, `withTimeout`,
  `writePrivateFile` (every token and record this tool writes), `sleep`.

## Conventions

- Dependency direction: `cli.ts` at the top; `mcp.ts`, `ops.ts` and the
  A2A files reach terminals through `swarm.ts`; `swarm.ts` uses `hc.ts`,
  `ctl.ts`, `remote.ts`, `spawn.ts` and `gsd/menu.ts` and `gsd/policy.ts`;
  `shepherd.ts` uses `hc.ts`,
  `swarm.ts`, `gsd/next.ts` and `gsd/resolver.ts` (`gitRoot`); `bridge.ts` builds the
  advisor from `gsd/next.ts`. `osc.ts`, `paths.ts`, `ring.ts`,
  `width.ts`, `util.ts` and `version.ts` import nothing local, and anything
  may import `util.ts`; `rpc-server.ts` imports it only; `stdin.ts` and
  `render.ts` import `width.ts` only, `handlers.ts` `ring.ts` only. `bridge.ts` reaches `swarm.ts` only through
  `shepherd.ts`, for its members, and, under `--golden`, through
  `gsd/golden.ts`; `swarm.ts` takes types only from `bridge.ts`
  and `shepherd.ts`, and from `state.ts` types and the pure `toolCallLine`;
  `state.ts` takes types from `shepherd.ts`, and `decodeTail` from `ring.ts`. `agents.ts` uses
  `registry.ts`, `paths.ts` and `state.ts`; `bridge.ts` and `mcp.ts` use it.
  `gsd/*` imports nothing local outside `gsd/` except `hc.ts` types and `util.ts`, but
  `gsd/golden.ts`, the one module there that types into terminals: it
  uses `swarm.ts`, `hc.ts` and `util.ts`, and nothing in `gsd/` imports it.
- Three routes to a target, chosen in `swarm.ts`: a terminal labelled
  `herdr.swarm=acp` is a bridge and is driven over its socket; a bridge on
  another machine through `remote.ts`, falling back to hc when herdr-swarm
  is not installed there (`NoSwarmThere`); any other terminal through hc
  (`hc send`, `wait`, `read`, `interrupt`, `kill`). A new operation needs
  all three; `keys`, `answer_menu` and `command` have the hc route only,
  since they refuse a bridge. `command` sends untagged (`hcSendUntagged`,
  no `HC_TERMINAL_ID`): a wrapped slash command reaches the agent as chat. The shepherd's controls have the first two only: nothing but
  its bridge holds the buffer and the members. `config` has the first two
  only as well: a terminal that is not a bridge has no config options.
- The bridge publishes itself through labels on its own terminal
  (`herdr.swarm.port`, `.agent`, `.session`, `.permissions`, `.role`);
  clients find it there, never by scanning ports.
- Children are spawned with `--no-notify`: hc would otherwise type exit
  notes into the parent PTY, and the bridge runs PTY input as prompts.
- A bridge reports status only through `report()` (OSC 7501 on stdout plus
  the `status` notification). Agent text is stripped of control characters
  before it reaches the PTY so an agent cannot forge a report.
- Every exit path of the bridge removes its token file and clears its
  status; add new cleanup to the shared close path (`beginClose` for what
  must start at once, `finish` for the end), not to one signal.
- The MCP server gets a fixed allowlist of environment variables
  (`MCP_ENV_KEYS` in `bridge.ts`); a new variable it needs must be added
  there. What the bridge itself tells the server (`HERDR_SWARM_PARENT_PORT`,
  `_TOOL_TIMEOUT`, `_SHEPHERD`, `_GSD`, `_GOLDEN`) is set in `swarmMcpServer`.
- JSON printed by ops and returned by MCP tools is a stable interface:
  extend it, do not rename fields.
