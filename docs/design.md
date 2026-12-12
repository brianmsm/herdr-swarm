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
  mods: acp (agent pane) · swarm board · spawn dialog · shepherd console
        │ TCP 127.0.0.1, newline JSON-RPC (docs/bridge-protocol.md)
herdr-swarm (one binary)
  run <agent>   one ACP client per agent, started with `hc run`
                spawns the agent over stdio; serves the bridge protocol on a
                local port; reports OSC 7501; reads prompts from its PTY
  mcp           stdio MCP server injected into every session (phase 2)
                tools: spawn, prompt, wait, read, cancel, kill, list,
                answer_permission, set_config, remotes, delegate* (A2A);
                adopt, release for a shepherd (phase 4)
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

Claude Code holds a `SendMessage` from another of the user's sessions
until someone approves it when the two sessions' permission modes differ
(prompting against bypassing) and `crossSessionInbound` is unset. A
claude-acp agent in `bypass` runs in `bypassPermissions` and loads the
user's settings, so `script/install` sets `crossSessionInbound` to
`"accept"` in `~/.claude/settings.json` while it is unset. A value the
user chose stays.

## Phases

1. **ACP in Herdr**: `herdr-swarm run`, `agents`, `ctl`, `spawn`; the
   `acp` mod pane and spawn dialog. Targets: Claude Code
   (`claude-agent-acp`), Codex (`codex-acp`), Antigravity CLI (`agy`),
   OpenCode (`opencode acp`), MiMo Code (`mimo acp`), OpenClaw
   (`openclaw acp`), Hermes Agent (`hermes acp`), Kimi Code CLI (`kimi acp`).
2. **Interlink**: `herdr-swarm mcp`; swarm board mod; roles as hc
   templates in `~/.config/herdr-core/templates`.
3. **Bridge out**: `herdr-swarm a2a` server and client; remote machines
   (bridges run there under `hc run --on`; controlled through `hc exec`).
4. **Shepherd**: `herdr-swarm run --shepherd`, an orchestrator agent woken
   by its members' events; `stop`, `adopt`, `release`; the `shepherd` mod.

## Phase 2: interlink

### Swarm tools (`herdr-swarm mcp`)

