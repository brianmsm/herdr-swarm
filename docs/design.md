# herdr-swarm design

Goal: Herdr spawns, controls, shuts down and interlinks multi-model,
multi-provider agent swarms. herdr-core (`hc`) is the substrate; this
project adds structured control (ACP), agent-to-agent tools (MCP) and a
gateway to agents outside Herdr (A2A).

## Facts this design rests on

- herdr-core holds every terminal in a PTY, records `parent`, keeps
  labels, tracks status from OSC 7501 and streams changes (`hc events`).
  A child ends when its parent's program ends unless `--outlive-parent`.
  Terminals survive Herdr window restarts.
- Inside a terminal herdr-core sets `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`
  and `HC_SCOPE`.
- Herdr adopts a terminal with labels `herdr.space=<id>` and
  `herdr.tab=<id>`. Terminals whose program reports OSC 7501 are agents:
  sidebar status, rollup, sounds, toasts, `agents()`.
- OSC 7501 (spec rev 0.4, superlogical.com/rex/docs/build/program-status):
  `ESC ] 7501 ; state=<s>:app=<name>[:kind=<k>][:msg=<base64>] ESC \`.
  States `idle`, `working`, `done`, `blocked`, `error`; `state=clear`
  removes the record. Kinds `permission`, `question`, `auth`. No handshake
  required.
- Herdr mods run JavaScript over GPUI. They can `net.connect(host, port)`,
  `websocket.connect(url)`, `fetch` (no streaming), `exec`, `hc`, read and
  write files. They cannot listen on sockets or hold a child process.
- ACP (Agent Client Protocol) defines one transport: stdio, newline
  delimited JSON-RPC. The client spawns the agent. `session/new` takes
  `cwd` and `mcpServers`. The agent asks the client for permissions
  (`session/request_permission`), files (`fs/*`) and terminals
  (`terminal/*`).
- A2A v1.0: Agent Card at `/.well-known/agent-card.json`; `SendMessage`,
  `SendStreamingMessage`, `GetTask`, `CancelTask`, `SubscribeToTask`; SSE
  streaming; JSON-RPC, gRPC and HTTP+JSON bindings.

## Architecture

```
Herdr window
  mods: acp (agent pane) · swarm board · spawn dialog
        │ TCP 127.0.0.1, newline JSON-RPC (docs/bridge-protocol.md)
herdr-swarm (one binary)
  run <agent>   one ACP client per agent, started with `hc run`
                spawns the agent over stdio; serves the bridge protocol on a
                local port; reports OSC 7501; reads prompts from its PTY
  mcp           stdio MCP server injected into every session (phase 2)
                tools: spawn, prompt, wait, read, cancel, kill, list,
                answer_permission, remotes, delegate* (A2A)
  a2a           HTTP daemon under `hc run --keep` (phase 3)
                server: Agent Card per role; client: call outside agents
herdr-core (hc): terminals, parent/child, labels, status, machines
```

One bridge process per agent. herdr-core is the supervisor: spawn is
`hc run`, kill is `hc kill`, the tree is `parent`, status is OSC 7501,
discovery is labels, remote is `hc run --on`. A bridge crash closes the
PTY, which ends the agent child (stdin EOF, SIGHUP). A daemon would need
its own registry, its own reaper and would take every session down with
it.

The bridge also behaves like a TUI agent to `hc`: it reads prompts from
its PTY stdin (`hc send` works) and prints the transcript to stdout
(`hc read` works). The socket adds structure; it is not required for
coordination.

## Permissions

No human in the loop. Two modes, set per spawn with `--permissions`:

- `bypass` (default): answer every `session/request_permission` with
  `allow_always` when offered, else `allow_once`. At session start, switch
  the agent to its own bypass mode when the registry names one.
- `parent`: hold the request, report `state=blocked:kind=permission`,
  notify socket clients. The parent answers through the MCP tool
  `answer_permission` (phase 2) or `herdr-swarm ctl <t> answer_permission`.
  A root agent in `parent` mode blocks until something answers.

Use `parent` when the agent works in a potentially destructive area.

## Phases

1. **ACP in Herdr**: `herdr-swarm run`, `agents`, `ctl`, `spawn`; the
   `acp` mod pane and spawn dialog. Targets: Claude Code
   (`claude-agent-acp`), Codex (`codex-acp`), Antigravity CLI (`agy`).
2. **Interlink**: `herdr-swarm mcp`; swarm board mod; roles as hc
   templates in `~/.config/herdr-core/templates`.
3. **Bridge out**: `herdr-swarm a2a` server and client; remote machines
   (bridges run there under `hc run --on`; controlled through `hc exec`).

## Phase 2: interlink

### Swarm tools (`herdr-swarm mcp`)

A stdio MCP server, started by the agent itself. The bridge injects it into
every session through `session/new.mcpServers` as
`{name: "herdr-swarm", command: <node>, args: [<bundle>, "mcp"], env}`.
Both adapters pass stdio servers through; Codex gives the child only an
allow-list of variables, so `env` carries everything the server needs:
`HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `PATH` (with node's
directory), `HOME`, `HERDR_SWARM_CONFIG` and `XDG_CONFIG_HOME` when set.
The server identifies its own terminal from `HC_TERMINAL_ID`; children it
starts with `hc run` get that terminal as `parent` automatically. Tools
appear to Claude and Codex as `mcp__herdr-swarm__<tool>`.

| Tool                | Input                                                                                           | Result                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `spawn`             | `agent` or `template`, `task?`, `name?`, `cwd?`, `permissions?`, `show?`, `notify?`, `outlive?` | `{terminal, agent, name, parent, cwd, permissions}`                                        |
| `prompt`            | `terminal`, `text`                                                                              | `{turn}` (bridge) or hc's `{started, status, turn}`                                        |
| `wait`              | `terminal` or `terminals[]`, `timeoutSeconds?` (default 600)                                    | per terminal: `{settled, status, stopReason, reply, pendingPermissions, exit}`             |
| `read`              | `terminal`, `turns?` (default 1), `maxChars?` (default 16000)                                   | transcript text of the last turns (bridge) or the screen (`hc read`)                       |
| `cancel`            | `terminal`                                                                                      | `null`                                                                                     |
| `kill`              | `terminal`, `graceful?` (default true)                                                          | `null`                                                                                     |
| `list`              | `all?`                                                                                          | the swarm: `{terminal, agent, name, parent, status, permissions, cwd, state}` per terminal |
| `answer_permission` | `terminal`, `requestId`, `optionId`                                                             | `null`                                                                                     |

A target is a bridge when its terminal carries `herdr.swarm=acp`: the tool
talks to its socket. Any other terminal is driven through hc (`hc send`,
`hc wait`, `hc read`, `hc interrupt`, `hc kill`), so a template that
starts a plain TUI agent works too.

`wait` settles when the target has no turn running and none queued after
at least one turn (`turn_end`), when it was never prompted (`idle`), when
a permission request is pending (`permission`, parent mode), on an agent
error, when the agent exits, when an hc-driven target's wait ends because
some terminal sent a message to the caller's own terminal (`message`), or
at the timeout (`settled: false`; call again). With several terminals it
returns when the first settles. `reply` is the agent text of the last
turn, capped; `read` gives more.

`spawn` with `agent` runs `hc run --bg --json --no-notify ... --
herdr-swarm run <agent> ...` and returns once the bridge has published
its port label and its session accepts prompts (the first status
report). With `template` it runs `hc run --bg --json --no-notify
<template> <task>`; hc sends the template body plus the task as the first
message once the program reports status. `--no-notify` is the default
because hc otherwise types exit notes into the parent PTY, which the
bridge would run as prompts; `notify: true` turns that on. Children end
with their parent unless `outlive: true`.

Children are hidden sub-agents by default: `parent` is set, no Herdr
labels, so the Herdr sidebar lists them under the parent's tab without a
pane. `show: true` adds the parent's `herdr.space` label and Herdr opens a
tab for the child's PTY. The `swarm` mod and `tab.new {mod: "acp",
props: {terminal}}` open the rich pane for any child.

The server's `instructions` tell the agent its own terminal, the
workflow (spawn, wait, read, answer_permission), the installed agents and
the templates.

### Roles as hc templates

A role is a herdr-core template, `~/.config/herdr-core/templates/<name>.md`:
frontmatter `name`, `description`, `command`; the body is the role prompt.
`hc run <name> "<task>"` starts the command and types the body plus the
task as the first message. The repo ships examples in `templates/` with
`command: herdr-swarm run claude-acp`; `script/install` copies the ones
that are not yet present. Because hc pastes the first message as one
block, the bridge enables bracketed paste and treats a paste as one
prompt.

### Swarm board (`mods/swarm`)

A sidebar mod built on Herdr's live `terminals()`: the swarm as rows,
indented by `parent`, with status, agent, name and the last status
message. Row actions: open (an `acp` tab attached to the terminal),
prompt, cancel, kill. The header opens the spawn dialog.

### Not in phase 2

hc-backed ACP `terminal/*` handlers. Neither `claude-agent-acp` nor
`codex-acp` calls `terminal/*` or `fs/*`; both run commands themselves and
report them only inside tool calls. The process-backed handlers stay for
agents that do use them.

## Phase 3: bridge out

A2A (Agent2Agent) connects the swarm to agents outside Herdr: another
herdr-swarm on another machine, or any A2A agent. Spec v1.0 (JSON-RPC
binding), `@a2a-js/sdk` 1.3 (core only: `.`, `./server`, `./client`; the
Express, gRPC and database subpaths stay out of the bundle).

### Facts this phase rests on

- A2A 1.0 methods are PascalCase: `SendMessage`, `SendStreamingMessage`,
  `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`, push-config
  methods, `GetExtendedAgentCard`. Clients send `A2A-Version: 1.0`; a
  missing header means 0.3. Streaming is SSE; each event is a JSON-RPC
  response whose `result` holds one of `task`, `message`, `statusUpdate`,
  `artifactUpdate`.
- Task states on the wire: `TASK_STATE_SUBMITTED`, `WORKING`, `COMPLETED`,
  `FAILED`, `CANCELED`, `INPUT_REQUIRED`, `REJECTED`, `AUTH_REQUIRED`.
  A Part is one of `text`, `raw`, `url`, `data`; no `kind`.
- The Agent Card lives at `/.well-known/agent-card.json`; it carries
  `supportedInterfaces[] {url, protocolBinding, protocolVersion}`,
  `capabilities`, `skills[]`, `securitySchemes`, `securityRequirements`.
- The SDK server runs without Express: `DefaultRequestHandler` +
  `InMemoryTaskStore` + `JsonRpcTransportHandler.handle(body, context)`
  over `node:http`; the bare handler does not check `A2A-Version`
  (`validateVersion` does). The client is `ClientFactory.createFromUrl`;
  auth headers go in `RequestOptions.serviceParameters`.
- Claude Code, Codex and Antigravity CLI have no native A2A. A2A 0.3
  clients still exist: older `a2a-sdk` and `@a2a-js/sdk` 0.3.x
  deployments, ADK (which detects 0.3 and 1.0), and Gemini CLI's
  experimental a2a-server. The SDK's `legacyCompat` option belongs to
  its Express layer; without Express, `LegacyJsonRpcTransportHandler`
  (`compat/v0_3/server`) answers 0.3 requests at the same paths and the
  0.3 card is built by hand (the SDK does not export its converter).

### Daemon (`herdr-swarm a2a serve`)

One daemon per machine, a herdr-core terminal: `herdr-swarm a2a start`
runs `hc run --bg --json --keep --no-notify --outlive-parent --name a2a
--label herdr.swarm=a2a -- herdr-swarm a2a serve <flags>` and refuses to
start a second one (`hc ls --label herdr.swarm=a2a`). `stop` is
`hc kill`; `status` prints the URL, the token path and the open tasks.
`serve` sets `herdr.a2a.port`, reports OSC 7501 (`state=idle|working`,
`app=a2a`, `msg=<n> tasks`) and discards its PTY input (children may
`hc send` it).

Flags: `--host` (default `127.0.0.1`; `0.0.0.0` opts in to the network),
`--port` (default `7510`), `--public-url` (the URL written into the cards
when a proxy sits in front), `--name` (card name, default
`<hostname> swarm`), `--agent` (what the swarm card spawns, default the
registry default), `--idle-timeout` (default 30 min), `--task-timeout`
(default 60 min), `--legacy` (also serve A2A 0.3).

Auth: a bearer token in `~/.herdr/swarm/a2a.token` (created on first
`serve`, mode 0600; `--token-file` overrides). Every request except the
cards must carry `Authorization: Bearer <token>` or `X-API-Key: <token>`
(constant-time compare); the cards declare both schemes. No TLS: put a
reverse proxy or a private network (Tailscale) in front and set
`--public-url`.

### Cards

- `GET /.well-known/agent-card.json`, JSON-RPC at `POST /`: the swarm
  card. Skills: one per installed template (id, name, description from the
  frontmatter, tag `role`) plus `agent` (the default agent). A message to
  this card spawns the default agent.
- `GET /<role>/.well-known/agent-card.json`, JSON-RPC at `POST /<role>`:
  one card per template. A message to it spawns that template.

Every card: `supportedInterfaces: [{url, protocolBinding: "JSONRPC",
protocolVersion: "1.0"}]` (plus a `"0.3"` entry with `--legacy`),
`capabilities: {streaming: true, pushNotifications: false,
extendedAgentCard: false}`, `defaultInputModes` and `defaultOutputModes`
`["text/plain"]`, `version` = the herdr-swarm version. Cards carry
`Cache-Control: max-age=300` and an `ETag`.

### Tasks

A `contextId` is a conversation and maps to one child terminal. A task is
one turn of that child.

1. `SendMessage` publishes the task (`SUBMITTED`). A new `contextId`
   spawns a child through `spawnChild` (`template` or `agent`, `task` = the
   message text, `parent` = the daemon's terminal, `permissions: bypass`,
   `name` = `<role>-<contextId prefix>`); an existing one gets `prompt`.
   State `WORKING`. A message carrying the `taskId` of a running task
   continues it: the text is prompted to the same child and the task
   completes with the last turn's text.
2. The daemon `wait`s on the child. `turn_end` publishes one text artifact
   (the agent text of the turn, from `read`; `lastChunk: true`) and
   `COMPLETED`. `error` and `exit` publish `FAILED` with the message.
   `permission` publishes `FAILED` ("child asked for a permission; A2A
   children run in bypass mode"). `timeout` keeps waiting until
   `--task-timeout`, then `FAILED`.
3. `CancelTask` calls `cancel` on the child and publishes `CANCELED`.
4. `SendStreamingMessage` sends the same events as they happen (the task,
   `WORKING`, the artifact, the terminal state). Token-level streaming of
   the agent text is not in phase 3.
5. `GetTask` and `ListTasks` read the in-memory store; tasks and context
   maps die with the daemon, and the daemon's children die with it.
6. A child with no task for `--idle-timeout` is killed; the next message in
   that `contextId` spawns a fresh child without the old history.

Text parts are joined with blank lines; `raw`, `url` and `data` parts are
rejected (`InvalidParams`) in phase 3. Only text parts come back.

### Client (`herdr-swarm a2a` and MCP tools)

Remotes live in `~/.config/herdr-swarm/remotes.json` (or
`HERDR_SWARM_REMOTES`): `{"<name>": {"url", "token"?, "tokenFile"?,
"header"?: "Authorization" | "X-API-Key"}}`; `header` defaults to
`Authorization` (Bearer). A target is a remote name or a URL (with
`--token` on the CLI).

CLI: `a2a start|stop|status|serve`, `a2a remotes`, `a2a card <target>`,
`a2a send <target> <text> [--context C] [--task T] [--no-wait]
[--timeout S]`, `a2a task <target> <id>`, `a2a cancel <target> <id>`.

MCP tools added to `herdr-swarm mcp`:

| Tool              | Input                                                                      | Result                                                       |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `remotes`         | –                                                                          | configured remotes with their card name, description, skills |
| `delegate`        | `remote` (name or URL), `text`, `contextId?`, `taskId?`, `timeoutSeconds?` | `{remote, taskId, contextId, state, settled, reply}`         |
| `delegate_wait`   | `remote`, `taskId`, `timeoutSeconds?`                                      | same as `delegate`                                           |
| `delegate_cancel` | `remote`, `taskId`                                                         | `{state}`                                                    |

`delegate` streams the task (`SendStreamingMessage`) and returns when the
task reaches a terminal state or at the timeout (`settled: false`, the
ids stay valid; the remote task keeps running). The wait cap of the host
(`HERDR_SWARM_TOOL_TIMEOUT`) applies as it does to `wait`.
`delegate_wait` resumes with `SubscribeToTask`, falling back to
`GetTask` polling. `reply` is the text of the task's artifacts, capped
like `wait`'s reply.

The server's `instructions` list the configured remotes next to the
templates.

### Remote machines

Facts (hc 0.1.18, from `--help` and the OpenRPC schema; no machine was
configured to run against):

- A machine is an ssh peer: `hc machine add <target|--via cmd> [--install]`
  dials it and runs `hc connect` there; the JSON-RPC protocol flows over
  ssh's stdio. Auth is ssh's own. The remote needs `hc`; `--install`
  copies it.
- The remote core owns its terminals. Their address here is
  `<machine>/t7`; every terminal command (`get`, `send`, `wait`, `read`,
  `kill`, `interrupt`, `label`, `rm`), `hc ls` and `hc events` take that
  form. `hc run --on <m>` returns `<m>/t3`; `hc exec --on <m> [--json]
[--timeout <= 600] [--env K=V] -- argv` runs one program there without
  a terminal and returns its output and exit code.
- Cross-machine `parent`, notes, labels, `--no-notify`, `--outlive-parent`
  and template runs are allowed by the schema; not yet exercised.
- hc forwards no ports. A program on a machine that listens on loopback
  there is unreachable from here through hc.
- On macOS (seen live, hc 0.1.18) the core and its holder (`hc hold`)
  must run in the GUI launchd session (`launchctl managername` prints
  `Aqua`). A core started over ssh runs in `Background`, where the login
  keychain is locked and keychain logins (claude) fail. `hc server
  restart` keeps the old holder, so the check is a terminal (`hc run
  --on m -- launchctl managername`), not `hc exec`;
  `script/install-remote` runs it and warns.

Design: machines inside one swarm are hc's business; A2A is for agents
outside it. The "daemon proxies their ports" idea is dropped.

- `spawnChild({on})` runs `hc run --on <m> ... -- herdr-swarm run <agent>
...` (or a template); `herdr-swarm` must be installed there, on the
  login PATH. The child is `<m>/tX`. The MCP `spawn` tool gains `on?`;
  `list` shows the machine as the address prefix; the instructions list
  `hc machine ls` names.
- A bridge on another machine is controlled where its socket is: the
  library runs `hc exec --on <m> --json --timeout <s> -- herdr-swarm
<op> <tX> --json` with `op` one of the CLI commands `prompt`, `wait`,
  `read` (`--agent` for the last turn's agent text), `cancel`, `kill`,
  `answer` (the swarm library printed as JSON; these also work locally).
  `wait` runs in slices under hc's 600-s exec cap (590 s each;
  `HERDR_SWARM_WAIT_CHUNK_SECONDS` shortens them for tests) until the
  caller's timeout or signal. Readiness after spawn is read from `hc get
<m>/tX`, polled: the port label, then the first status report (`hc
  wait` would sit out a first turn already running). A template spawn
  checks the template on that machine (`hc exec --on m -- hc templates
--json`).
- When the exec finds no `herdr-swarm` there (hc's `spawn_failed`, or
  exit 127), the machine is remembered for the process and the target is
  hc-driven (`hc send`, `hc wait`, `hc read`, `hc interrupt`, `hc kill`
  with the full address), as any non-bridge terminal is; a held
  permission cannot be answered that way. `ls` shows `machine` and
  `driver` (`socket`, `exec`, `hc`). A prefixed address never dials a
  local socket.
- `script/install-remote <m>` puts herdr-swarm there: node found through
  a login shell (`hc exec --on m -- sh -lc`), the bundle, a wrapper
  pinning that node and the missing templates written with `hc file
  write --on`. The registry looks for a bare command off PATH in
  `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and node's own
  directory, here and in the bridge there.
- Verification: the fake hc simulates one machine (`--on`, prefixed
  addresses, `exec --on`); a real check uses a loopback machine
  (`hc machine add --name loop --via "sh -c" --session swarmtest --temp`,
  a second core on the same host) before any ssh host.

### Not in phase 3

REST and gRPC bindings; push notifications; the extended card; file and
data parts; A2A children in `parent` permission mode; token-level
streaming of agent text.

## Decisions

- TypeScript, Node >= 22, pnpm, ESM, one bundled `dist/herdr-swarm.js`.
- Repo `shakefu/herdr-swarm`; binary installed to `~/.local/bin`; the mod
  installed to `~/.config/herdr-app/mods/acp`.
- MIT license.
- Agent registry: built-in table plus `~/.config/herdr-swarm/agents.json`.
- Phase 2 MCP server: `@modelcontextprotocol/server` 2.x (the stable v2
  line; v1 `@modelcontextprotocol/sdk` is maintenance only), zod 4.
- `spawn` names children by hc `--name` when given; the registry name or
  template name is the `app`.
- Phase 3 A2A: `@a2a-js/sdk` 1.3 core over `node:http` (no Express);
  JSON-RPC binding only; bearer or `X-API-Key` token auth, loopback by
  default, no TLS of its own; one daemon per machine as an hc terminal.
