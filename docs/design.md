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

## Decisions

- TypeScript, Node >= 22, pnpm, ESM, one bundled `dist/herdr-swarm.js`.
- Repo `shakefu/herdr-swarm`; binary installed to `~/.local/bin`; the mod
  installed to `~/.config/herdr-app/mods/acp`.
- MIT license.
- Agent registry: built-in table plus `~/.config/herdr-swarm/agents.json`.
