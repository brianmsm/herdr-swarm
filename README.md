# herdr-swarm

Spawn, control and shut down coding agents inside [Herdr](https://superlogical.com/rex).
Each agent runs under an ACP (Agent Client Protocol) adapter in its own
herdr-core terminal. A small bridge process, `herdr-swarm run`, is the ACP
client: it spawns the adapter over stdio, reads prompts from its PTY, prints
the transcript, reports OSC 7501 status and serves a local control socket
for the Herdr `acp` mod and `herdr-swarm ctl`.

Design: [docs/design.md](docs/design.md). Socket protocol:
[docs/bridge-protocol.md](docs/bridge-protocol.md).

## Install

Requires Node 22 or newer, pnpm, and `hc` (herdr-core) on `PATH`.

```sh
pnpm install
script/install
```

This builds `dist/herdr-swarm.js`, installs a wrapper at
`~/.local/bin/herdr-swarm` that runs it with the node binary found at
install time, copies every mod in `mods/` into
`~/.config/herdr-app/mods/`, and copies the role templates in `templates/`
that are not yet in `~/.config/herdr-core/templates/`. The wrapper pins node because hc starts
programs with the login-session environment, which has no version-manager
shims on `PATH`; re-run `script/install` after switching node versions or
editing a mod (Herdr does not hot-reload a symlinked mod folder).

Install the adapter for each agent you want to run:

```sh
npm install -g @agentclientprotocol/claude-agent-acp   # Claude Code
npm install -g @agentclientprotocol/codex-acp          # Codex
npm install -g @google/gemini-cli                      # Gemini CLI
```

`herdr-swarm agents` shows which adapters are found on `PATH`.

## Herdr mods

- `mods/acp`: the agent pane. Header with status, mode picker, Cancel and
  Close; the transcript (markdown, collapsed thoughts, plan, tool cards with
  diffs, permission cards in `parent` mode); slash commands; the prompt
  input. Props: `{ terminal: "t9" }` attaches to a running bridge;
  `{ spawn: { agent, task?, permissions?, cwd? } }` starts one in the
  pane's own tab. From a shell:

  ```sh
  herdr-app do tab.new --name "fix login" --mod acp \
    --props '{"spawn":{"agent":"claude-acp","task":"look at the login bug"}}'
  ```

- `mods/acp-new`: the spawn dialog (agent, task, permissions, folder).
  Open it with `herdr-app do mod.open --name acp-new`, or bind a key.
- `mods/swarm`: the swarm board, a sidebar (`place: right`) built on
  Herdr's live `terminals()`: the swarm as a tree (bridges, their
  sub-agents, template runs), counts by status, and per row Open (an
  `acp` tab attached to the bridge), Prompt, Cancel and Kill; a "show
  finished" toggle lists ended terminals. Herdr docks a new sidebar mod
  into the shown layout the first time it sees the folder; until then,
  `herdr-app do pane.split --direction right --mod swarm` opens it.
  Suggested key: `"mod:swarm": { "ctrl-n": "swarm.new" }` (opens the
  spawn dialog).
- Suggested keys for `keys.json` (not installed for you):
  `"mod:acp": { "cmd-.": "acp.cancel", "cmd-shift-w": "acp.close", "cmd-l": "acp.focus" }`.
- `tools/mock-bridge.mjs` speaks the bridge protocol without an agent, for
  mod development; the dialog offers it as agent `mock`.

The transcript shows the newest turn first: Herdr has no API to scroll a
container from code yet.

## Commands

### `herdr-swarm run <agent> [options]`

The bridge. Normally started by `spawn` or by the Herdr mod, inside a
herdr-core terminal.

| Option                         | Meaning                                                   |
| ------------------------------ | --------------------------------------------------------- |
| `--cwd DIR`                    | Session working directory (default: current directory)    |
| `--permissions bypass\|parent` | Permission policy, see below (default `bypass`)           |
| `--task TEXT`                  | Queue `TEXT` as the first prompt                          |
| `--mode ID`                    | Switch the agent to this session mode after `session/new` |
| `--name NAME`                  | A display name, recorded by the caller                    |
| `--no-swarm-tools`             | Do not inject the `herdr-swarm` MCP server (see below)    |

Inside the terminal, every non-empty line typed on stdin (or sent with
`hc send`) is a prompt; a bracketed paste, such as the template body hc
types, is one prompt whatever it contains. Agent text streams to stdout;
tool calls print as `[kind] title (status)`; each turn ends with
`-- <stopReason> --`.

