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
install time, and copies every mod in `mods/` into
`~/.config/herdr-app/mods/`. The wrapper pins node because hc starts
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
`mcp` (`false` keeps the swarm tools out of that agent's sessions).

## Development

```sh
script/build    # bundle to dist/herdr-swarm.js
script/test     # vitest
script/lint     # tsc, eslint, prettier
```

Tests drive the bridge from source with the scripted agent in
`test/fake-agent.ts`. Node runs the `.ts` sources directly, so keep the
code free of non-erasable TypeScript syntax.