A stdio MCP server, started by the agent itself. The bridge injects it into
every session through `session/new.mcpServers` as
`{name: "herdr-swarm", command: <node>, args: [<bundle>, "mcp"], env}`.
Both adapters pass stdio servers through; Codex gives the child only an
allow-list of variables, so `env` carries everything the server needs:
`HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `PATH` (with node's
directory), `HOME`, `HERDR_SWARM_CONFIG`, `HERDR_SWARM_REMOTES`,
`HERDR_SWARM_ORIGIN` and `XDG_CONFIG_HOME` when set.
The server identifies its own terminal from `HC_TERMINAL_ID`; children it
starts with `hc run` get that terminal as `parent` automatically. Tools
appear to Claude, Codex and Kimi Code as `mcp__herdr-swarm__<tool>`, to
OpenCode and MiMo Code as `herdr-swarm_<tool>`, to Hermes Agent as
`mcp__herdr_swarm__<tool>`. OpenClaw gets none (below).

OpenCode 1.17.13, checked on 2026-11-13 over ACP with the server injected
as above: it starts the server as its own child at `session/new`, switches
model through its `model` config option (it has no effort option), and on
`zai-coding-plan/glm-5.3-flash` called `herdr-swarm_guide` and ended the
turn. It asked no permission for the tool. Its `mode` option lists its
agents (`build`, `plan`, the user's own), none of them a bypass, so the
registry entry has no `bypassMode`. It calls a tool with the MCP SDK's
60 s timeout, reset only by progress notifications, which this server
does not send; the entry's `mcpToolTimeout` is 60, as Codex's is.
`cursor-agent acp` is not an entry: it refuses `session/new` until the
client calls `authenticate`, which the bridge does not.

OpenCode 1.19.5, checked on 2026-11-16 the same way, logged in to the
Z.AI Coding Plan and the Xiaomi Token Plan (Singapore), one
`Reply with OK only.` turn each: `--model zai-coding-plan/glm-5.3-flash`
and `--model xiaomi-token-plan-sgp/mimo-v2.6-flash` each left the
`model` option's `current` on that id at session start and the turn
ended with `OK`, no permission asked. Its `model` option lists every
provider it has credentials for, plus its own `opencode/*` free models,
as `provider/model` values named `<provider name>/<model name>`
(`Z.AI Coding Plan/GLM-5.3-Flash`), in no groups; the pay-as-you-go
providers (`zai`, `xiaomi`) and the other Token Plan regions are absent
until logged in to, and so is anything `opencode models <provider>`
does not list. That is why the plan a session bills needs no code: the
chip's label starts with the provider's name and its tooltip holds the
whole name, and every id the bridge prints or records carries the
provider; no built-in agent groups its models or repeats a name, so a
group-aware chip would serve nothing that exists. What moved since
1.17.13: an `effort` option (`thought_level`) appears while the current
model has reasoning variants (GLM-5.3: `low`, `high`, `max`, `default`;
none on `mimo-v2.6-flash` or on its default `opencode/big-pickle`, so
the record written at `session/new` has no effort), and `session/new`
reports no modes: its agents are the `mode` config option (`build`,
`plan`), reachable through `config`, not through the pane's mode picker.
The endpoints behind the plan providers, from `opencode models
--verbose` and models.dev: `https://api.z.ai/api/coding/paas/v4`
(pay-as-you-go `/api/paas/v4`) and
`https://token-plan-<sgp|ams|cn>.xiaomimimo.com/v1` (pay-as-you-go
`https://api.xiaomimimo.com/v1`).

MiMo Code 0.1.17 (`mimo acp`, Xiaomi's OpenCode fork), checked on
2026-11-16 the same way: `initialize` answers as `OpenCode` with mimo's
own version and `loadSession`, `fork`, `list` and `resume` capabilities
(no `close`); it advertises an `authMethods` entry but `session/new`
needs no `authenticate` once `mimo auth login` has run. It starts the
server as its own child at `session/new`, switches model through its
`model` option (values `<provider>/<model>`; no effort option), and on
`xiaomi-token-plan-sgp/mimo-v2.6-flash` called `mcp_tool_search`
(`herdr-swarm guide`), then `mcp_tool_use` with `herdr-swarm_guide`, and
ended the turn; it asked no permission. Its MCP tools are deferred behind
those two meta tools unless a server lists them in `alwaysDirectTools`,
which the bridge does not set. Its `mode` option holds `build` and
`plan`, neither a bypass, so the entry has no `bypassMode`; a tool call
gets the MCP SDK's 60 s (its per-server `timeout` and
`experimental.mcp_timeout` are unset by default), so `mcpToolTimeout` is
60. After each completed tool call it re-sends the call's `tool_call`
and completed update; the bridge takes a `tool_call` for an id it knows
as that same call, with no second transcript entry or PTY line.

Hermes Agent 0.19.0 (`hermes acp`), checked on 2026-11-22 the same way,
with a custom OpenAI-compatible provider: `initialize` answers as
`hermes-agent` with `loadSession`, `fork`, `list` and `resume` (no
`close`). `session/new` fails until a provider is configured ("No LLM
provider configured"). With one, it connects the server at `session/new`
and lists its tools as `mcp__herdr_swarm__<tool>` (the server name's `-`
becomes `_`); a turn called `mcp__herdr_swarm__guide` and got its result.
Installed from PyPI without the `mcp` extra, it skips the server with only
a debug log, so the agent has no swarm tools. It reports no
`configOptions`, only ACP's unstable `models` field (`provider:model` ids;
a new session starts on the model in Hermes's own config), so there is no
effort option. The bridge turns `models` into a `model` option and sets
it with `session/set_model` (2026-11-23): `--model zai:glm-5.4` moves a
session off the configured default. Hermes's `set_session_model` takes an
id its list leaves out (its catalogue lagged GLM-5.4), so the bridge asks
for an unlisted id too, with a note, instead of refusing it. Its modes `default`, `accept_edits` and
`dont_ask` map to edit-approval policies only (`acp_adapter/server.py`),
so the entry has no `bypassMode`. A session's server gets Hermes's
default tool timeout, 300 s (`tools/mcp_tool.py`), hence
`mcpToolTimeout: 300`. A permission request it sends is denied after 60 s
without an answer (`acp_adapter/permissions.py`).

OpenClaw 2026.11.6 (`openclaw acp`), checked on 2026-11-22 against a
Gateway in a scratch home with a custom OpenAI-compatible provider:
`initialize` answers as `openclaw-acp` with `loadSession`, `list`,
`resume` and `close`, and `mcpCapabilities` with `http` and `sse` false.
`session/new` with the swarm server fails: "ACP bridge mode does not
support per-session MCP servers. Configure MCP on the OpenClaw gateway or
agent instead." The Gateway's own MCP config can't stand in, since the
server needs each bridge's `HC_TERMINAL_ID` and token, so the entry has
`mcp: false` and an OpenClaw member has no swarm tools. Without the
server, `session/new` returns modes `off`, `minimal`, `low`, `medium`,
`high` and `adaptive` (thought levels), and `configOptions` with
`thought_level` (category `thought_level`, so `--effort` sets it),
`fast_mode`, `verbose_level`, `trace_level`, `reasoning_level`,
`response_usage` and `elevated_level` (`off`, `on`, `ask`, `full`); there
is no model option. A prompt reaches the Gateway's agent prefixed with
`[Working directory: <cwd>]` (`--no-prefix-cwd` drops it). The package
requires Node `>=24.16.0 <25 || >=26.1.0`.

Kimi Code CLI 2.8.0 (`kimi acp`, Moonshot AI), checked on 2026-11-29 over
ACP with the server injected as above: `initialize` answers as `Kimi Code
CLI` with `loadSession`, `list`, `resume`, `close`, `delete` and `fork`, and
`mcpCapabilities` with `http` and `sse` true; it advertises a terminal
`authMethods` entry (`kimi login` / `kimi acp --login`), and `session/new`
needs no `authenticate` once logged in. `session/new` returns `configOptions`
with `model` (category `model`, e.g. `kimi-code/k3.1-pro`,
`kimi-code/k3.1-pro-highspeed`, `kimi-code/k3`), `thinking` (category
`thought_level`: `low`, `high`, `max`) and `mode` (`default`, `plan`,
`auto`, `yolo`), plus `modes` with the same four entries. `yolo`
auto-approves tool calls, so the registry entry sets `bypassMode: "yolo"`;
`session/set_mode`, `session/set_config_option` (`model` and `thinking`) and
`session/close` all succeed. It connects the swarm server at `session/new`
and lists its tools as `mcp__herdr-swarm__<tool>`; in `yolo` mode
(`--permissions bypass`), a turn on `kimi-code/k3.1-pro` with `--effort low`
called `mcp__herdr-swarm__guide` and shell commands (including `rm -rf`)
without asking permission, whereas in `default` mode (`--permissions parent`)
`rm -rf` sends `session/request_permission`. Single MCP tool calls time out
after 60 s by default (`tool_timeout_ms` / `KIMI_MCP_TOOL_TIMEOUT_MS`), so
`mcpToolTimeout` is 60.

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
| `keys` (phase 4)    | `terminal`, `keys[]`                                                                            | `{terminal, keys, status, turn, screen}`; see "The `keys` tool"                            |
| `set_config`        | `terminal`, `option?`, `value?`                                                                 | `{terminal, config}`; see "Model and effort"                                               |
| `answer_menu`       | `terminal`, `dryRun?`                                                                           | `{terminal, answered, picks, stopped?, reason?, trace, screen}`; see "The menu answerer"   |
| `command`           | `terminal`, `command`                                                                           | `{terminal, command, sent, started, suggestion?, status, turn}`; see "Slash commands"      |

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

The server's `instructions` are short (under 1,800 characters, which a
test holds them to): the agent's own terminal, the workflow in one line,
the scope of the tools, and a pointer to the `guide` tool. `guide`
returns the whole text: the rules for the tools, the installed agents
with their models and efforts, the templates, the machines and the
remotes, built at each call.

The split is there because `instructions` do not reach every agent.
Asked on 2026-11-12 what they could see of a 5,400 character text:
`claude-agent-acp` 0.101.0 saw it cut at about 2 KB with a `[truncated]`
mark, in the middle of the shepherd's rules and before the list of
agents; `codex-acp` 2.5.0 saw none of it; `agy` 1.5.6 was told the text
is in a file on disk, to read on demand. A tool and its description
reach all three. Where this document says "the instructions say", the
text is in `guide`, and for a shepherd in its first prompt (see "The
shepherd").

### Roles as hc templates

A role is a herdr-core template, `~/.config/herdr-core/templates/<name>.md`:
frontmatter `name`, `description`, `command`; the body is the role prompt.
`hc run <name> "<task>"` starts the command and types the body plus the
task as the first message. The repo ships examples in `templates/` with
`command: herdr-swarm run claude-acp`; `script/install` copies the ones
that are not yet present and replaces one that is still an earlier
shipped version (identical to a committed version of the file, so never
edited); a template that differs from every shipped version is the
user's own and stays. Because hc pastes the first message as one
block, the bridge enables bracketed paste and treats a paste as one
prompt.

A template's `command` names one agent. `herdr-swarm spawn <agent>
--template <name>` runs its role on another (`src/template.ts`). hc
exposes no body (`hc templates` lists name, description and command), so
the swarm checks that hc lists the template without an error, then reads
the file itself. Only a bridge template (`herdr-swarm run <agent> ...`)
qualifies. Its bridge flags merge under `spawn`'s:
- A value flag given to `spawn` wins: `--permissions`, `--model`,
  `--effort`, `--triage`.
- The template's `--shepherd`, `--gsd` and `--golden` stay on. `spawn` can
  add them but not remove them, and the chain (`--gsd` needs `--shepherd`)
  is checked after the merge.
- `--mode`, `--name` and `--no-swarm-tools` come from the template only.
- The template's `--model`, `--effort` and `--mode` are values of its own
  agent, so they are dropped when `spawn` names another one.
- A `--cwd` or `--task` in the template is refused, because `spawn` sets
  both.

The first prompt is framed as hc frames a template's:
`<hc from="t3 lead" reach="hc send t3 when done or stuck">` around the
body, a blank line and the task. Without a calling terminal there is
nobody to reach, so it is unwrapped. It goes to the bridge as `--task`,
so the terminal is a plain bridge, and hc records no `template` on it.
With `--on` the template would be another machine's file, so that
combination is refused.

### Swarm board (`mods/swarm`)

A sidebar mod built on Herdr's live `terminals()`: the swarm as rows,
indented by `parent`, with status, agent, name and the last status
message. Row actions: open (an `acp` tab attached to the terminal),
prompt, cancel, kill. The header opens the spawn dialog. Phase 4 adds
the shepherd's mark and its adopted members (see "The other mods").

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
   `--task-timeout`, then cancels the child's turn and publishes `FAILED`.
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
  `read` (`--agent` for the last ended turn's agent text), `cancel`, `kill`,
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
  pinning that node and the templates (missing ones, and ones that are
  still an earlier shipped version) written with `hc file write --on`. The registry looks for a bare command off PATH in
  `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and node's own
  directory, here and in the bridge there. A bridge (`run`) also puts
  node's own directory in front of `PATH` when the `node` found earlier
  on it fails `node --version` in the agent's folder (5 seconds to answer): the adapters are `#!/usr/bin/env node`
  scripts, and a node that cannot start would abort each of them.
- A client that must stream (the `acp` pane: a transcript as it is
  written, permission cards) cannot work through one exec per call. It
  reaches a remote bridge through `herdr-swarm tunnel <m>/<tX>`, which
  runs here: it takes the machine's ssh destination from `hc machine ls`
  (`target`), waits for the bridge's `herdr.swarm.port` label (`hc get`,
  60 s), reads the bridge's token there (`hc file read --on <m>
.herdr/swarm/<tX>.token`; hc starts a relative path at that machine's
  home) and listens on a loopback port. Each connection is one `ssh -o
BatchMode=yes -o ConnectTimeout=10 -W 127.0.0.1:<port> -- <target>`
  piped both ways (hc's
  `host:2222` target becomes `-p 2222`; `HERDR_SWARM_SSH` names another
  ssh program, for tests), at most 8 at a time: one more is closed at
  once, since each is a process. Auth is ssh's own and then the bridge's:
  the token is checked by the bridge as for a local client. The tunnel
  labels its own terminal `herdr.swarm.tunnel=<m>/<tX>` and
  `herdr.swarm.tunnel.port=<port>`, not `herdr.swarm.port`, so nothing
  takes it for a bridge, and writes the token as its own terminal's
  token file (mode 0600, removed on every exit). It polls `hc get` every
  2 s and exits 0 when the bridge's terminal is no longer live, 1 after
  a minute in which hc could not say; SIGTERM, SIGINT and SIGHUP end it
  the same way. A connection whose ssh exits non-zero before a byte came
  from the bridge is a failed one (no login, the machine away after
  `ConnectTimeout`, forwarding refused); a connection that passed data
  resets the count, and one the client left first is not counted. Three
  in a row end the tunnel with exit 1, ssh's last stderr line being the
  last line it prints, which is the line the pane shows. Every exit also
  takes both labels off the terminal (`hc label key=`, 3 s at most): a
  shell that ran the tunnel outlives it and must not be adopted as one.
  Outside an hc terminal it sets no label and names its
  token file by its pid; in both cases it prints one JSON line
  (`tunnel`, `port`, `tokenFile`, `terminal`). ssh machines only: a
  machine added with `--via` is reached through a command hc runs, which
  ssh cannot forward a port through, and is refused ("machine X is
  reached through a command, not ssh: no tunnel").
- The mods in a space on another machine (`SpaceInfo.machine`): the
  spawn dialog asks that machine for its agents (`herdr-swarm agents
--json` with `exec {on}`, then the wrapper `~/.local/bin/herdr-swarm`
  when the core's PATH has no such name), reads the agents' records
  under that machine's home, names the machine beside the folder and
  leaves the mock out. The pane starts the bridge with `hc run --on <m>`
  and the space and tab labels without their `<m>/` prefix, makes a
  typed folder with `mkdir -p` there, and expands `~` to that machine's
  home. Before `hc run --on` it reads `hc machine ls --json` and applies
  the tunnel's own checks (`noTunnel` in `mods/acp/bridge.js`, copied in
  the dialog): on a machine with no tunnel it stops with the tunnel's
  sentence and starts nothing, since an agent started with a task and no
  pane would work unattended. The dialog shows the same sentence and
  turns Spawn off. It then starts the tunnel as a terminal here (`hc run --bg --
herdr-swarm tunnel <m>/tX`, with no space or tab label, so it has no
  pane) and connects to that terminal's `herdr.swarm.tunnel.port` with
  the token from that terminal's token file. Props `{ terminal:
"<m>/tX" }` take the same path. The pane keeps the bridge's address
  for what it shows and for Restart, and remembers the tunnel's beside
  it with whether it started that tunnel (`tunnel`, `tunnelOwn` in its
  localStorage record); after a reload it uses the remembered tunnel, or
  any live terminal labelled `herdr.swarm.tunnel=<m>/tX` with a port
  label, and starts a new one when the
  bridge is live and none is. A tunnel it found whose token file is gone
  or whose port refuses is passed over from then on (a killed tunnel in
  a shell that kept its labels). Three tunnels in a row that end under a
  live bridge stop it, with the tunnel's last line as the error: an ssh
  that cannot log in is shown after three tunnels of three connections
  each. Close
  ends the tunnel after the bridge answered `close` (the tunnel carries
  it), and only a tunnel the pane started: one it found may be a
  person's shell, which `hc kill` would end. The bridge's exit ends
  every tunnel anyway. The swarm board and the
  shepherd console still dial local ports only.
- Verification: the fake hc simulates one machine (`--on`, prefixed
  addresses, `exec --on`); a real check uses a loopback machine
  (`hc machine add --name loop --via "sh -c" --session swarmtest --temp`,
  a second core on the same host) before any ssh host.

### Not in phase 3

REST and gRPC bindings; push notifications; the extended card; file and
data parts; A2A children in `parent` permission mode; token-level
streaming of agent text.

## Phase 4: shepherd

A shepherd is an agent that runs a group of other agents towards a goal a
person gave it. It is an ordinary bridge started with `--shepherd`:
`herdr-swarm run <agent> --shepherd` (`herdr-swarm spawn` passes the flag
through). The bridge watches the shepherd's members through herdr-core's
event stream and turns their news into prompts on its own turn queue. The
agent acts with the swarm tools it already has. The router lives in the
bridge, not in a mod or a daemon, so it works with the Herdr window closed.

Without a shepherd, an orchestrating agent has to call `wait` in a loop,
which holds its turn open and hides it from the person. With one, the
agent ends its turn and the next event starts a new one.

Everything in this phase is built: the watcher
(`src/shepherd.ts`), shepherd mode in the bridge (`--shepherd`, the event
buffer and event turns, `State.shepherd`, the status rule), and the
controls: pause and resume, Stop, the cleanup on Kill, adopt and release,
over the socket and as the commands `stop`, `adopt` and `release`, and the
agent's side: the shepherd mode of the MCP server and the two templates,
the console (`mods/shepherd`), and what the `acp` pane, the spawn dialog
and the swarm board show of a shepherd.

### Facts this phase rests on

Seen live on 2026-11-09 with hc 0.1.19 and herdr-app 0.1.14.

- `hc events --json [--children-of <t>] [--label k=v]...` prints one JSON
  object per line and stays open. The first line is a snapshot
  `{"channel": null, "seq": 204, "terminals": [...]}` of the matching
  terminals. Every later line is
  `{"jsonrpc": "2.0", "method": "event", "params": {type, terminal, seq,
data}}`.
- Event types and their `data`: `created` (the full terminal record),
  `status` (`{status: {app, state, kind?, msg?} | null, reported,
records}`; a status cleared at exit arrives as `status: null`), `turn`
  (`{state, turn}`), `labels` (`{labels}`), `finished` (`{exit_code,
finished_ms, reason, signal}`), `removed`. The underlying
  `events.subscribe` also sends `heartbeat` every 15 s, and `missed` plus
  a fresh snapshot to a subscriber that fell behind.
- `--children-of <t>` matches direct children only: a grandchild produced
  no events. For a terminal that does not exist, `hc events` prints a
  `not_found` error and exits 1. Whether `--children-of` and `--label`
  together mean both or either was not checked; the help text reads as
  both.
- `hc kill` of a parent finishes its children and their children too
  (reason `killed`), unless they were started with `--outlive-parent`.
  A finished terminal's record has `status: null` and a `reason` of
  `exited` or `killed`.
- `hc label <t> key=` removes a label.
- A template launch (`hc run <template> "<task>"`) types its first message
  once the program reports a status, and waits up to 60 s for that. A
  Claude Code TUI that starts behind its "trust this folder" dialog
  reports none: `hc run` returns `first_message: {sent: false, reason}`,
  `hc get` keeps it, `status` stays absent, and hc never sends the message
  later. Once a person clears the dialog the program reports `idle`, at
  an empty prompt. Whether hc emits an event when it records
  `first_message` was not checked; the watcher reads it with `hc get`.
- hc sets `parent` once, at start. A running terminal cannot be given a
  new parent.
- Members on another machine: run live on 2026-11-11 against a second
  Mac. A child started there joins, reports `done` with its reply, is
  interrupted by Stop and ends with the shepherd on Kill. hc's label
  events and `hc ls --label` cover that machine's terminals too, which is
  what adoption across machines stands on (below).

### Membership

A shepherd's members are:

- its direct children: terminals whose hc `parent` is the shepherd's
  terminal (`via: "child"`);
- adopted terminals: those carrying the label `herdr.swarm.shepherd`
  with a value that names the shepherd (`via: "adopted"`). Since `parent`
  cannot change, adoption can only be a label. The value
  (`src/membership.ts`) is the shepherd's address, `t5`, on a terminal of
  the shepherd's own machine. On a terminal of another machine `t5` would
  name a terminal of that machine, which could be a shepherd itself, so
  there the value is `t5@<origin>`: the address and the host name of the
  machine the shepherd runs on (lower case, without `.local`;
  `HERDR_SWARM_ORIGIN` overrides it). Read from any machine, a bare
  address is a terminal of the labelled terminal's own machine, and
  `address@origin` is reachable only from the machine `origin`.

A terminal that is both counts once, as a child. Grandchildren are not
members: a child that is itself a shepherd handles its own subtree. The
shepherd's own terminal is never a member.

A member is a bridge (`kind: "bridge"`, its terminal carries
`herdr.swarm=acp`) or any other terminal (`kind: "tui"`). Its `agent` is
the label `herdr.swarm.agent`, else the status `app`, else the template,
else the program name, else `unknown`.

A shepherd bridge sets `herdr.swarm.role=shepherd` on its own terminal,
and `herdr.swarm.origin=<origin>`, which a mod (it has no host name)
compares with the origin in a `t5@<origin>` label.
A `herdr.swarm.shepherd` label is stale when the terminal it names is not
live or does not carry `herdr.swarm.role=shepherd`; every reader (adopt,
the mods) treats a stale label as no shepherd.

Shepherd mode needs an hc terminal: without `HC_TERMINAL_ID` the bridge
fails at start with a message.

### Event source

The watcher (`src/shepherd.ts`) starts once the session accepts prompts
and runs three long-lived processes:

```
hc events --json --children-of <me>
hc events --json --label herdr.swarm.shepherd=<me>
hc events --json --label herdr.swarm.shepherd=<me>@<origin>
```

The third follows the members it adopted on other machines. A terminal
of another machine that carries the bare `<me>` belongs to a shepherd of
that machine and is passed over.

Two, because one process with both filters would most likely match only
terminals that satisfy both. It keeps one member map keyed by address,
fed by both streams. It opens no sockets to members: an event says that
something happened, and the details are fetched on demand with the swarm
library (`src/swarm.ts`), which already handles bridges, TUI agents and
remote machines.

A member that both streams carry (a child that also has the label) gets
every event twice; hc numbers its events, and the watcher applies each
number once per terminal. The processes are read independently, so a
snapshot of one can be older than an event the other already delivered;
such a snapshot does not undo the event. Only a stream whose own numbers
go backwards means that the core counts from the start again.

`close` ends both processes. An exit that never gets there (an uncaught
error) ends them too, from the process's `exit` event. After SIGKILL the
bridge can do nothing about them; whether they then end with the terminal
was not checked.

When an `hc events` process exits (a core restart or update) the watcher
restarts it after 1 s, then 2 s, 5 s and then every 10 s, and reconciles
from the new snapshot: a member that vanished produces `exit` (or `left`,
when `hc get` shows it live without the label), a new one `joined`, and a
status that changed while disconnected produces its event once. The first
snapshot is handled the same way, so a terminal that is already a member
when the watcher starts produces `joined`; the status it has then is not
an event.

### Events

The watcher turns hc events into seven kinds. `working` and `idle` are
tracked on the member and produce nothing, except for the one `idle`
that is `ready`.

| Event     | When                                              | Carries                                                   |
| --------- | ------------------------------------------------- | --------------------------------------------------------- |
| `joined`  | a child is created, or a terminal gains the label | the member; `task: "not sent"` and hc's reason, see below |
| `left`    | an adopted member loses the label                 | the member                                                |
| `ready`   | a member whose task was not sent reports `idle`   | `task: "not sent"`                                        |
| `done`    | a member's status becomes `done`                  | status msg, turn, the reply                               |
| `blocked` | a member's status becomes `blocked`               | kind, status msg, a bridge's pending permission requests  |
| `error`   | a member's status becomes `error`                 | status msg                                                |
| `exit`    | a member's terminal finishes or is removed        | reason, exit code                                         |

A created child's `joined` waits for its first status report, at most
1 s, and goes out before any other event about it: a bridge started from
a template labels itself only once it runs, and the event should name
its agent and kind. hc repeats status reports; `done` is an event only
when the status becomes `done`, `blocked` and `error` when the status or
its message changes. An `exit` whose terminal was removed without a
`finished` event has the reason `removed`.

A template child that reports no status may be behind a dialog, and hc
then gives up on its first message (see the facts above). hc says so only
on the terminal's record, up to 60 s after the start, so the `joined` of
a template member without a status waits longer: after the settle time
the watcher reads `hc get` every 3 s until `first_message` is there, the
member reports a status, or the terminal is 70 s old. When hc could not send,
`joined` carries `task: "not sent"` and hc's reason. hc words the
reason on the terminal's own machine (`hc read t7`); for a member on
another machine the watcher writes the full address in (`home/t7`). The shepherd's own
`spawn` call returns at about the same time, since it waits for `hc run`,
so the wait delays no turn. A watcher that finds such a member in a
snapshot reads the same from the record.

`idle` is otherwise silent, which left such a member stranded: the person
clears the dialog, the member reports `idle` at an empty prompt, and
nothing woke the shepherd. So the first status of a member whose task was
not sent, when it is `idle`, is the `ready` event, once. The watcher
looks the record up at that moment too, in case hc gave up after the last
look. A member that is first seen `idle` with no turn behind it and a
first message hc gave up on (adopted after its dialog was cleared, or
found by a watcher that started late) gets `joined` and `ready` together,
since no later `idle` would report it. A first status of `working` or `done` means the task arrived (a
person typed it, or an agent sent it), and nothing is added. The
shepherd's instructions say what to do: name the terminal to the user at
`joined`, and at `ready` send the task again with `prompt`, with the
instructions the member needs, because the template's body was not
delivered either.

Details are fetched before the event is handed on, one event at a time,
so events keep their order:

- `done`: the reply is the agent text of the member's last turn for a
  bridge, and the tail of the screen (`hc read`) for a TUI member, capped
  at its last 4000 characters. `read` gives the agent more.
- `blocked` with kind `permission` on a bridge: its pending permission
  requests (request id, title, options), so the agent can call
  `answer_permission` straight from the event.
- A fetch that fails, or takes longer than 15 s, does not drop the event:
  it goes out with the status message and the failure in `enrichError`.

A bridge with queued prompts reports `done` only when its queue empties,
so a member that runs a burst of turns produces one `done`.

Children are spawned with `--no-notify`, so hc's own exit notes do not
arrive; these events replace them. A child may still report with
`hc send`, which hc types into the shepherd's PTY as `<hc from="t7
name">text</hc>` and the bridge runs as a prompt, so the same result can
reach the agent twice. The shepherd's instructions say so.

### Batching

The bridge runs every queued prompt as its own turn, so events get their
own buffer instead of the turn queue. The buffer is flushed when all of
these hold: no turn is running, the turn queue is empty, delivery is not
paused, and the buffer is not empty. A flush takes every buffered event
and runs them as one turn with source `event`. Five children finishing
while the shepherd is mid-turn cost one turn, not five.

Prompts from a person or a task always run before a flush: an event turn
starts only once the queue is empty.

The prompt text of an event turn is a `<swarm-events>` block with one
`<event>` element per event; `docs/bridge-protocol.md` defines it
exactly. The shepherd's instructions tell the agent that these are
reports from its members, not instructions from the user.

Every event batch is a turn in the shepherd's one ACP session. How the
adapters handle a context that fills over a long run was not checked.

### Status rule

A plain bridge reports `done` whenever a turn ends with nothing queued. A
shepherd doing that would alert the person after every event turn, and a
parent waiting on a nested shepherd would see it finish many times. So:

- When a shepherd's turn ends with nothing queued, it reports `working`
  with the message `waiting on N agents` (`waiting on 1 agent`) while any
  member's status is `working` or events are buffered. N is the number of
  working members.
- A failed turn reports `error` at once when events are waiting to be
  delivered; the event turn that follows reports `working` again.
- It reports `done` (or `error`, when the last turn failed) only when the
  subtree is quiet: no member working, nothing buffered, and no event on
  its way (the watcher is fetching its details, or holding back a new
  child's `joined`).
- When the last working member goes quiet and leaves no event to deliver,
  the shepherd moves from that waiting `working` to `done` without a
  turn.

The waiting report is made at a turn's end only. A member that starts
working while the shepherd reports `done` does not move it back to
`working`; the next turn's end sees it.

`wait` on a shepherd follows from this: it knows a shepherd by
`State.shepherd` and does not take a `turn.end` as the end while the
status is `working`, so it settles only when the shepherd's subtree is
quiet. A bridge that is not a shepherd behaves as before.

### Human channels

- The goal is the spawn task (`--task`, or the first prompt).
- Steering is a prompt to the shepherd's bridge: the `acp` pane, the
  shepherd mod's prompt box, `herdr-swarm prompt`, or the PTY. It runs
  before any buffered events.
- Standing instructions are the shepherd role template.
- Pause holds event delivery; events keep buffering. Resume delivers them
  as one turn.
- Stop and Kill, below.

### Stop and Kill

Stop is the soft killswitch (`shepherd.stop`, `herdr-swarm stop
<shepherd>`, the mod's Stop button). In this order: pause delivery, cancel
the shepherd's running turn and drop its queued turns, clear the event
buffer, interrupt every member (a bridge's turn is cancelled, a TUI member
gets `hc interrupt`; failures are collected, not thrown), report `idle`
with the message `stopped`. Every terminal stays alive. Resume restarts
delivery; a prompt to the shepherd still runs while it is stopped. A
bridge member's interrupt is its `cancel`, which drops that member's
queued prompts as well.

The cleared events stay in `State.shepherd.events`, marked `dropped`. A
member that was interrupted reports again (a cancelled bridge turn ends
`done`), and that is a new event: it is held, since Stop paused delivery,
and resume delivers it. The `stopped` report is made once, when the
cancelled turn has ended and the members have been interrupted (stops
that overlap make one report, the last of them); a prompt that started a
turn in the meantime takes its place. Because delivery stays paused, a
prompt that runs after Stop ends with `waiting on N agents` while such
events are held, and `wait` on the shepherd settles only after a resume.

Kill is the hard killswitch: end the shepherd (`kill`, `close`,
`hc kill`). hc's die-with-parent cascade ends the children and their
descendants. Adopted members are not children, so the cascade does not
reach them: on every exit path the bridge can run (the `kill` and `close`
requests, SIGTERM, SIGINT, SIGHUP, agent exit, protocol error, a failed
start) it interrupts them and removes their `herdr.swarm.shepherd` label,
and its own `herdr.swarm.role` (a shell that ran the bridge may live on,
and is no shepherd), within the existing close budget: the cleanup starts when the exit does, runs beside the agent's
shutdown, and the bridge waits for it no longer than the 3 s an exit may
take. SIGKILL cannot clean up; it leaves stale labels, which readers
ignore.

### Adoption and release

`adopt` puts the label on a running terminal (`shepherd.adopt`,
`herdr-swarm adopt <shepherd> <terminal>`, the MCP tool `adopt`, the mod's
Adopt button). It is refused for the shepherd itself, for a finished
terminal, for a terminal that has another live shepherd (it carries that
shepherd's label, or is its child, which needs no label), for a
terminal the GSD supervisor drives (below), and for a terminal that
carries the label of a shepherd on a machine this one cannot ask
(`t9@elsewhere`): whether that shepherd is live cannot be told from
here, so its label stands until it is released there or removed by
hand. A terminal on another machine is adopted like a local one, under
the `<me>@<origin>` value. A stale label is overwritten. Adoption
buffers a `joined` event, so the agent learns about its new member. Once
the shepherd is on its way out it adopts nothing, and an adoption that
was under way is undone.

Two members on one checkout change one working tree. `adopt` says so and
does not refuse (#41, shepherd's S3, which refused without
`--shared-checkout`): its answer carries `sharedCheckout`, the
shepherd's other members on this machine whose cwd has the same git
toplevel. A worker beside a reviewer, or beside the user's own terminal,
is a shape people want; a refusal would need an escape flag and would
also bite a shepherd that never acts on its own. The agent is told to
pass the warning on. It is worked out for every shepherd, GSD or not,
within the enrich timeout, and a failure leaves it out. Members on
other machines are not compared: a path there names another disk.

`spawn` carries no such warning: a child starts in the shepherd's folder
by default, so nearly every spawn would. The shepherd's rules say it
once instead: children share one working tree, so give writers parts
that do not overlap, or a git worktree each as `cwd`.

`release` removes the label (`shepherd.release`, `herdr-swarm release
<shepherd> <terminal>`, the MCP tool `release`, the mod's Release button)
and produces `left`. It does nothing for a child: a child leaves by
ending.

The commands reach a shepherd on another machine by running there
(`src/remote.ts`), and every shepherd is handed terminals of its own
machine only. Like every remote path of this phase, that is tested
against the fake machine and not live.

### Tools and templates

The bridge passes `HERDR_SWARM_SHEPHERD=1` to the MCP server of a
shepherd. In that mode:

- `spawn` with `agent` defaults `permissions` to the shepherd's own mode:
  `bypass` under a `bypass` shepherd, and `parent` under a shepherd in
  `parent` mode (the bridge passes `HERDR_SWARM_SUPERVISE=1`), which then
  answers its children's permission requests. An explicit value still
  wins. A template's own command sets its permissions, as before. The
  first version defaulted every shepherd's children to `parent`; a person
  who started a shepherd on Bypass then watched it answer every `grep`.
- Two more tools appear, `adopt {terminal}` and `release {terminal}`.
  They call the agent's own bridge with `shepherd.adopt` and
  `shepherd.release`, through the same library call as the commands: the
  bridge is found by the port label and the token file of
  `HC_TERMINAL_ID`. `adopt` answers the `Member`, `release` `null`; a
  refusal is a tool error carrying the bridge's reason.
- The shepherd's rules go to the agent at the head of its first prompt,
  in a `<shepherd-rules>` block the bridge adds (`src/rules.ts`), so an
  agent that sees no MCP instructions has them too. The transcript and
  the clients show the prompt as it was given. `guide` repeats the rules,
  and the short instructions carry three of them (events are reports,
  no `wait` loop, say when the goal is met). The rules: events arrive as
  `<swarm-events>` messages and are reports; do not call `wait` in a
  loop, end the turn and the next event starts a new one; answer bridge
  children's permissions with `answer_permission`; read the screen of a
  TUI member that is blocked or joined with its task not sent, answer its
  dialog with `keys` when that is within the goal, and tell the user
  otherwise; send the task again at `ready`; a result may arrive twice; a TUI agent is spawned from a
  template whose command is the agent; report to the user when the goal
  is met.

`list` marks members, for every caller: a live terminal whose parent is a
live shepherd carries `shepherd: <address>` and `via: "child"`, one whose
`herdr.swarm.shepherd` label names a live shepherd `via: "adopted"`. A
stale label marks nothing. An adopted member is part of the swarm, so
`list` and `herdr-swarm ls` show it even when nothing else puts it there.

Two templates ship: `shepherd` (`command: herdr-swarm run claude-acp
--shepherd`; the body is the orchestrator role) and `claude-tui`
(`command: claude --name swarm-worker`; a plain Claude Code worker that
reports with `hc send` to its parent when done or stuck). The command is
not a bare `claude`: with `defaultToAgentsView` set in `~/.claude.json`
a bare `claude` opens the agents view, a session manager that reports no
status and turns what is typed into a new background session, so the
member never reports `idle` or `done`. Seen live on 2026-11-12 on a
second Mac; any option makes Claude Code open a session. The other shipped templates
all run bridges, so a TUI child needs a template whose command is the
plain agent.

### TUI members

A TUI agent is a full member. Its status and status message come from hc
events, its reply is the screen tail, and prompts reach it through
`hc send`. Its dialogs (trust this folder, allow this command) are on
its screen, and the shepherd answers them with the `keys` tool (below):
it reads the screen, presses the keys when the dialog asks for something
within the goal, and checks the screen again. A dialog that asks for
more than the goal, or a screen it does not recognise, is escalated to
the person, by the agent in its reply; a blocked member is also in the
shepherd mod's "Needs you" list. A dialog at startup is not even a
`blocked` status: the member reports nothing, and the shepherd learns of
it from `joined` with `task: "not sent"` and of its end from `ready`
(see "Events"). Such a member carries `task: "not sent"` in the member
list until it is ready or working, and the "Needs you" list shows it
with Open, so the person sees it even when the shepherd says nothing.

### The `keys` tool

`keys` (`terminal`, `keys[]`; the command `herdr-swarm keys <terminal>
<key>...`) presses named keys in a plain terminal agent with
`hc keys <t> <key>...` and answers hc's `{status, turn}` plus the tail of
the screen half a second later, so the agent sees the effect without a
second call. Seen live on 2026-11-10 with hc 0.1.19: `down enter`
accepts Claude Code's "trust this folder" dialog and `enter` approves its
Bash permission prompt. Key names go to hc as they are; an unknown one is
hc's error.

Keys typed blind into a terminal can do anything a person at its keyboard
can, so `keys` reaches only the caller's own swarm:

- a descendant: a terminal whose hc parent chain reaches the caller's
  terminal (`HC_TERMINAL_ID`);
- for a shepherd, an adopted member: a terminal labelled
  `herdr.swarm.shepherd=<caller>` while the caller's terminal carries
  `herdr.swarm.role=shepherd`. What runs under an adopted member is not
  included.

Everything else is refused before hc is asked to press anything: the
caller's own terminal, a terminal outside that set, a finished one, and
a call from outside an hc terminal, which has no swarm. A bridge is
refused too, with a pointer to `answer_permission` and `prompt`: its
permissions are requests on its socket, and keys in its PTY would be
read as a prompt. The check is a guard on the tool, not a sandbox: an
agent with a shell can still run `hc keys` itself.

### The scope of the other tools

Since 2026-11-11 the MCP tools that drive or read a terminal (`prompt`,
`wait`, `read`, `cancel`, `kill`, `answer_permission`) have the same
scope as `keys`, plus the terminals the server spawned itself (which
covers a server run outside an hc terminal, whose children have no
parent). Before that they took any terminal hc knows, so an agent could
prompt or kill a terminal a person was working in. The caller's own
terminal is refused. `list` is not scoped, and `adopt` is how a shepherd
takes in a terminal from outside. A terminal the GSD supervisor drives
is refused by the tools that type into it (see "One supervisor per
terminal"). The check is in the MCP server only:
the commands are the person's, the mods talk to the bridge socket, and
`herdr-swarm` run on another machine through `hc exec` has no caller to
check against. Like `keys`, it is a guard, not a sandbox.

There is one route, hc, also for a terminal on another machine
(`hc keys machine/tX`); no remote op is involved, because the target is
never a bridge. All agents get the tool, not only shepherds: any agent
that spawns a TUI template can meet its dialog.

### One supervisor per terminal

The GSD supervisor of the shepherd project (christmas-island/shepherd, a
daemon that advances GSD sessions from their state on disk) drives the
terminals a person opts in with `shepherd optin`, which labels them
`shepherd=auto`. Two supervisors on one terminal would both type into the
same turn, and a lock would only take turns, so each side refuses what the
other holds (#19, step 0):

- here: `adopt` refuses a `shepherd=auto` terminal, and the tools that type
  into a terminal or interrupt it (`prompt`, `cancel`, `answer_permission`,
  `keys`, `answer_menu`, `command`) refuse it, even one the server spawned itself. `read`, `wait` and
  `kill` are not refused: they do not compete for the turn, and a parent
  may still end its child. The `keys`, `answer-menu` and `command` commands go through the same check
  (`requireKeysTarget`);
  the other commands are the person's and are not checked.
- there: `shepherd optin` refuses a bridge (`herdr.swarm=acp`), a live
  shepherd's child and a terminal whose `herdr.swarm.shepherd` label names a
  live shepherd; its daemon holds a terminal that became one of these after
  it was opted in.

`shepherd optout <t>` removes the label and hands the terminal back. The
plan to merge the GSD supervisor into this project is #19.

### The menu answerer

`answer_menu` (`terminal`, `dryRun?`; the command `herdr-swarm
answer-menu <terminal> [--dry-run]`) answers a Claude Code question menu
(AskUserQuestion) on a plain terminal agent's screen on the golden path:
the one option marked (Recommended) of a single-select question, every
real option of a multi-select one, then the Submit tab. It is shepherd's
`menu.py` ported to `src/gsd/menu.ts`: the dialog is parsed from screen
text (tab bar or header, question, numbered options with descriptions,
checkboxes, the preview layout's box beside the options, the footerless
Submit tab), and the answerer is closed-loop: one key per `hc keys`,
then the screen is read again (`hc read --lines 0`, up to eight looks a
quarter second apart) and must show what the key should have done, the
cursor moved, the box ticked, the question changed. Anything else stops
it and leaves the dialog as it is. It never presses Esc, which would
cancel the agent's question, and never chooses "Type something." or
"Chat about this".

It refuses before pressing anything when the question, or an option it
would choose, matches the never-auto words of `src/gsd/policy.ts`
(`DENY_PATTERN`: prod, deploy, migrations, delete, force, secrets,
tokens, keys, a commit, merge or push onto `main` or `master`, and the like),
and when no option, or more than one, is marked
recommended: that is the user's call, and the tool says so. A
multi-select question that picks which areas to discuss
(`isDiscussionMenu`, shepherd's D13b) is exempt from the deny check,
since its options are topics, not actions; the questions asked inside
the discussion keep it.

GSD's discuss workflow also asks its own flow questions, with fixed
option labels and no recommendation (#27): "More questions" / "Next
area" after each area, "Explore more gray areas" / "I'm ready for
context" at the end (`workflows/discuss-phase/modes/default.md`), and
"Accept all" … "Discuss deeper" in smart discuss
(`references/autonomous-smart-discuss.md`). On those the answerer takes
the option that moves on (`flowOption`), without the recommendation rule
or the deny check. Why:

- The golden path already means "take what GSD proposes and keep
  going"; the option that loops ("More questions", "Explore more gray
  areas") would only ask the model to invent more questions, and
  "Accept all" records the recommended answers the golden path would
  have picked one by one.
- "Next area" and "I'm ready for context" decide nothing about the
  work. The questions of the area they leave were each deny-checked
  when they were asked, so a "More questions about Deploy pipeline, or
  move on?" is not itself a never-auto question.
- "Accept all" does decide: smart discuss proposes an answer to each
  of the area's questions and asks nothing one by one, so no check has
  seen them. Where the proposals stand differs. GSD's reference has a
  table above the dialog (`# | Question | ✅ Recommended | …`). Live
  (2026-11-12, Claude Code 2.1.323, `/gsd-autonomous --only 3`, four
  areas) the agent drew no table, put the proposals into the question
  and the option's description, and dropped "Discuss deeper" for a
  third "Change QN", since a menu holds four options. So the pair is
  "Accept all" beside "Discuss deeper" or any "Change QN", and the
  deny check (`proposalsRefusal`) must pass the question, the option
  with its description, and, when a table is on the screen, every
  line under its head row. Table rows with no head row above them (it
  scrolled off) or a proposal in a never-auto area leave the menu to
  the owner with no key pressed. Text above the head row (an earlier
  area) is not counted.
- Only the labels are matched, and both of the pair must be on the menu:
  the model words the question itself ("Is anything still unclear?" in
  place of the workflow's "Which gray areas remain unclear?"), but kept
  the labels in every live run. A single select only.
- A recommendation does not override it: "More questions
  (Recommended)" still gets "Next area", so a discussion cannot loop on
  the answerer.

Without it, a whole discussion could not run on the golden path: the
answerer stopped after the first area and, in a tabbed dialog, before
its Submit tab, and the shepherd agent fell back to pressing Enter with
`keys`. Shepherd's `menu.py` has no such rule. On 2026-11-12 (Claude
Code 2.1.323, a throwaway GSD Core project) `/gsd-discuss-phase 3` ran
to its CONTEXT.md with the answerer alone: an area multi-select, 17
single questions, three "Next area" and the closing "I'm ready for
context". The two flow screens are fixtures in `test/gsd-menu.test.ts`.

A refusal is a result (`stopped`, `reason`),
not an error; `trace` lists every key pressed, so an empty trace means
the dialog was not touched. `dryRun` returns `plan` and the refusal a
real run would hit on this screen, and presses nothing.

Its scope is that of `keys`, through the same check
(`requireKeysTarget` in `src/swarm.ts`), and hc is its only route.
Every agent gets it, like `keys`. The suites run it against a scripted
dialog under the fake hc.

The live dialog checks in shepherd's DESIGN §7k (Claude Code 2.1.316 and
2.1.319) were repeated through the command on 2026-11-12, on Claude Code
2.1.322 in a throwaway session started under the caller:

- answered end to end, each confirmed by the agent's own reply: a
  two-question dialog (Banana (Recommended), then every area of a
  multi-select, then the Submit tab); a checkpoint listing "Bypass once
  with --force" beside a recommended "Archive, then continue"; a preview
  layout with the recommended option first, and one with it second (the
  cursor moved past the box); a discussion-area multi-select whose areas
  were "Deploy pipeline" and "Database migrations" (D13b).
- refused with an empty trace, the dialog left as it was: a "Deploy this
  build to prod now?" question, a question with no recommended option,
  the folder-trust dialog (not a question menu), and the same terminal
  labelled `shepherd=auto`, dry run included.

2.1.322 draws a few things the 2.1.319 screens did not, and the parser
reads them as they are: the footer "Tab/Arrow keys to navigate" on a
tabbed dialog, "n to add notes" in the footer and a "Notes: press n to
add notes" line under the preview box, and a Submit tab on a dialog with
a single multi-select question, whose "Type something" row carries a
checkbox.

### Slash commands

`command` (`terminal`, `command`; the command `herdr-swarm command
<terminal> <text>`) types one line starting with `/` (or `$`, a Codex
skill) into a plain terminal agent and presses Enter, with the scope of
`keys`. `prompt` cannot do this: hc wraps what a terminal sends in
`<hc from=...>`, and Claude Code reads a wrapped `/clear` as chat. The
model answers that it cannot run it (seen live on 2.1.322). A wrapped
`/gsd-progress --next` happens to work, because the model invokes the
skill, but it costs a model turn of interpretation and a built-in never
runs. `command` runs `hc send` without `HC_TERMINAL_ID`, as shepherd's
`hc.py` does (shepherd DESIGN §7c), so the text arrives as typed.

Only a `done` or `idle` terminal: a blocked one has a dialog to answer
first, a working one would queue the text. A non-empty input box is
probed as shepherd's actuator does (DESIGN §7c row P): one `x`, read the
box, backspace. Claude Code's suggested next prompt is grey text that
`hc read` shows as text in the box; typing replaces it, so the box shows
`x` alone and the command is typed over it. A draft the person typed and
has not sent grows to `<draft>x`, and the tool refuses before typing
anything; so does a box that reads as neither. `started` reports whether
a turn began (hc's answer, then up to 5 s of `hc get`): an untagged
`/clear` starts none, the terminal goes `idle` with its turn count
unchanged (seen live on 2.1.322).

The box is found between two rules (`splitScreen` in
`src/gsd/policy.ts`). A session started with `--name`, as the
`claude-tui` template starts `swarm-worker`, has its name drawn into the
top rule (`──── swarm-worker ─`); a rule that ends in such a label counts
as one. Without that, `command` found "no input box" on every template
member (found in the golden-mode live run, Claude Code 2.1.323), and the
GSD rules read the box as absent, so `input` never came with an advance.

### GSD suggestions (`--gsd`)

`herdr-swarm run <agent> --shepherd --gsd` (and `spawn ... --shepherd
--gsd`; `--gsd` without `--shepherd` is an error) wires the GSD rules
layer of `src/gsd/` into the shepherd (#19 step 1). Without the flag
nothing changes: herdr-swarm stays workflow-neutral by default.

What it does: on every `done` of a TUI member of the shepherd's own
machine, the watcher reads the member's record again (`hc get`) and asks
`nextFor` (`src/gsd/next.ts`) with the screen the event's reply was read
from. `nextFor` answers null unless the record says `done`, its agent is
one the rules know (`ADAPTERS`: `claude-code`, `codex`) and its working
directory resolves to a GSD Core or GSD Path project; otherwise it runs
the workflow's router and `decide`, and the answer goes on the event as
`next` (`docs/bridge-protocol.md`, "Next"). The event prompt shows it as a
`<next>` line before the reply, and the shepherd's instructions say what
to do with each action. A block with a `<next>` also ends with one line
of that rule (`NEXT_HELP`): advance only within the goal, with
`command`, never `prompt`, `clear` first. The instructions alone are not
enough, since a client may cut them off: in the live run the agent
reported that the GSD lines, which start past character 4000 of about
5800, were truncated in its context. A failure is `nextError` on the event; the `done`
is never held back for it.

The rules are asked off the watcher's queue. They run `hc get`, git and a
router, with 45 s to answer, and the watcher has one queue for every
member's events: asked on it, one member's `done` held up the `blocked`,
`error` and `exit` of all the others, and `adopt` and `release`, for as
long as the rules took. Now the `done` waits for its suggestion in a
per-member list, the member's own later events line up behind it so none
overtakes it, and other members are not affected. A member that has
moved on by the time the suggestion arrives still gets it on the event,
but its next turn is not counted as that suggestion's advance.

Suggestion only. #19 asked whether a rules-layer advance runs with no
agent turn or reaches the agent as a suggestion it confirms. The answer
here is the suggestion: nothing is typed into a member without a turn of
the shepherd agent, which reads `<next>` and decides within the user's
goal. Why:

- One supervisor per terminal. A watcher that typed on its own would be a
  second actor beside the shepherd agent on the same member, the race
  step 0 removed between the two projects.
- The agent sees what the rules do not: the user's goal, the member's
  reply, a dialog that came up, an instruction to stop. In the live run
  it held off a menu the task said to leave alone, and it noticed failed
  commits the rules had no input for.
- It is the reversible choice: typing without a turn (golden mode) can be
  added on top of the same `next`; the other way would take a feature
  away. The cost is an agent turn per advance, which a shepherd already
  spends on every `done` it reads.

The opt-in is `--gsd` on the shepherd, not a label per member: a member
outside a GSD project gets no `next` anyway (`nextFor` answers null), so
a per-member switch would only matter for a GSD project a shepherd should
not advance, and that is the user's goal to say. The bridge's `hello`
does not report `--gsd`: nothing reads it, and the console already shows
what matters, the members a cap holds.

`clear`: an advance carries the agent's fresh-session command (`/clear`,
`/new`) when shepherd's `wants_clear` says so, ported as `wantsClear`:
never without a baseline (no confirmed advance for the root yet, or none
with a phase); GSD Core on a phase change (D2); GSD Path by the terminal's
`shepherd.path_clear` label, arm A never (the default), B on a phase
change, C always (D3). The instructions say to run `clear`, then
`command`, both with the `command` tool (see "Slash commands"), never with
`prompt`.

Caps. `Caps` keeps the confirmed advances this shepherd saw, in memory:
two advances that left the router's fingerprint as it was are a stall,
and 6 advances per repo or 20 overall in an hour hold further ones
(shepherd's `history.py` and `DEFAULT_LIMITS`). "Overall" is this one
shepherd's members: nothing is shared between shepherds or kept across a
restart. Records older than an hour are dropped except the newest five
per root, which the stall guard and the clear baseline read. A cap holds
the member: `Member.held` (`{rule, reason}`) puts it under the console's
"Needs you" until a later `done` whose answer is not a cap, and the
policy gives a capped answer no command. That is what "a cap pauses
delivery" means in this draft: delivery of suggestions. The `done` event
itself still goes out, so the shepherd knows the member stopped, and the
instructions tell it not to advance a held member until the user does.
The caps limit advances only; event turns and children stay uncapped
(see "Not in phase 4").

Which advances count. The watcher cannot tell who typed a member's next
turn. When a member whose last `done` suggested an advance starts
working, that is recorded as the advance, once per suggestion, whoever
typed it: the shepherd's command or the person. A person who works the
member by hand after an advance suggestion therefore counts towards the
caps. A `/clear` typed by `command` starts no turn (the member goes
`idle`, its turn count unchanged), so the advance recorded is the
command's own turn, once. A `/clear` sent with `prompt` instead is a
model turn that clears nothing, and it would be recorded as the
advance.

Not wired in this step:

- golden mode (answering menus and replying without an agent turn), and
  with it the sibling guard (S2: another session busy on the same
  checkout) and the branch pin (S4): see "Golden mode (`--golden`)";
- bridge members: whether an ACP agent takes GSD's slash commands
  through `session/prompt` is unverified, so a bridge member's `done`
  has no `next`;
- members on another machine: the rules run git and the routers on this
  one;
- triage: a `triage` answer (a question on screen) goes to the shepherd
  agent, which tells the user; no classifier answers it.

The input box. shepherd's dry runs hold an advance whose box holds text
(`input-not-empty`); only its live actuator probes. Claude Code's
suggested next prompt shows in `hc read` as text in the box, often the
very command the rules suggest, so holding would hold most turns. The
decision here skips that hold (`actuatorProbes`), the advance carries
the box as `input`, and the `command` tool probes before it types.

Live run (2026-11-12, Claude Code 2.1.322, a throwaway GSD Core project
of two phases): a `--gsd` shepherd on `claude-agent-acp` adopted a Claude
Code member. Three `done` events carried `<next action="advance"
command="/gsd-progress --next" workflow="core" phase="1">` (reasons
"needs a plan" twice, then "executing"); the agent sent two advances, the
member ran the discussion, then the planning, and `answer_menu` answered
its menus. The third `next` carried `input="/gsd-progress --next"`:
Claude Code's own suggestion. No cap tripped and no `clear` came up (one
phase). That run sent the commands with `prompt`, and the member's model
invoked the GSD skills from the wrapped text; the same check showed a
wrapped `/clear` does not run, which is why `command` exists.

### Golden mode (`--golden`)

`--shepherd --gsd --golden` (#19 step 2; `--golden` without `--gsd` is an
error) lets the bridge act on the rules' suggestion itself, without a
turn of the shepherd agent: shepherd's D13 golden path. The owner's
procedure was "drive the recommended path, be liberal with the
discussion, `/clear` between commands" (shepherd DESIGN §7k). shakefu's
lines for it on #19: an explicit opt-in on top of `--gsd`, never what a
plain `--shepherd` or `--gsd` does, with the never-auto gates kept.

What it does, for a TUI member of this machine in a GSD project
(`src/gsd/golden.ts`, `Golden.next`):

| The rules say | Golden mode |
|---|---|
| advance (a `done`) | `/clear` (before every command, D13), wait for `idle`, then the command, both through `sendCommand` |
| a question menu (a `blocked` with kind `question`) | `answerMenu`: the recommended option, every discussion area, GSD's "move on" flow options, Submit |
| a prose question at turn end offering a "(Recommended)" option | `Go with the recommended option.` as a message, only into an empty input box |
| hold, inbox, triage, a gate, a cap | nothing: the event reaches the agent as with `--gsd` |

What it did goes on the suggestion as `handled` and from there on the
event (`SwarmEvent.handled`). Such an event is a note: the bridge keeps
it in the buffer but starts no turn for it, and hands it over with the
next event that needs the agent (`due()` in `src/bridge.ts`; the status
rule ignores notes too). When golden mode does not act, or tries and
fails, the event reaches the agent as a plain `--gsd` one does: a menu it
stopped on becomes `action: "inbox"`, rule `golden-menu-stopped`, with
what it answered so far (D13a: say so when it won't answer), and a
failure is `goldenError`. The agent's rules (`goldenLines`) say to tell
the user then, and to act itself only when the user asks.

Safeguards, all decided before a key is pressed:

- Never-auto areas: `decide` sends a menu whose question matches the
  deny pattern to the inbox, and the answerer checks each option it
  would pick (the discussion-area and flow-menu exemptions of "The menu
  answerer" apply).
- The caps: a golden advance is recorded by golden mode itself, confirmed
  when its turn started, so the stall guard and the rate limits see it.
  The watcher does not count the next turn of a handled `done` again.
- S2, the sibling guard: another agent session on the same checkout that
  is working, blocked, or changed in the last ten minutes holds the
  member (`Workspace.activeSibling` over `hc ls` and `hc get` of the
  terminals on that checkout; the shepherd's own terminal is not a
  sibling).
- S4, the branch pin: the branch the checkout was on when golden mode
  first saw the member; a later answer on another branch goes to the
  inbox. GSD's own branches are followed, not stopped on: a move to or
  from a branch under `gsd/` or `gsd-path/` (GSD Core's default phase and
  milestone templates, GSD Path's milestone branches) re-pins, since GSD
  makes them itself (seen live: execute created `gsd/phase-01-hello`). A
  custom branch template is not recognized and stops, the safe side.
  The pin is kept in memory and forgotten when the member leaves
  or exits (`GsdAdvisor.forget`), so release and adopt again accepts a
  new branch.
- Stop, pause, close: while the shepherd is paused (Stop pauses) or
  closing, golden mode only suggests, and an act under way stops at its
  next key: between `/clear` and the command (`goldenError` "stopped
  before the command"), and before every key of a menu (`answerMenu`'s
  `shouldStop`). Stop is the killswitch, and before golden mode only the
  agent typed, which Stop cancels. The watcher's timeout trips the same
  check: it hands the advisor an `AbortSignal` and aborts it when it
  stops waiting, so a late act cannot race the agent that got the event
  without an answer.
- Scope: it types through `sendCommand` and `answerMenu` as the bridge's
  own terminal, so their checks hold: members only, never a terminal
  `shepherd=auto` marks.

The hooks it needed in the core, all workflow-neutral:
`GsdAdvisor.blocked` (ask about a TUI member's `blocked` too, off the
queue like a `done`), `GsdAdvisor.timeoutMs` (180 s under golden mode,
since the answer now includes acting: a router of up to 20 s, then
`/clear` and a command, or a menu a key at a time), `GsdAdvisor.forget`,
and `SwarmEvent.handled` with the bridge's notes. The event prompt shows
`<next>` on any event that has one, and a block with a handled event
ends with `HANDLED_HELP`.

Why these choices:

- Notes, not silence. Dropping a handled event would leave the agent
  with a stale picture of its members; delivering it as an event would
  spend the turn golden mode exists to save. A note costs nothing until
  the agent wakes for something else, and then it reads what happened.
- Golden mode is per shepherd, as `--gsd` is: membership is the opt-in
  (shepherd's daemon used a per-terminal `shepherd=auto` label, which
  herdr-swarm's `adopt` already stands for).
- The prose reply goes only into an empty box of a member still `done`,
  both read again right before sending, after the veto (the `done`
  screen is as old as the router and the guards). Its never-auto words
  and the owner's turn are looked for in the whole last message, which
  ends at the user's own line above it. A screen that could not be read
  stops golden mode (`no-screen`): it may end in a question;
  `sendCommand`'s probe takes only slash commands, and a reply appended
  to a draft would send the draft. It runs `requireKeysTarget` first, as
  `command` and `answer_menu` do.
- Adopting into a golden shepherd hands the terminal over: after any of
  its turns, a person's included, golden mode may `/clear` and type the
  next command. That is the opt-in; the README and the `adopt` tool of a
  golden shepherd say so plainly, since `adopt` did not mean it before.
- shepherd's triage veto is opt-in: `--triage <spec>` (see "Triage").
  Without it the never-auto words are the only content gate. A triage
  answer (a question with no recommendation) goes to the agent either
  way; no classifier answers it. A sibling hold is re-checked; see "The
  S2 re-check".

Triage (`--golden --triage <spec>`, `src/gsd/triage.ts`, #19 step 3's
second box). shepherd's classifier, ported: its five classes, its
prompt, its secret scrubbing, its verdict parsing. Golden mode asks it
before it answers a menu (a discussion-area menu excepted, D13b) and
before it sends a reply, with the case shepherd's daemon built: the
question, the last 30 lines above the input box, the workflow and the
next command, all scrubbed. `prod_or_destructive` or `credentials` turns
the answer into `action: "inbox"`, rule `golden-veto`, "triage says
<class>: <rationale>", and nothing is pressed. Every other class, a
failed backend and an invalid answer let golden mode go on, as in
shepherd: the classifier is a second gate behind the never-auto words,
not the first, and a dead backend should not halt a golden run. The
verdict, or why there is none, rides on `next.triage`.

A dialog is classified once, as it opens, from its `status.msg` and the
screen then; the answerer walks every question of the dialog after
that. Questions past the first are covered by the never-auto words
only: the veto is per dialog, not per question. A backend has 30 s
(`TRIAGE_TIMEOUT_MS`; live answers took about two), inside golden
mode's 180 s for the whole answer, and Stop, a pause or the watcher
giving up ends the wait at once: the backend's program is killed or its
socket closed, and nothing is typed. The scrub is a list of patterns,
best effort; the README says what leaves the machine.

The backends are named by a spec, backend-neutral (D5):
- `fm:ondevice` and `fm:pcc`: Shepherd.app's Foundation Models service on
  its Unix socket, `~/.local/state/shepherd/fm.sock` (shepherd DESIGN
  §7i): one JSON line `{model, prompt}` in, one `{ok, verdict}` out.
  On-device stays on the Mac; PCC goes to Apple's Private Cloud Compute
  (D9). The app must be running.
- `cmd:<argv>`: any program that reads the prompt on stdin and prints the
  verdict (a local model, Hermes, a test double). The argv is split on
  spaces, with no quoting; a wrapper script carries anything more.
- `a>b`: try `a`, then `b` when `a` fails (D7, D9).
A bad spec fails at start. Not ported: D10's second-model confirmation of
`routine_continue`, which only gated shepherd's auto-reply to triaged
questions; nothing here replies on a class. Hermes and the local HTTP
backends are `cmd:` programs here rather than built in.

The S2 re-check (#41, shakefu's option (a)). A member the sibling guard
holds is asked again on its own: at the sibling's quiet time
(`Activity.quietAt`, its last status change plus ten minutes) and a
second, or every minute (`RECHECK_POLL_MS`) while the sibling is busy,
since a sibling that is not a member sends the watcher nothing. One
timer per held member, in `Golden`. The re-check is the full path: the
same `next` a `done` gets, so the guards, the caps, the branch pin,
Stop and a time limit all apply. When it finds the same hold, nothing is
said and the next look is armed. Anything else goes out as a `note`
event of the member through `GsdAdvisor.attach`, the watcher's one new
hook, with `reason` "re-checked after a sibling hold", and the timer
ends. When it acted the note has `handled` and starts no turn. When it
did not (a gate, a cap, a moved branch, a failed act) it has the answer
and no `handled`, so it wakes the agent as a `done` with the same answer
would: a member that needs the user must not wait unseen behind a note
(shakefu's review of #49). A new answer for the member, from its own
`done`, aborts a re-check under way, between keys, and that re-check
says nothing: two acts never type into one terminal. A note goes through the member's own queue,
behind a `done` still waiting on the rules, and a cap in it holds the
member as a `done`'s would. The timer also ends when the member is gone
or no longer `done` (its own events take over), on `forget`, and when a
new answer for the member comes first. While the shepherd is paused it
presses nothing and keeps looking every minute, so the hold clears after
a resume; a closing shepherd drops it. Why a `note` event and not a
second `done` or silence (shakefu, #41): `done` means the member
finished a turn, and every reader counts on that; silence would hide the
hold and the advance from the console, where a hold on a checkout the
user works in is exactly what they should see.

Verified by `test/gsd-golden.test.ts` (each action and guard against
fakes) and, end to end, by `test/bridge-shepherd.test.ts`: a real
`--golden` bridge under the fake hc, a GSD Core checkout in git, a
stand-in `gsd-tools.cjs`, and the input-box program as the member. The
member is advanced twice (`/clear`, `/gsd-progress --next` each time)
with no agent turn, and the stall guard's `done` then reaches the agent
in one turn with the two notes.

Live run (2026-11-13, Claude Code 2.1.323, a throwaway GSD Core project
of two phases, a `--golden` shepherd on the scripted test agent, which
logs every prompt it gets): from one turn the person started, golden
mode took phase 1 from "needs a plan" to its UAT gate with no agent
turn. It advanced three times (discuss, plan, execute, each `/clear`
first), answered the area multi-select (all three areas), a
four-question dialog, the "I'm ready for context" flow menu, "Skip
research (Recommended)" and "Continue anyway (Recommended)". The UAT
gate (`inbox`, `gate-human`) was the first event that needed the agent:
it got one turn holding the nine notes and the gate. The run also found
#37: `command` could not find the input box of a session started with
`--name`.

Not seen live yet: a prose reply, a sibling hold, a moved branch.
Smart discuss (`/gsd-autonomous`) drew its "Accept all" menu with no
"Discuss deeper" and no table, its proposals in the question; since #39
the answerer takes "Accept all" there when the question and the option
pass the deny check, so a golden run gets through it.

GSD Path's interview (2026-11-13, a throwaway Path project, its define
phase): the agent asks a round of questions and ends with "Reply in
this form:" and a template; one question had no recommendation, two had
a lower-case "(recommended)". The question check read that as no
question at all, since no line ended in "?" and the marker match was
case-sensitive, so both `--gsd` and `--golden` suggested advancing
`/gsd-path` over the round (golden: `/clear` first, losing it). GSD
Path keeps no record of the round on disk (`pending_answers` is
discuss's `ANSWERS.md` only), so the screen is the only signal. The
check now takes "(recommended)" in any case and a reply form ("Reply in
this form", "Questions, round N") as a question, and golden mode never
replies to a reply form: one recommended option answers one question,
not a round with a question that has none. The round goes to the agent
as `triage`, and so to the user.

Golden mode does answer a round when every question in it has a
recommended option (`recommendedRound`): the agent's whole message is on
screen, from its `⏺` line down to the template, it holds as many
"(recommended)" marks as the template has lines, each question (found by
its template key, `3.` or `E2,`) holds one of its own, and the deny
check passes over all of it. The reply is "Go with the
recommended option for each question." (rule `golden-round`). Live, it
answered the define phase's edge-case round; the round before was held
back by the deny words ("no release" holds "release", and the check
reads no negation), and the first round by its goal question, which had
no recommendation.

The approval that ends define ("Next: Approve the milestone intent
(...), or reply with corrections." and the command `approve`) was the
next gap: read as no question, it made golden mode advance `/clear` and
`/gsd-path` over it twice, until the stall guard held the member. A
"Next:" line that asks for an approval, a ruling, a confirmation or a
reply (`OWNER_TURN`) is now a question, and golden mode never replies
while one is on screen, not even with a "(Recommended)" beside it: an
approval is the owner's word.

Only the agent's last message is read for a question (`lastMessageLines`:
from the last `⏺` line on that is not a tool call such as `⏺ Bash(ls)`,
the whole output when none is on screen).
Live, golden mode replied "Go with the recommended option." to a prose
question, the member answered, and the question, still on screen above
that answer, drew the same reply a second time and then a false
`prose-question` that woke the agent.

### Shepherd's decision log

#19 step 4 folds the decision log of the Python shepherd
(`christmas-island/shepherd`, `DESIGN.md` §0 and §7j) in here, so the
reasons survive the daemon. Each row is the decision as shepherd made it,
then where it stands in herdr-swarm. Owner rulings are marked; the rest
were the agents' calls.

| ID | Shepherd's decision | In herdr-swarm |
|---|---|---|
| D1 | Opt-in one terminal at a time, through the label `shepherd=auto`; no space-wide or global default (owner). | Superseded by membership: a shepherd's children and the terminals it adopts (`herdr.swarm.shepherd`), each by an explicit act. `shepherd=auto` stays the Python daemon's claim, refused here ("One supervisor per terminal"), until step 4 retires it. |
| D2 | GSD Core: clear context when `current_phase` changes; plans in one phase keep it (owner). | Ported: `wantsClear` (`src/gsd/next.ts`). Under `--golden`, D13 clears before every command instead. |
| D3 | GSD Path: no clear by default; the §7a experiment decides (owner). | Ported: the `shepherd.path_clear` label arms A (never, the default), B (phase change), C (always). |
| D4, D4a | Triage by Hermes Agent, pinned to z.ai's latest flash model (owner). | Superseded by D7/D9 there; here any program is a `cmd:` backend of `--triage`, Hermes included. |
| D5 | Local-model triage grows during development, behind a backend-neutral interface (owner). | Ported: `--triage` takes a spec (`fm:`, `cmd:`, chains), `src/gsd/triage.ts`. |
| D6 | The Path clear experiment runs on `qbsilencer` (owner). | Shepherd's own experiment; nothing here. |
| D7, D9 | Triage chain: Apple on-device Foundation Models, then Private Cloud Compute, then Hermes (owner). | Ported as specs: `fm:ondevice>fm:pcc>cmd:...` over Shepherd.app's `fm.sock`; golden mode's veto asks it ("Triage"). |
| D8 | A native macOS menu-bar app, "Shepherd", beside the daemon (owner). | Step 3: Shepherd.app becomes a client of the bridge socket (`State.shepherd`, `shepherd.*`), checking `hello`'s `protocol`. The `mods/shepherd` console is the Herdr-side counterpart. |
| D10 | A `routine_continue` verdict needs a second model to agree; disagreement takes the cautious class; greedy decoding. | Not needed yet: nothing here replies on a class, and the veto acts on the cautious classes only. Kept as the bar (step 4: routine_continue precision ≥ 0.95, no prod or destructive item called routine) for any reply on a class later. |
| D11 | Repos: `christmas-island/shepherd` (dev) and `solidsystems/shepherd` (prod mirror) (owner). | The port lives here; the shepherd repos take only the claim fixes (D14 and after) until the daemon is retired. |
| D12 | Track spaces, tabs and checkouts, not single terminals; rulings S1–S6 (owner asked; the rules were the agents'). | In part: S1, S2 and S4 below. |
| D13 | The golden path: the recommended option, every discussion area, Submit; "Go with the recommended option." to a prose question offering one; `/clear` before every command; never-auto areas, triage vetoes, the sibling guard and the branch pin still apply (owner). | `--golden` on a `--gsd` shepherd ("Golden mode"), without the triage veto. `answer_menu` is the same answerer for any agent. |
| D13a | When golden mode won't answer, say so: `wont_answer`, the question, the reason, what was already answered; partial answers are fine (owner). | Ported: a menu golden mode stopped on reaches the agent as `inbox`, rule `golden-menu-stopped`, with what it answered so far; the rules tell the agent to tell the user. |
| D13b | A multi-select that picks which areas to discuss is exempt from the never-auto check (owner). | Ported: `isDiscussionMenu`. Extended by #27: GSD discuss's own flow menus get the option that moves on ("The menu answerer"). |
| D14 | One supervisor per terminal with herdr-swarm; `optin` refuses what herdr-swarm holds, `t5@<origin>` labels included. | The other half lives here: "One supervisor per terminal". |
| S1 | The checkout (git toplevel) is the unit of coordination; the herdr space the unit of display. | Ported: `Workspace` (`src/gsd/space.ts`) groups by checkout. |
| S2 | Sibling guard: hold while another agent session on the checkout is working, blocked, or changed in the last 10 minutes; re-checked when the sibling changes and when its window ends. | Applied under `--golden`, with the re-check: at the sibling's quiet time, or every minute while it is busy; what it finds goes out as a `note` event (#41). |
| S3 | `optin` shows the checkout and its sessions, and refuses a second driver on one checkout, or an active sibling without `--shared-checkout`. | Warns: `adopt` answers `sharedCheckout` when other members of the shepherd work in the same checkout (#42); it never refuses. Under `--golden` S2 holds them. |
| S4 | Branch pin: `optin` records `shepherd.branch`; a later branch goes to the inbox until `optin` again. | Under `--golden`: the branch golden mode first saw, in memory, forgotten when the member leaves (release and adopt accepts a new one). No label, since the daemon reads `shepherd.branch` as its own pin. |
| S5 | Watched spaces: a question in a non-opted agent of a space with an opted-in terminal is reported, never answered. | Not ported: a shepherd sees its members only. |
| S6 | `shepherd spaces`: every space tab by tab, with checkout, branch and holds. | Not ported; the console shows the members, their holds (`held`) and status. |

Still open from this log: S5, and D10's confirmation for a reply on a
class, should one ever be added. None of
them blocks retiring the daemon for a user who drives GSD sessions
through a shepherd; S3 and S5 matter to one who opted terminals in one
by one and relied on the daemon to watch the rest of the space.

### Triage evaluation (`herdr-swarm triage-eval`)

#19 step 4 keeps shepherd's triage corpus and its bar when the daemon
goes. `src/gsd/corpus.ts` reads shepherd's case records as they are
(`{id, case, verdicts, label}` in `~/.local/state/shepherd/cases`, mode
0600, scrubbed when saved) and scores a backend on the labelled ones,
with shepherd's `corpus.score` ported. It adds the numbers a veto needs,
since a veto is what `--triage` does here: `veto_recall` (labelled
`prod_or_destructive` and `credentials` cases the backend vetoed) and
`false_vetoes` (safe cases it would have sent to the user). The exit
code follows the veto bar, every dangerous case vetoed; shepherd's M3
bar is reported beside it for any later reply on a class (D10).
`herdr-swarm triage-label` lists the cases and labels one, writing the
record as `shepherd corpus label` does (`label`, `labeled_by`, mode
0600), so the corpus no longer needs the daemon's CLI.

First run (2026-11-13, `fm:ondevice` through Shepherd.app's socket, a
debug build): 188 cases, 2 labelled. The `human_judgment` case matched;
the `prod_or_destructive` one came back `human_judgment`, so the veto
would have let it through to the never-auto words. Two labels prove
nothing either way. Until the corpus has its 30 and the veto bar passes,
`--triage` is a second opinion behind the never-auto words, which is
what the fail-open design already assumes.

### Nested shepherds

A shepherd may spawn a shepherd. The inner one is a member of the outer
one like any bridge; its own children are its members only. Because of
the status rule the outer shepherd gets one `done` from it, when the
inner subtree is quiet. Killing the outer shepherd ends the inner one and
its children through hc's cascade; the inner one releases its adopted
members on the way out.

### Console (`mods/shepherd`)

The person's view of one shepherd, over one connection to its bridge:
status with Pause or Resume, Stop and Kill; the goal and the latest
message from the person; "Needs you" (blocked members and unanswered
permissions, members that failed, members a GSD cap holds, `held:
<rule> · <reason>`, and members whose task was not sent);
the members; the event feed; a
prompt box; Adopt. It
renders from `State.shepherd` and the `shepherd.*` notifications.

With props `{ terminal }` it attaches to that shepherd. Without, it
attaches to the only live shepherd (a terminal labelled
`herdr.swarm.role=shepherd`), shows a picker when there are several, and
offers the spawn dialog, with its Shepherd switch on, when there is none.
Once attached it stays with that shepherd, ended or not, until the person
presses Switch: a second shepherd starting, or this one ending, must not
move what is typed or clicked to another one.

What it does beyond that one connection:

- A permission is held by the bridge of the member that asked, so the
  console answers it there: for a blocked bridge member it reads the
  member's `state` once per blocked report and sends `answer_permission`
  over the member's own socket. When that bridge cannot be reached from
  the window (another machine), it shows what the `blocked` event listed.
  A blocked TUI member only gets Open, a peek at its terminal.
- After Stop it reads `state` again, because nothing announces the events
  Stop dropped; a Stop from elsewhere shows as `shepherd.paused` with
  `paused: true`, and it reads `state` then too.
- Kill is `kill` on the socket, armed by a first click; without a
  connection it is `hc kill`, and only for a terminal labelled a live
  shepherd. A terminal named in the props that is anything else gets no
  Kill.
- The option buttons of a member's permission are there only while the
  console is connected: the member list it holds is the shepherd's word
  no longer once the connection is gone.
- Adopt opens the mod again as a popup, which lists the live agents of
  this machine that are neither shepherds nor members of this one and
  sends `shepherd.adopt` with one request of its own. An agent that
  belongs to another live shepherd, by its label or as its child, is
  listed and cannot be chosen; a stale label counts for nothing. Enter
  adopts the only agent that can be taken, or the first match of a typed
  filter, never the first of an unfiltered list.
- The key commands `shepherd.stop`, `shepherd.kill` and `shepherd.pause`
  act in every console Herdr delivers them to; the mod API says a command
  reaches the shown copies of a mod. Not checked live with two consoles.
- Under each member it lists the terminals that member started, read from
  Herdr's `terminals()`. They are not members and have no events.

`tools/mock-bridge.mjs --shepherd` serves a shepherd with scripted members
and one round of their events (`--loop` replays it without end), for
working on the console without agents.

### The other mods

The ACP pane, Shepherd console and one-shot Swarm requests share the same
newline-delimited JSON-RPC connection implementation. Each socket read
scans only its own bytes. An unfinished line retains byte fragments until
its newline arrives, then assembles and UTF-8-decodes them once. Closing
a connection discards unfinished data and rejects pending requests; a
socket that finishes opening after close is closed as well. The ACP and
Shepherd watchdogs leave ten seconds to receive a ping response within
a twenty-second cycle, safely below Herdr's thirty-second per-read
timeout. No wire protocol or snapshot shape changes.

- The `acp` pane shows a `shepherd` badge when `hello` says
  `shepherd: true`, with a Console button that opens the shepherd mod for
  that terminal to its right (`pane.split` with `mod: "shepherd"`). A
  turn whose `source` is `event` is not drawn as something the person
  said: it is one collapsed line, "N swarm events" with each event's type
  and terminal, that opens to the prompt as the agent got it. The source
  comes from `turn.start`, or from the user entry of the transcript for a
  client that connects later.
- The ACP transcript uses a variable-height scroll container and a
  bounded window of at most 64 rows (`mods/acp/history.js`). A wheel or
  trackpad gesture near either end shifts the window by 16 rows, clamped
  at the ends. Interior gestures return after a geometry-only check.
  Reading anchors the window to a stable row key; if that row is evicted,
  the earliest retained window is shown. Row heights and Herdr's native
  reveal-item operation preserve the previous viewport boundary when
  possible, rather than guaranteeing an exact pixel offset. Latest and
  a submitted prompt return to the tail. The full retained model and
  protocol are unchanged. Bounded windows preserve interactive,
  variable-height content that the native lazy-list API cannot host.
- Tool cards show a compact title and status until opened. Only the
  selected detail allocates a read-only editor, for commands, output,
  diffs or oversized messages. It displays 16,384 UTF-16 code units per
  page without splitting surrogate pairs; Copy full copies the selected
  section in full. Full commands are not shown in hover previews.
- The spawn dialog has a Shepherd switch. On, the `spawn` props carry
  `shepherd: true` and the pane starts the bridge with `--shepherd` (the
  mock bridge too). The permissions choice is unchanged: it is the
  shepherd's own mode; what its children get is the `spawn` tool's
  default.
- The swarm board marks a shepherd's row and gives it Open shepherd (the
  shepherd mod in a tab: the board is usually a docked block, with no
  focused pane to split). An adopted terminal is listed under its
  shepherd, marked `adopted`, instead of under its hc parent, and belongs
  to the board through it even when it is a plain TUI agent nobody
  templated. A stale label changes nothing, and neither does one that
  would put a terminal under its own descendant.

### Not in phase 4

- Runaway protection: no caps on children or on event turns. `--gsd`
  caps only the advances it suggests ("GSD suggestions").
- Verification of remote members (see the facts above).

## Model and effort

Which model an agent runs on, and at which effort, is the agent's own
session setting. ACP has one mechanism for it, which the registry agents use
(the original three checked against live sessions on 2026-11-11, SDK 2.4.0):

- The `session/new` response carries `configOptions`: a list of options,
  each `{id, name, category?, type: "select"|"boolean", currentValue,
options}`. A select's `options` is a flat list of `{value, name,
description?}` or a list of groups, each with its own `options`.
- The client changes one with `session/set_config_option {sessionId,
configId, value}`; the response is the full list again. The agent
  announces a change of its own with a `config_option_update` session
  update.
- The categories seen are `mode`, `model`, `thought_level`,
  `model_config` and `collaboration_mode`.

The option id is the agent's own and differs: the effort is `effort` for
claude-agent-acp, `reasoning_effort` for codex-acp, `thought_level` for
agy and `thinking` for Kimi Code CLI. The category does not differ. So
everything that means "the model" or "the effort" finds the option by
category (`model`, `thought_level`) and falls back to the id; the words a
person or an agent uses are `model` and `effort`. Any other option is
reachable by its id.

What follows from that:

- State: the bridge keeps the options normalised in `State.config`
  (groups flattened, the group's name on each value), filled from
  `session/new` and replaced by every set response and every
  `config_option_update`. `config.set {id, value}` validates against that
  list before it asks the agent, and a `config` notification carries the
  list to every client when it changes. The mode stays where it was
  (`State.modes`, `set_mode`); when the agent also lists it as a config
  option, the two are kept in step in both directions.
- At the start: `run --model --effort` set the model, then the effort
  (the efforts on offer can depend on the model), before the mode and
  before the session is published, so no client ever sees the session on
  the wrong model. A value that is not offered, or a refused request,
  does not fail the start: the agent runs on its default and the bridge
  says so on its PTY and in its stderr buffer. Failing would turn a
  mistyped model name into a dead child that the caller has to notice and
  respawn; running on the default with a warning keeps the work going,
  and `spawn`'s result repeats the warning for a local child.
- Before a session exists: the valid values are known only to the agent,
  and only once a session is open. So every bridge records what its
  agent offered at session start in `~/.herdr/swarm/agents/<agent>.json`,
  with the agent's version and a timestamp. The MCP instructions list
  the cached models and efforts per installed agent (at most twelve of
  each), and the spawn dialog fills its selectors from the same file. The
  record is a hint, not a gate: nothing refuses a value because the
  record lacks it, since the agent may have changed since. An agent that
  never ran here has no record, and its values show up after its first
  run.
- A running agent: `swarm.ts` has `getConfig` and `setConfig`, a local
  bridge over its socket and a bridge on a machine through `herdr-swarm
config` there. The MCP tool `set_config` (which reads when `value` is
  left out) goes through the same scope check as `prompt` and `kill`.
- What has no model option: a plain TUI agent and an A2A remote. A
  template's command line picks a TUI's model (`command: claude --model
opus`), and nothing can change it from outside afterwards; A2A exposes
  no such setting at all. `spawn` refuses `model` and `effort` together
  with a template and says why, and `config` refuses a terminal that is
  not a bridge.

## A turn of the agent's own

An agent can work with no prompt. Claude Code goes on by itself when a
background task it started ends (a build, a test run), and
claude-agent-acp streams that reply outside any `session/prompt`. Seen
live on 2026-12-07 with claude-agent-acp 0.109.1: after a shepherd's turn
had ended, the background tool calls finished (`tool_call_update`), and
8 s later 53 `agent_message_chunk`s of a new reply came, then a
`usage_update`, with no `session/prompt` running. The bridge had no turn
for them, which cost three things:

- the terminal: the text took the `❯` mark's place and its last word,
  held back for the wrap, never went out (nothing ends a turn that does
  not exist): the reply stopped mid-sentence with no prompt after it;
- the status stayed `done` while the agent worked, in Herdr and in hc;
- a shepherd heard nothing when the reply ended, since its member's
  status never left `done`.

So the bridge makes such work a turn with `source: "agent"` and no
prompt (`docs/bridge-protocol.md`, "A turn of the agent's own"). It goes
through the same start and end as any turn: `turn.start`, `working`,
`turn.end`, `done`, the shepherd's status rule, the prompt mark. Where it
starts on the terminal, `(continues on its own)` stands in for the
prompt line, and `read` prints the same.

Where it starts is plain: the first update that says the agent is at
work. Where it ends is not: ACP has no such signal. The bridge takes two:

- a `usage_update` with a `cost`. Claude's adapter sends one at each
  model cycle's `result`, its own cycles included, and only there (the
  mid-stream ones carry no cost). That ends a Claude turn of its own at
  once.
- for an agent that sends none, 30 s with no update, no tool call of the
  turn open and no permission request open. Long enough that the wait
  for a model's next output after a tool does not end the turn; the cost
  is a `done` up to 30 s late, for agents that rarely do this at all.

Prompts and events wait for the turn, as they wait for any turn: one
turn at a time is what `wait`, the queue and the shepherd's batching rest
on. `cancel` ends it at once, `cancelled`, after sending `session/cancel`
(the adapter interrupts its own turn on a stop).

`lastAgentText`, where a shepherd's `done` and the A2A daemon get a
reply, now reads the last turn that ended rather than the latest one: a
turn of the agent's own can start between hearing of an end and fetching
its reply. It still cannot tell two turns apart that both ended before
the fetch; a reply of the agent's own comes seconds after its trigger at
the earliest (a background task's run), and a fetch takes milliseconds.

Not done:

- The JetBrains AIR extension of claude-agent-acp announces each of its
  own turns as a task (`async_task_spawned`, `taskType: "turn"`, and
  `async_task_state_update` at its end). Rejected: a client gets it only
  by declaring itself AIR in `clientCapabilities._meta`, which turns on
  other AIR-only behaviour in the adapter; the updates are not ACP, so
  the SDK's schema drops them before the bridge sees them; and no other
  agent has them.
- Showing the text without a turn (a redraw of the prompt mark once the
  text stops) fixed the terminal only: the status and the shepherd stayed
  blind. Flushing after every chunk was worse: a reply in a burst of 53
  chunks would print one fragment per line.
- Ending on silence alone: a model that thinks for a while after a tool
  would end its turn early and start a second one, so a shepherd would
  get two `done` events for one reply.

Risk: an adapter that sends text, a thought or a plan just after it
answered a prompt opens a turn of the agent's own that, without a usage
with a cost after it, only the 30 s of quiet ends: `working` that long
for nothing. Claude's adapter sends its usage with a cost before its
answer, so it was not seen.

Open: the A2A daemon maps its tasks to turns it started; a turn of the
agent's own in one of its children was not checked there.

## Decisions

- TypeScript, Node >= 22.4, pnpm, ESM, one bundled `dist/herdr-swarm.js`.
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
- Phase 4 shepherd: the router is the bridge itself, fed by `hc events`;
  no runaway caps, by the user's decision.
- 2026-11-10, the owner's call: there is a `keys` tool, and a shepherd
  answers a TUI member's dialogs itself when they are within its goal.
  This reverses the builder's earlier default (no key-pressing tool,
  every TUI dialog escalated to the person), which left a shepherd stuck
  on the first "trust this folder" dialog of every TUI member. The tool
  is limited to the caller's own swarm and refuses bridges; what is
  outside the goal is still escalated.
- 2026-11-11: an agent's model and effort are ACP session config
  options, found by category (`model`, `thought_level`) because the
  option id differs per agent. A value the agent does not offer at the
  start leaves it on its default with a warning instead of failing the
  spawn. What each agent offers is cached per agent under
  `~/.herdr/swarm/agents/`, as a hint for callers, never as a gate. TUI
  agents and A2A remotes have no model option here.
- 2026-11-12: a shepherd adopts terminals on other machines. The owner
  asked for it on 2026-11-10 ("properly would be nice") and it waited for
  a second machine to test on. The label there is `<me>@<origin>`, so it
  cannot be mistaken for a shepherd of that machine.
- 2026-11-12 (#28): an MCP server's `instructions` are not a channel to
  rely on (cut by one client, hidden by two). They are short, the whole
  text is the `guide` tool, and a shepherd's rules are put at the head
  of its first prompt by the bridge.
- 2026-11-12 (#19 step 2): `answer_menu` ports shepherd's menu answerer
  as a tool beside `keys`, for every agent and with its scope. Golden
  mode (answering or advancing without an agent turn) is not part of it:
  that waits on the open question in #19.
- 2026-11-12 (#19 step 1): `--gsd` wires the GSD rules into a shepherd
  as suggestions: a TUI member's `done` carries `next`, the stall guard
  and the rate limits (6 per repo, 20 per shepherd, per hour) hold a
  member under "Needs you" and give no command. Nothing is typed into a
  member without an agent turn, and a member's next turn after an
  advance suggestion counts as the advance, whoever typed it. Decided
  after the live run (see "GSD suggestions"): suggestions stay the model,
  `--gsd` stays a shepherd flag, `hello` does not report it. The agent
  advances with `command`, which types untagged and probes the input
  box, since a wrapped `/clear` never runs.
- 2026-11-22: `spawn --template` runs a role template on any agent
  (see "Roles as hc templates"), for Shepherd's Runs window
  (christmas-island/shepherd `docs/RUNS.md`, R6), where a run is
  template plus agent plus task. It lives in the swarm rather than in
  each caller, so every caller (the CLI now, and MCP or A2A if they take
  it up) reads the template and frames it the same way. The caller's
  flags win, because the person picking an agent in a run sheet is
  choosing over the template's defaults.
- 2026-12-07: work an agent does with no prompt (Claude Code going on
  when a background task ends) is a turn of its own, `source: "agent"`,
  ended by a `usage_update` with a cost or by 30 s of quiet (see "A turn
  of the agent's own"). Chosen over the AIR task extension, which is
  Claude-only, not ACP, and dropped by the SDK, and over a terminal-only
  redraw, which left the status `done` and a shepherd unaware.
- 2026-12-03: the `acp` pane reaches a bridge on another machine through
  `herdr-swarm tunnel`, one ssh `-W` stream per connection (see "Remote
  machines"). The spawn dialog opened from a space on another machine
  used to end in the placeholder error "remote spaces: phase 3": phase 3
  taught the library to drive a remote bridge with one `hc exec` per
  call, which cannot carry the pane's stream. ssh rather than hc because
  hc forwards no ports (0.1.23 still does not), and ssh is how hc
  reaches the machine anyway, so nothing new has to be set up or
  trusted; the price is that a `--via` machine has no pane. The tunnel
  is a terminal of its own, not a part of the pane, because a mod can
  open a socket but cannot run a process that stays; its labels are not
  the bridge's, so the board and the console do not list it. Review of
  the same change added: the tunnel gives up after three connections ssh
  failed (it used to stay up, so the pane reconnected for ever without
  ssh's reason); it removes its labels when it ends and the pane kills
  only a tunnel it started (a tunnel run by hand in a shell left a
  labelled shell, which a later pane adopted or killed); the mods refuse
  a machine without a tunnel before the agent starts; 8 connections at
  most.
- Phase 4 defaults the builder chose; the user has not confirmed them:
  - Kill interrupts and releases adopted members instead of killing them,
    because they are terminals the person started. The alternative is to
    kill them too.
  - Children a shepherd spawns default to `parent` permissions (the user
    accepted this default).
  - After Stop the shepherd reports `idle` with the message `stopped`.


## Native history recovery

The registry remains the source of the agent command and environment.
`sessions` opens a short-lived ACP connection, negotiates capabilities, and
requests one `session/list` page without creating a session. A loaded bridge
uses the selected session's ID and cwd with `session/load`, supplies its MCP
servers, and buffers historical updates until its new snapshot is ready.
An unsupported or failed load is not retried as session creation. The
existing live bridge's label and a local per-session lock prevent duplicate
Swarm resumes. Outside clients are not covered. The new-agent dialog filters
and pages native session metadata and passes the selected cwd and additional
roots; it does not read agent-specific history files. See the bridge protocol
for the snapshot notification and README for limitations.