The bridge listens on `127.0.0.1:<random port>` and writes the port to the
`herdr.swarm.port` label on its terminal, plus `herdr.swarm=acp`,
`herdr.swarm.agent`, `herdr.swarm.permissions` and `herdr.swarm.session`.
The auth token is in `~/.herdr/swarm/<terminal>.token` (`<pid>.token`
outside hc), mode 0600. It is removed on every exit except SIGKILL.

### `herdr-swarm agents [--json]`

List the registry: name, whether the command is installed, the command
line and the install hint or bypass mode.

### `herdr-swarm ctl <terminal|port> <method> [json-params] [--wait]`

Send one request to a bridge and print the JSON result. The terminal is an
hc address such as `t7`; the port is looked up from its labels and the
token from the token file. With a bare port, pass `--token`, set
`HERDR_SWARM_TOKEN`, or let it try every token file. `--wait` on `prompt`
waits for the matching `turn.end`
and prints it.

```sh
herdr-swarm ctl t7 state
herdr-swarm ctl t7 prompt '{"text":"run the tests"}' --wait
herdr-swarm ctl t7 answer_permission '{"requestId":"1","optionId":"allow"}'
herdr-swarm ctl t7 set_mode '{"modeId":"plan"}'
herdr-swarm ctl t7 cancel
herdr-swarm ctl t7 close
```

Methods: `state`, `prompt`, `cancel`, `answer_permission`, `set_mode`,
`close`, `kill`.

### `herdr-swarm spawn <agent> [options]`

Start a bridge in a new herdr-core terminal with `hc run --bg --json` and
print hc's JSON (the new terminal address).

| Option                   | Meaning                                        |
| ------------------------ | ---------------------------------------------- |
| `--task TEXT`            | First prompt                                   |
| `--cwd DIR`              | Working directory                              |
| `--permissions MODE`     | `bypass` or `parent`                           |
| `--space ID`, `--tab ID` | Herdr labels so the window adopts the terminal |
| `--on MACHINE`           | Run on another hc machine                      |
| `--name NAME`            | hc terminal name                               |

### `herdr-swarm ls [--json] [--all]`

The swarm as seen from this terminal: bridges, template runs and anything
started under them or under you, parents before children and indented by
depth. Columns: terminal, agent, name, status, permissions, cwd. `--all`
includes finished terminals; `--json` prints the member records.

```
t12    claude-acp  -         working  bypass  /Users/me/app
  t14  claude-acp  reviewer  done     parent  /Users/me/app
```

### `herdr-swarm mcp`

The swarm tools server on stdio (see below). The bridge starts it for
every session; run it by hand only to debug it.

## Permissions

There is no human in the loop. `--permissions` picks what happens when the
agent asks for permission:

- `bypass` (default): answer `allow_always` when offered, else `allow_once`.
  At session start the bridge switches the agent to its own bypass mode
  when the registry names one (`bypassPermissions` for Claude,
  `agent-full-access` for Codex).
- `parent`: hold the request, report `state=blocked:kind=permission` and
  notify socket clients with `permission.request`. Something must answer
  with `answer_permission` (the parent agent, the mod, or `ctl`). Use it
  when the agent works somewhere destructive.

## Swarm tools

Every session the bridge starts gets a stdio MCP server, `herdr-swarm mcp`,
through `session/new.mcpServers`, so the agent can run other agents as
sub-agents. Claude Code and Codex see the tools as
`mcp__herdr-swarm__<tool>`; in their bypass modes they run without a
permission prompt. The server's instructions tell the agent its own
terminal, the workflow, the installed agents and the templates.

| Tool                | Input                                                                                           | Result                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `spawn`             | `agent` or `template`, `task?`, `name?`, `cwd?`, `permissions?`, `show?`, `notify?`, `outlive?` | `{terminal, agent, name, parent, cwd, permissions}`; returns at once                     |
| `prompt`            | `terminal`, `text`                                                                              | `{turn}` (bridge) or hc's `{started, status, turn}`                                      |
| `wait`              | `terminal` or `terminals[]`, `timeoutSeconds?` (default 600, capped; see below)                 | `{settled, reason, status, stopReason, turn, reply, pendingPermissions, exit}`           |
| `read`              | `terminal`, `turns?` (default 1), `maxChars?` (default 16000)                                   | `{terminal, text}`: the last turns (bridge) or the screen (`hc read`)                    |
| `cancel`            | `terminal`                                                                                      | `null`                                                                                   |
| `kill`              | `terminal`, `graceful?` (default true)                                                          | `null`                                                                                   |
| `list`              | `all?`                                                                                          | `{terminals: [{terminal, agent, name, parent, status, permissions, cwd, state, depth}]}` |
| `answer_permission` | `terminal`, `requestId`, `optionId`                                                             | `null`                                                                                   |

