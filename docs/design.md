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
                answer_permission, delegate (A2A)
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
   (`claude-agent-acp`), Codex (`codex-acp`), Gemini CLI.
2. **Interlink**: `herdr-swarm mcp`; swarm board mod; roles as hc
   templates in `~/.config/herdr-core/templates`.
3. **Bridge out**: `herdr-swarm a2a` server and client; remote machines
   (bridges run there under `hc run --on`; the daemon proxies their ports).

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