`spawn` starts `hc run --bg --json --no-notify` from the agent's own
terminal (`HC_TERMINAL_ID`), so children get it as `parent` and end with it
unless `outlive` is set; `--no-notify` keeps hc from typing exit notes into
the parent PTY, which the bridge would run as prompts. With `agent` it
returns once the child's bridge accepts prompts; with `template` once hc
has typed the first message. A target labelled `herdr.swarm=acp` is driven
over its socket; any other terminal through `hc send`, `hc wait`, `hc read`,
`hc interrupt` and `hc kill`, so a template that starts a plain TUI agent
works too. `wait` settles with `reason` `turn_end` (nothing running or
queued after a turn), `idle` (never prompted), `permission` (parent mode;
answer with `answer_permission`), `error`, `exit`, `message` (an
hc-driven target: some terminal sent a message to the caller's own
terminal; `from` names it), or `timeout` (`settled: false`; call again). With several terminals it returns when the
first settles and reports the others' last known state. `reply` is the
last turn's agent text, capped at 8000 characters. `show: true` copies the
parent's `herdr.space` label so Herdr opens a tab for the child.

Codex passes an MCP child only an allow-list of variables, so the bridge
sends the server `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `PATH`
(with node's directory), `HOME`, `HERDR_SWARM_CONFIG` and `XDG_CONFIG_HOME`
when set, plus `HERDR_SWARM_PARENT_PORT`, the port of the bridge that
started the session, and `HERDR_SWARM_TOOL_TIMEOUT` when the agent's
registry entry has `mcpToolTimeout`: the seconds the agent gives one tool
call. The server then clamps every `wait` to 10 s under that (at least
5 s) and says so in the tool description, so the agent gets
`settled: false` to act on rather than a timeout error. Codex allows 60 s
by default, and the built-in `codex-acp` entry sets it. Switch the tools
off per run with `--no-swarm-tools`,
per agent with `"mcp": false` in the registry, or everywhere with
`HERDR_SWARM_NO_MCP=1`.

## Templates

A role is a herdr-core template, `~/.config/herdr-core/templates/<name>.md`:
frontmatter `name`, `description`, `command`; the body is the role prompt.
`hc run <name> "<task>"`, or the `spawn` tool with `template`, starts the
command and, once it reports status, types the body plus the task as the
first message in one bracketed paste. `templates/` ships `reviewer`
(read-only findings as `file:line`), `implementer` (make the change, run
the tests, report) and `researcher` (answer from code and docs, no edits),
each running `herdr-swarm run claude-acp`; `script/install` copies the
ones you do not have yet.

## Registry

Built-in agents: `claude-acp`, `codex-acp`, `gemini`. Override or add
entries in `~/.config/herdr-swarm/agents.json` (or the file named by
`HERDR_SWARM_CONFIG`; `XDG_CONFIG_HOME` is honoured). Fields merge over the
built-in entry; `null` removes a field.

```json
{
  "agents": {
    "claude-acp": { "env": { "CLAUDE_AGENT_LOGS": "/tmp/claude-acp" } },
    "mine": {
      "command": "/opt/my-agent/bin/acp",
      "args": ["--stdio"],
      "env": { "MY_AGENT_MODEL": "large" },
      "bypassMode": "full-access",
      "install": "see https://example.com"
    }
  }
}
```

Entry fields: `command`, `args`, `env`, `package`, `install`, `bypassMode`,
`mcp` (`false` keeps the swarm tools out of that agent's sessions),
`mcpToolTimeout` (seconds the agent lets one MCP tool call run; the swarm
`wait` then returns `settled: false` before it, as with the built-in
`codex-acp` entry's 60).

## Development

```sh
script/build    # bundle to dist/herdr-swarm.js
script/test     # vitest
script/lint     # tsc, eslint, prettier
```

Tests drive the bridge from source with the scripted agent in
`test/fake-agent.ts`. Node runs the `.ts` sources directly, so keep the
code free of non-erasable TypeScript syntax.
