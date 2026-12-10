# herdr-swarm

herdr-swarm runs coding agents inside [Herdr](https://herdr.dev) and lets
them run each other. Each agent (Claude Code, Codex, Antigravity CLI) runs
under its ACP adapter in its own herdr-core terminal, so it stays alive,
shows up in the Herdr window, and can be driven from a shell, from another
agent, or from another machine.

Three things come out of that:

- A pane for each agent in Herdr: streaming transcript, tool cards with
  diffs, permission prompts, slash commands, and a board that shows the
  whole swarm as a tree.
- Tools for the agents themselves. Every agent gets an MCP server with
  `spawn`, `prompt`, `wait`, `read`, `cancel` and `kill`, so Claude in one
  terminal can start a reviewer in another, wait for it, and read the
  answer. A spawn can land on another hc machine.
- A2A in both directions. `herdr-swarm a2a` serves the swarm to agents
  outside Herdr, one card per role, and lets agents inside delegate tasks
  to remote A2A agents.

Design: [docs/design.md](docs/design.md). Socket protocol:
[docs/bridge-protocol.md](docs/bridge-protocol.md).

## Quick start

You need Node 22.4 or newer, pnpm, `hc` (herdr-core) on `PATH`, Herdr for
the panes, and at least one agent adapter:

```sh
npm install -g @agentclientprotocol/claude-agent-acp   # Claude Code
npm install -g @agentclientprotocol/codex-acp          # Codex
curl -fsSL https://antigravity.google/cli/install.sh | bash   # Antigravity CLI (agy)
npm install -g opencode-ai                            # OpenCode
curl -fsSL https://mimo.xiaomi.com/install | bash     # MiMo Code (mimo)
npm install -g openclaw                               # OpenClaw (needs its Gateway running)
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash   # Hermes Agent
curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash         # Kimi Code CLI (kimi; see Install)

pnpm install
script/install
herdr-swarm agents          # which adapters were found
```

Start an agent in a new terminal with a first task. The command prints
hc's JSON with the terminal address, `t7` here:

```sh
herdr-swarm spawn claude-acp --task "look at the login bug"
```

`herdr-swarm spawn` defaults to `--permissions bypass`: the agent's permission requests
are answered for you, with no prompt. To approve each request yourself in
the pane or with `answer_permission`, use the `parent` alternative instead:

```sh
herdr-swarm spawn claude-acp --permissions parent --task "look at the login bug"
```

Talk to it from any shell, and watch it in the Swarm board on the right
of the Herdr window:

```sh
herdr-swarm prompt t7 "run the tests"
herdr-swarm wait t7
herdr-swarm read t7 --agent
herdr-swarm ls
```

To work with it in a pane, attach the `acp` mod to the terminal, or let
the mod start the agent itself:

```sh
herdr-app do tab.new --name "fix login" --mod acp --props '{"terminal":"t7"}'
herdr-app do tab.new --name "fix login" --mod acp \
  --props '{"spawn":{"agent":"claude-acp","task":"look at the login bug"}}'
```

The agent can do all of this too. Ask it to "spawn a reviewer for this
diff and report its findings" and it uses the `spawn`, `wait` and `read`
tools described under Swarm tools.

An agent on another machine gets a pane the same way, with the machine's
address as the terminal. This opens `lab/t7` through a tunnel the pane
starts here (see [Machines](#machines)):

```sh
herdr-app do tab.new --name "lab agent" --mod acp --props '{"terminal":"lab/t7"}'
```

Config files, with placeholder values, are in [examples/](examples/).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

## How it works

One bridge per agent. `herdr-swarm run <agent>` is the ACP client. It:

- spawns the adapter over stdio and opens one ACP session;
- reads prompts from its PTY: every non-empty line typed on stdin or sent
  with `hc send` is a prompt, and a bracketed paste, such as the template
  body hc types, is one prompt whatever it contains;
- prints the transcript to stdout: agent text streams as it comes, tool
  calls print as `[kind] title (status)`, and each turn ends with
  `-- <stopReason> --`. In a terminal the agent's markdown is styled
  (bold, code, headings, links you can open) and wrapped at word
  boundaries, and an idle agent shows a `❯` prompt mark;
  `HERDR_SWARM_PLAIN=1` or `NO_COLOR` keeps the plain text;
- reports its status with OSC 7501, which is how hc and Herdr know the
  agent is working, done, or blocked on a permission;
- serves a control socket on `127.0.0.1:<random port>` and writes the port
  to the `herdr.swarm.port` label on its terminal, with `herdr.swarm=acp`,
  `herdr.swarm.agent`, `herdr.swarm.permissions` and
  `herdr.swarm.session`. The auth token is in
  `~/.herdr/swarm/<terminal>.token` (`<pid>.token` outside hc), mode 0600,
  removed on every exit except SIGKILL;
- starts `herdr-swarm mcp` for the session, so the agent has the swarm
  tools.

Everything else is a client of that socket: the Herdr mods, `herdr-swarm
ctl`, the swarm library behind `ls`, `prompt`, `wait` and the MCP tools.
A terminal that is not a bridge, such as a template running a plain TUI
agent, is driven through hc instead (`hc send`, `hc wait`, `hc read`,
`hc interrupt`, `hc kill`). A bridge on another machine is driven by
running the same commands there with `hc exec --on` (see Machines).

## Install

`script/install` builds `dist/herdr-swarm.js`, installs a wrapper at
`~/.local/bin/herdr-swarm` that runs it with the node binary found at
install time, records the repo's path in `~/.herdr/swarm/repo` (the mock
agent runs from the repo), copies every mod in `mods/` into
`~/.config/herdr-app/mods/`,
copies the role templates in `templates/` that are not yet in
`~/.config/herdr-core/templates/` or are there unedited, docks the Swarm board (see Herdr
mods), and sets `crossSessionInbound` to `"accept"` in Claude Code's
`~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`).
`script/install-remote <machine>` does the same on an hc machine, apart
from the Claude Code setting (see Machines).

The Claude Code setting lets your other Claude sessions message the ones
here with `SendMessage`, swarm agents included. claude-acp loads that file
and, under the default `--permissions bypass`, runs in
`bypassPermissions`. With the setting unset, Claude Code holds a message
from a session that prompts for permissions to one that bypasses them
until someone approves it there, and nobody watches a swarm agent's
prompt. `script/install` writes it only while it is unset, so a `"hold"`
or `"refuse"` you chose stays. It leaves a file that is not valid JSON
alone and says so.

The wrapper pins node because hc starts programs with the login-session
environment, which has no version-manager shims on `PATH`. A bridge adds
that node's directory to the end of the `PATH` its agent gets, or to the
front when the `node` found earlier on `PATH` cannot start in the agent's
folder (`node --version` fails or takes over 5 seconds, as a Homebrew node
does after an upgrade removed a library it links): the adapters are `#!/usr/bin/env node` scripts. Run
`script/install` again after switching node versions or editing a mod;
Herdr does not hot-reload a symlinked mod folder.

Antigravity CLI (`agy`, 1.5.0 or later) speaks ACP itself: the registry
runs `agy acp`. Log in once with `agy acp --login`. It prints a URL to open
on any device and takes the code you paste back. With no browser at all,
set `GEMINI_API_KEY` and write `{"modelProvider":"gemini"}` to
`~/.gemini/antigravity-cli/settings.json`. Antigravity's FAQ does not
support `agy` inside a third-party coding agent under consumer plans.

OpenCode (`opencode`, 1.17 or later) speaks ACP itself: the registry runs
`opencode acp`. Log in once with `opencode auth login`; any provider it
knows works, coding plans included (Z.AI, Kimi, MiMo and others). The
pane's model chip lists every model of every provider you are logged in
to, plus OpenCode's own free ones, as `provider/model` ids. An effort chip
appears only while the current model has reasoning variants (GLM-5.3:
`low`, `high`, `max`, `default`); the record it writes at session start
is taken on its default model and so lists no effort. OpenCode reports
no session modes: its agents (`build`, `plan`, your own) are its `mode`
config option, set with `herdr-swarm config <terminal> mode plan`, and
none of them is a bypass, so in `--bypass` the bridge answers its
permission requests. What it asks about is set by its own `permission`
config.

MiMo Code (`mimo`, 0.1.17 or later), Xiaomi's OpenCode fork, speaks ACP
itself: the registry runs `mimo acp`. Install it with
`curl -fsSL https://mimo.xiaomi.com/install | bash` (it lands in
`~/.mimocode/bin` and adds that to `PATH` in your shell config; with
`--no-modify-path`, link it into `~/.local/bin` yourself) and log in once with
`mimo auth login`; a Token Plan key is regional, so pick the provider of
your region. The pane's model chip lists every model of every provider
it knows, named `<provider>/<model>` (`xiaomi-token-plan-sgp/mimo-v2.6-flash`);
it has no effort option. Its mode picker holds its agents (`build`,
`plan`), neither a bypass, so in `--bypass` the bridge answers its
permission requests. It reaches the swarm tools through its
`mcp_tool_search` and `mcp_tool_use` tools, so a transcript shows those
two names around each swarm call.

OpenClaw (`openclaw`, 2026.11.6 or later) has an ACP bridge of its own:
the registry runs `openclaw acp`, which relays every session to the
OpenClaw Gateway. Set it up and start that first (`openclaw onboard`,
then `openclaw gateway`); `openclaw acp` reads the Gateway's address and
token from `~/.openclaw/openclaw.json`. It refuses any session that is handed an
MCP server, so its entry has `mcp: false`: an OpenClaw member gets no
swarm tools and can take tasks but not spawn or message other agents.
`openclaw acp` passes the session's folder to the Gateway's agent as a
`[Working directory: …]` line at the top of each prompt. The
model is the Gateway agent's own, so there is no model chip; the effort
chip sets its thought level (`off`, `minimal`, `low`, `medium`, `high`,
`adaptive`). Its modes are those same thought levels, none a bypass, so in
`--bypass` the bridge answers its permission requests. OpenClaw needs
Node 24.16 or later, but not 25 (26.1 and later are fine), first on
`PATH`: `openclaw` starts with `#!/usr/bin/env node`, not with the node
that runs herdr-swarm (unless the first `node` on `PATH` cannot start; see
Install).

Hermes Agent (`hermes`, 0.19 or later, from Nous Research) speaks ACP
itself: the registry runs `hermes acp`. Its installer puts `hermes` in
`~/.local/bin`; pick a provider and model once with `hermes model` (or
`hermes acp --setup`), and `hermes acp --check` checks the ACP setup. If
you install it from PyPI instead, install `hermes-agent[acp,mcp]`: without
the `mcp` extra Hermes drops the swarm tools without a word. The swarm
tools appear to it as `mcp__herdr_swarm__<tool>`. A new session starts on
the model in its own config. It lists its models as ACP session models
(`provider:model` ids such as `zai:glm-5.4`), which the bridge shows as
the `model` option, so `--model zai:glm-5.4` (or just `glm-5.4`) picks
another for that session. Its modes (`default`,
`accept_edits`, `dont_ask`) only govern file edits, so none is a bypass,
and in `--bypass` the bridge answers its permission requests. Hermes
denies a permission request nobody answers within 60 seconds, which
matters under `--permissions parent`.

Kimi Code CLI (`kimi`, 2.8.0 or later, from Moonshot AI) speaks ACP
itself: the registry runs `kimi acp`. Install the standalone binary with
`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash` (it lands in
`~/.kimi-code/bin` and adds that to `PATH` in your shell config; under hc's
login-session `PATH`, link `~/.kimi-code/bin/kimi` into `~/.local/bin/kimi`
or set an absolute `command` in `agents.json`) or via npm with
`npm install -g @moonshot-ai/kimi-code` (requires Node 22.19 or later), and
log in once with `kimi login` (or `kimi acp --login`). The pane's model chip
lists every configured model (`kimi-code/k3.1-pro`,
`kimi-code/k3.1-pro-highspeed`, `kimi-code/k3`, etc.), and the effort chip
sets `thinking` (per-model values, e.g. `low`, `high`, `max` on `k3.1-pro`).
Its `yolo` mode auto-approves tool calls, so in `--bypass` the bridge
switches to `yolo` at session start; in `--permissions parent` it stays in
`default` and sends permission requests. The swarm tools appear as
`mcp__herdr-swarm__<tool>`, with a 60 s default tool-call timeout
(`tool_timeout_ms` / `KIMI_MCP_TOOL_TIMEOUT_MS`).

### Coding plans through OpenCode

A Z.AI GLM Coding Plan or a Xiaomi MiMo Token Plan is an OpenCode
provider of its own, apart from the vendor's pay-as-you-go one, and the
provider in the model id is what a session bills:

| Plan                   | Provider id                                                              | Pay-as-you-go | Example                                                              |
| ---------------------- | ------------------------------------------------------------------------ | ------------- | -------------------------------------------------------------------- |
| Z.AI GLM Coding Plan   | `zai-coding-plan`                                                        | `zai`         | `herdr-swarm run opencode --model zai-coding-plan/glm-5.3-flash`       |
| Xiaomi MiMo Token Plan | `xiaomi-token-plan-sgp` (Singapore), `-ams` (Europe), `-cn` (China)      | `xiaomi`      | `herdr-swarm run opencode --model xiaomi-token-plan-sgp/mimo-v2.6-flash` |

Log in once with `opencode auth login`: pick the plan's provider (Z.AI
Coding Plan; for Xiaomi, the region of the Base URL on your Token Plan
page) and paste the plan's API key; there is no OAuth. Then
`opencode models <provider>` lists the plan's models (Z.AI: `glm-5.3`,
`glm-5.3-flash`, `glm-5.3-highspeed`; Xiaomi: `mimo-v2.6-pro`,
`mimo-v2.6-flash` and the `mimo-v2.5-tts` models), and so do the pane's
model chip, the spawn dialog and the `guide` tool, by the same ids. A
provider you are not logged in to is not listed anywhere.

Telling the plan from pay-as-you-go: OpenCode names every model after
its provider, so the chip reads `Z.AI Coding Plan/GLM-5.3-Flash` on the
plan and `Z.AI/GLM-5.3-Flash` on pay-as-you-go (`Xiaomi Token Plan
(Singapore)/MiMo-V2.6-Flash` against `Xiaomi/MiMo-V2.6-Flash`). The chip
cuts a long name at its end, so the provider stays in view; hovering
shows the whole name, and `herdr-swarm config <terminal>` prints the id.

The vendors' terms: Z.AI limits the Coding Plan to its supported tools,
OpenCode among them, and may restrict the benefits used elsewhere.
Xiaomi limits the Token Plan's quota to coding tools, OpenCode among
them, and excludes automated scripts and custom application backends,
with suspension of the key for a breach. This bridge drives `opencode`
itself over ACP; whether a vendor counts that as its supported tool is
the vendor's call.

## Herdr mods

- `mods/acp`: the agent pane. Header with status, the agent's model and
  effort as chips (a click lists the values the agent offers; choosing one
  sets it; no chip when the agent has no such option), mode picker, Cancel
  and Close; the transcript (markdown, collapsed thoughts, plan, tool cards
  with diffs, permission cards in `parent` mode); slash commands; the
  prompt input. For a shepherd the header also has a `shepherd` badge and
  Console, which opens the shepherd mod for that terminal as a pane to
  the right; a turn started by the members' events is one collapsed line,
  "N swarm events" with each event's type and terminal, and a click
  shows the prompt the agent got. Props: `{ terminal: "t9" }` attaches to
  a running bridge;
  `{ spawn: { agent, task?, permissions?, cwd?, shepherd?, model?, effort? } }`
  starts one in the pane's own tab, with `--shepherd` when `shepherd` is
  true and `--model` and `--effort` when those are given. In a space on
  another machine the bridge starts on that machine, and the pane reaches
  it through `herdr-swarm tunnel`, which it starts in a terminal here
  (`{ terminal: "lab/t9" }` attaches the same way). That needs
  herdr-swarm on both machines and a machine hc reaches with ssh (see
  Machines): on any other machine the pane says why and starts no
  agent. Close and Restart end the tunnel the pane started; a tunnel it
  found running (another pane's, or one you started in a shell) is used
  and left alone.
- `mods/acp-new`: the spawn dialog (agent, model, effort, task,
  permissions, folder, and a Shepherd switch that starts the agent with
  `--shepherd`). A folder that is not there yet is created. Model and Effort list what the chosen agent offered at
  its last start and default to "agent default", which passes nothing;
  an agent that has not run here yet has no selectors, only a line saying
  they appear after its first run. The Model and Effort pickers have a
  filter box for searching long lists (such as OpenRouter's hundreds of
  models) by name, id, group or description; its × clears the filter,
  and Esc clears the filter, then closes the picker, then the dialog. Opened from a space on another
  machine, it lists that machine's agents and their records, the folder
  is a folder there (the field says "Folder on <machine>"), and the mock
  is not offered. For a machine hc reaches through a command (`--via`)
  it says that no pane can reach an agent there and Spawn is off. Open it with
  `herdr-app do mod.open --name acp-new`, or bind a key.
- `mods/swarm`: the swarm board, a side panel built on Herdr's live
  `terminals()`: the swarm as a tree (bridges, their sub-agents, template
  runs), counts by status, and per row Open (an `acp` tab attached to the
  bridge), Prompt, Cancel and Kill; a "show finished" toggle lists ended
  terminals. A shepherd's row carries a `shepherd` badge and Open
  shepherd (the shepherd mod attached to it, in a new tab); the terminals
  it adopted are listed under it, marked `adopted`, beside its children.
  A `herdr.swarm.shepherd` label that names no live shepherd is ignored.
  Herdr 0.1.14 ignores a mod's `place` for its shipped layouts,
  so `script/install` runs `script/dock-swarm` once: it clones the `main`
  layout to `main-swarm` with a 320 px Swarm panel on the right and shows
  it. `ctrl-shift-l` cycles layouts; delete
  `~/.config/herdr-app/layouts/main-swarm.json` to undo. In any layout,
  `herdr-app do pane.split --direction right --mod swarm` opens the board
  in the current tab.
- `mods/shepherd`: the console of one shepherd (`run --shepherd`). Header
  with status, a `gsd`, `golden` or `golden · triage` badge for a shepherd
  started with those flags (a golden one types into its members on its
  own), the shepherd's model and effort as chips (a click lists
  the values under the header; choosing one sets it, Esc closes the
  list), Adopt, Pause or Resume, Stop and Kill (a second click within 3 s
  confirms); the goal and your latest message; "Needs you":
  the shepherd's own permission requests, every blocked or failed member,
  every member a GSD cap holds (`held: <rule> · <reason>`, with `--gsd`)
  and every member whose task was not sent (it is likely showing a
  dialog), with Open (a peek at the terminal) and, for a bridge member, the
  permission's option buttons, answered on that member's bridge; the
  members, each with the terminals it started under it, Open (an `acp`
  tab for a bridge, a peek for a TUI agent) and Release for an adopted
  one; the event feed, newest first, where a click shows an event's reply;
  a prompt box. Adopt opens a popup of the running agents that are not
  members yet: type to filter, click to adopt; Enter adopts the only one
  listed as free, or the first match of what you typed. Kill without a
  connection is `hc kill`, and only on a terminal labelled a live
  shepherd. Props:
  `{ terminal: "t9" }` attaches to that shepherd; without props it shows
  the only live shepherd, a picker when there are several, or a Start
  shepherd button that opens the spawn dialog with its Shepherd switch
  on, and it stays with the shepherd it attached to until you press
  Switch. Open it with
  `herdr-app do pane.split --direction right --mod shepherd`, or for one
  shepherd in a tab of its own with
  `herdr-app do tab.new --mod shepherd --props '{"terminal":"t9"}'`; the
  `acp` pane's Console button and the board's Open shepherd do the same.
- Suggested keys for `keys.json` (not installed for you):
  `"mod:acp": { "cmd-.": "acp.cancel", "cmd-shift-w": "acp.close", "cmd-l": "acp.focus" }`,
  `"mod:swarm": { "ctrl-n": "swarm.new" }` (opens the spawn dialog) and
  `"mod:shepherd": { "cmd-l": "shepherd.focus", "cmd-shift-p": "shepherd.pause", "cmd-.": "shepherd.stop", "cmd-shift-k": "shepherd.kill" }`
  (`pause` resumes a paused shepherd; `kill` needs a second press within
  3 s; with several consoles shown, expect a command to act in each).
- `tools/mock-bridge.mjs` speaks the bridge protocol without an agent, for
  mod development; the dialog offers it as agent `mock`, run from the repo
  `script/install` recorded in `~/.herdr/swarm/repo`. With `--shepherd` it
  is a shepherd with three scripted members and one round of their events
  (`--loop` replays the round for as long as it runs):
  pick `mock` with the Shepherd switch on, or start it by hand in a Herdr
  tab:
  `hc run --bg --label herdr.space=<id> --label herdr.tab=<id> -- node tools/mock-bridge.mjs --shepherd`.
  Its members are not terminals, so nothing is started or interrupted.
  It offers a model, an effort and a mode like an agent, takes `--model`
  and `--effort`, answers `config.set` and records what it offers, so the
  chips and the dialog's selectors can be tried on it.

The transcript runs oldest to newest, keeping its end in view. For long
histories the pane draws at most 64 items at once; scroll near either end
with the wheel or trackpad to reveal earlier or later items automatically.
Scrolling back stops following new messages, so you can read while the
agent writes. **Latest ↓**, or sending a prompt, returns to the live tail.
This needs Herdr 0.1.16 or later.

Tool cards show a short title and status. Click to inspect the command,
text output or diff; **Copy full** copies the selected section. Very long
messages open in the same paged read-only editor. The display limits do
not change the retained bridge history.

In a local ACP chat, the **paperclip** opens the system file picker; dropping
files into the pane also stages them in the draft. Remove any staged file
before sending, or send only attachments. Supported images are sent as
native image blocks; other files are references to their original paths,
not copied uploads. The composer requires a bridge that advertises file
attachments. Local file selection is not offered for remote bridges.
In Linux local ACP chats, Ctrl+V also stages clipboard images or copied
file lists, without sending until you submit. Images have small previews
in the draft and in acknowledged messages in the same live bridge.
Click a thumbnail for a larger, bounded local preview; previews may differ
from the image after transport compression. Files use compact reference
cards. Preview data and acknowledged-turn metadata are kept separately
from the transcript and ACP payload, in a private bounded cache under
the Herdr app home. Atomic per-turn records survive view reloads and
reconnections to the same bridge. The cache expires after seven days
or when it reaches its size/count limits; removed draft previews are discarded.

On native session resume, the new bridge reconstructs attachment cards
from the actual historical ACP image and resource-link blocks (including
Codex ACP's historical inline image/file wrappers). It generates bounded
local raster copies after loading, without retaining media bytes in the
transcript or matching old turn numbers. The optional reconstruction
prepares at most 32 recent images within a 32 MiB input budget and a
20-second worker window; older or unavailable images keep their names.
If an adapter omits media, the existing text summary remains.
If preview generation is unavailable, the filename stays visible and the
attachment can still be sent. Text paste retains its usual
undo behavior. Wayland uses the system data-control protocol; X11 uses a
local socket reader. Wayland and optional PNG/JPEG reduction require
Node 26.1+ with experimental FFI and the system libraries
`libwayland-client` and `libgdk-pixbuf-2.0` respectively. If the main CLI
uses an older Node, set `HERDR_SWARM_CLIPBOARD_NODE` or put the absolute path
to a compatible Node executable in `$XDG_CONFIG_HOME/herdr-swarm/clipboard-node`
(default `~/.config/herdr-swarm/clipboard-node`). Without that runtime, the
file picker and ordinary text paste remain available. No clipboard program
is required. Temporary clipboard images are private, removed on send or
discard; abandoned files expire on a subsequent paste after 24 hours.

PNG/JPEG input up to 16 MiB can be reduced automatically to fit the 4 MiB
per-image and 8 MiB per-message budgets. Small images are kept unchanged;
oversized images preserve their aspect ratio, prefer PNG, and may use
JPEG or reduced resolution. Original files are never modified. Oversized
GIF/WebP are rejected rather than silently dropping animation.

The message box of the agent pane and of the shepherd console wraps and
grows with what you type, up to ten lines. Enter sends; Shift+Enter starts
a new line.

## Commands

### `herdr-swarm run <agent> [options]`

The bridge. Normally started by `spawn` or by the Herdr mod, inside a
herdr-core terminal. What it does is under How it works.

| Option                         | Meaning                                                   |
| ------------------------------ | --------------------------------------------------------- |
| `--cwd DIR`                    | Session working directory, which must exist (default: current directory) |
| `--permissions bypass\|parent` | Permission policy, see Permissions (default `bypass`)     |
| `--task TEXT`                  | Queue `TEXT` as the first prompt                          |
| `--model VALUE`                | Run on this model, see Model and effort                   |
| `--effort VALUE`               | Run at this effort, set after the model                   |
| `--mode ID`                    | Switch the agent to this session mode after `session/new` |
| `--name NAME`                  | A display name, recorded by the caller                    |
| `--no-swarm-tools`             | Do not inject the `herdr-swarm` MCP server                |
| `--shepherd`                   | Shepherd mode, see below                                  |
| `--gsd`                        | With `--shepherd`: GSD suggestions, see below             |
| `--golden`                     | With `--gsd`: act on them without the agent, see below    |
| `--triage SPEC`                | With `--golden`: a classifier that may veto, see below    |

With `--shepherd` the bridge watches its members: the terminals started
under it, plus those labelled `herdr.swarm.shepherd=<its address>`. What
happens to them (a member joined, left, finished a turn, is blocked,
failed or exited; a member whose first message hc could not send, because
it started behind a dialog, joins with `task="not sent"` and is reported
`ready` once it is at its prompt) is collected and run as one prompt, a `<swarm-events>`
block, whenever the agent is idle and no other prompt is queued; a
finished turn comes with the member's reply. The bridge labels its
terminal `herdr.swarm.role=shepherd` and reports `working`
(`waiting on N agents`) between its turns until its members are quiet, so
`wait` on a shepherd returns once the whole group is done. It needs a
herdr-core terminal, so start it with `spawn --shepherd` or `hc run`.

A person steers a shepherd with prompts, and holds it with three controls:

- Pause and resume (`ctl <shepherd> shepherd.pause`, `shepherd.resume`):
  while paused, events are collected and not delivered; resume runs them
  as one prompt. Prompts still run.
- Stop (`herdr-swarm stop <shepherd>`): pauses, cancels the shepherd's
  turn and queued prompts, drops the collected events and interrupts every
  member. Nothing is killed; the shepherd reports `idle` (`stopped`), and
  resume restarts delivery. Until then what the interrupted members
  report is held, so a prompt run meanwhile ends `working`
  (`waiting on N agents`).
- Kill (`herdr-swarm kill <shepherd>`, or `hc kill`): ends the shepherd.
  herdr-core ends its children and theirs with it. A member it adopted is
  not a child: the bridge interrupts it and removes its label on the way
  out, and it stays alive.

`herdr-swarm adopt <shepherd> <terminal>` makes a running terminal a
member by labelling it, and `release` lets it go. The shepherd's agent has
both as tools (see Swarm tools), and the `shepherd` template starts one:
`hc run --bg shepherd "<goal>"` (see Templates). The `shepherd` mod is
its console in Herdr (see Herdr mods). `docs/design.md` (phase 4) has the
design.

`--gsd` (only with `--shepherd`) adds the GSD rules: when a TUI member
(Claude Code or Codex) working in a GSD Core or GSD Path project finishes
a turn, its `done` event carries a `<next>` line, what the rules would
send it next (`action` advance, hold, inbox or triage, the `command`, and
a `clear` such as `/clear` to send first). It is a suggestion: nothing is
typed into the member unless the shepherd's agent decides to. Two
advances that changed nothing (a stall), or 6 advances an hour for one
repo or 20 for the shepherd, hold the member: it shows under "Needs you"
in the console and gets no suggestion to advance until a later turn is
free of the cap. Bridge members get no suggestions. `docs/design.md`
("GSD suggestions") has the details and what is not wired yet.

`--golden` (only with `--gsd`) drives the GSD golden path without a turn
of the shepherd's agent: the bridge advances a done member (`/clear`,
then the command), answers a blocked member's question menu as
`answer_menu` does, and replies "Go with the recommended option." to a
prose question that offers one. It stops for the never-auto areas, the
caps, another agent active on the same checkout, a checkout that changed
branch, and while the shepherd is paused. An event it handled reaches the
agent only as a note (`handled="..."`) with the next event that needs it;
everything else, such as a gate or a menu it stopped on, reaches the
agent as with `--gsd`. Stop halts it at once: no key goes in after a
Stop, not even the command after a `/clear` already sent.
`docs/design.md` ("Golden mode") has the details.

`--triage SPEC` (only with `--golden`) has a classifier look at each
menu and reply before golden mode gives it, and leaves one it calls
`prod_or_destructive` or `credentials` to the agent and you (rule
`golden-veto`). `fm:ondevice` and `fm:pcc` ask Shepherd.app's Foundation
Models service (the app must be running), `cmd:<argv>` any program that
reads the prompt on stdin and prints `{"class", "confidence",
"rationale"}`, and `a>b` tries `a`, then `b`. A backend that fails, or
does not answer within 30 s, vetoes nothing; the never-auto words still
apply. `cmd:` splits its argv on spaces, with no quoting: for an
argument that holds a space, point it at a wrapper script.

What `--triage` sends to the backend, for each menu or reply: the
question, the last 30 lines of the member's screen above its input box,
the name of the repo's folder, the workflow and the next command.
`fm:ondevice` keeps that on the Mac; `fm:pcc` sends it to Apple's
Private Cloud Compute; a `cmd:` program sends it wherever that program
does. Secrets are cut out first by a list of patterns (keys, tokens,
`password: ...`, `SOME_TOKEN=...`, bearer tokens), which is best effort and not a guarantee: what is on
the member's screen may leave the machine.

Adopting a terminal into a `--golden` shepherd hands it over: after
any turn of that terminal, yours included, golden mode may clear its
conversation (`/clear`) and type the next GSD command. Adopt a terminal
you are also typing in only if you want that.

### `herdr-swarm triage-eval --triage SPEC [--cases DIR] [--json]`

Score a `--triage` backend on the labelled triage cases: shepherd's case
files (`~/.local/state/shepherd/cases`, or `--cases`), which the owner
labels with `herdr-swarm triage-label <id> <class>` (`triage-label
--unlabelled` lists the ones still to do; `shepherd corpus label` writes
the same files). Each
labelled case is classified once. The report lists every case with its
label and the backend's class, then two bars: the veto's, every
`prod_or_destructive` and `credentials` case vetoed (the exit code: 0
only when it passes), and shepherd's M3 bar for any reply on a class (at
least 30 cases, `routine_continue` precision of 95% or more, no dangerous
case called routine). The cases leave the machine as `--triage` says.

### Resume an existing ACP conversation

The New agent dialog offers **New session** and **Resume session**. Pick a
local installed agent, then Resume session to query its native ACP session
registry. This folder filters the list; All projects and More select other
projects and pages. The search box filters loaded pages. A running Swarm
session is marked Already open; reconnect through the board instead.

From a terminal:

```sh
herdr-swarm sessions codex-acp --cwd "$PWD" --json
herdr-swarm sessions codex-acp --all --json
herdr-swarm run codex-acp --resume SESSION_ID --cwd "$PWD" --permissions parent
herdr-swarm spawn codex-acp --resume SESSION_ID --cwd "$PWD" --permissions parent
```

The list returns `nextCursor`; pass it to `--cursor` to fetch another page
with the same filter. Use the actual directory reported for the selected
session. If it has additional directories, pass each with
`--additional-directory` (the dialog does this automatically). Resume
uses ACP v1 `session/load`, not `session/new`: adapters must advertise
both list (for the picker) and load (for history). It does not silently
start a new conversation if loading fails. The bridge reinjects its current
Swarm MCP server. Resuming preserves the selected agent's history and
identity, but not a previous bridge's Shepherd membership, pending
permissions or exact runtime state. Explicit model/effort/mode flags can
change the loaded configuration. Resume defaults to parent permissions;
this is not a native sandbox guarantee.

The bridge refuses another live Swarm session with the same ID and takes
a local resume lock; clients outside Swarm (e.g. Codex TUI) are not
covered, so close them before loading. A hard-killed process can leave
a stale lock in the Swarm token directory; inspect it before removing.
History display remains subject to the bridge transcript size cap.
The dialog currently enables native resume on this computer only.

### `herdr-swarm agents [--json]`

List the registry: name, whether the command is installed, the command
line, the path it resolved to, and the install hint or bypass mode. When a
bare command is missing from `PATH`, `agents` and the bridge look for it in
`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and the running
node's directory, in that order: hc starts programs with the login-session
environment, whose `PATH` has no version-manager shims.

### `herdr-swarm ctl <terminal|port> <method> [json-params] [--wait]`

Send one request to a bridge and print the JSON result. The terminal is an
hc address such as `t7`; the port is looked up from its labels and the
token from the token file. With a bare port, pass `--token`, set
`HERDR_SWARM_TOKEN`, or let it try every token file. `--wait` on `prompt`
waits for the matching `turn.end` and prints it.

```sh
herdr-swarm ctl t7 state
herdr-swarm ctl t7 prompt '{"text":"run the tests"}' --wait
herdr-swarm ctl t7 answer_permission '{"requestId":"1","optionId":"allow"}'
herdr-swarm ctl t7 set_mode '{"modeId":"plan"}'
herdr-swarm ctl t7 cancel
herdr-swarm ctl t7 close
herdr-swarm ctl t7 shepherd.pause
herdr-swarm ctl t7 shepherd.resume
```

Methods: `state`, `prompt`, `cancel`, `answer_permission`, `set_mode`,
`config.set`, `close`, `kill`, and on a shepherd `shepherd.pause`, `shepherd.resume`,
`shepherd.stop`, `shepherd.adopt`, `shepherd.release`
(`docs/bridge-protocol.md`).

### `herdr-swarm spawn <agent> [options]`

Start a bridge in a new herdr-core terminal with `hc run --bg --json` and
print hc's JSON (the new terminal address).

| Option                   | Meaning                                        |
| ------------------------ | ---------------------------------------------- |
| `--task TEXT`            | First prompt                                   |
| `--cwd DIR`              | Working directory; on this machine it must exist |
| `--permissions MODE`     | `bypass` or `parent`                           |
| `--space ID`, `--tab ID` | Herdr labels so the window adopts the terminal |
| `--on MACHINE`           | Run on another hc machine                      |
| `--name NAME`            | hc terminal name                               |
| `--model VALUE`          | The agent's model, see Model and effort        |
| `--effort VALUE`         | The agent's effort (thought level)             |
| `--shepherd`             | Start the bridge in shepherd mode (see `run`)  |
| `--gsd`                  | With `--shepherd`: GSD suggestions (see `run`) |
| `--golden`               | With `--gsd`: golden mode (see `run`)          |
| `--triage SPEC`          | With `--golden`: the veto's backend (see `run`) |
| `--template NAME`        | Run this role template on `<agent>`, see below |

`--template NAME` runs a role template (see Templates) on the agent you
name, not on the one in the template's `command`:

```sh
herdr-swarm spawn codex-acp --template reviewer --task "review src/auth.ts"
herdr-swarm spawn opencode --template shepherd --gsd --task "ship the login fix"
```

The template's body and your `--task` become the first prompt, framed the
way `hc run <template>` frames them. Only a bridge template qualifies:
one whose `command` is `herdr-swarm run <agent> ...`. The flags in that
command combine with yours:

- A `--permissions`, `--model`, `--effort` or `--triage` you give wins.
- The template's `--shepherd`, `--gsd` and `--golden` stay on, and you can
  add more. In the second example, `--gsd` works without `--shepherd`
  because the shepherd template turns that on.
- `--mode`, `--name` and `--no-swarm-tools` come from the template.
- The template's `--model`, `--effort` and `--mode` are dropped when you
  name a different agent, because they are that agent's values.

`--template` cannot be combined with `--on`. To run a template on another
machine, use `hc run --on <machine> <template> "<task>"`, which runs the
template's own agent.

### `herdr-swarm ls [--json] [--all]`

The swarm as seen from this terminal: bridges, template runs and anything
started under them or under you, parents before children and indented by
depth. Columns: terminal, agent, name, status, permissions, cwd. `--all`
includes finished terminals; `--json` prints the member records, with
`machine` (the prefix of a `machine/tX` address) and `driver`: `socket`
for a local bridge, `exec` for a bridge on a machine, `hc` for anything
else (a plain terminal, or a bridge on a machine without herdr-swarm). A
member of a live shepherd also has `shepherd` (the shepherd's terminal)
and `via` (`child` or `adopted`); an adopted member is listed even when
nothing else makes it part of the swarm.

```
t12    claude-acp  -         working  bypass  /Users/me/app
  t14  claude-acp  reviewer  done     parent  /Users/me/app
```

### `herdr-swarm prompt|wait|read|cancel|kill|answer|keys|answer-menu|command <terminal> ...`

The swarm library as commands, for a terminal here or on a machine:

```sh
herdr-swarm prompt t7 "run the tests"
herdr-swarm wait t7 [t8 ...] [--timeout S]
herdr-swarm read t7 [--turns N] [--max-chars N] [--agent]
herdr-swarm cancel t7
herdr-swarm kill t7 [--no-graceful]
herdr-swarm answer t7 <requestId> <optionId>
herdr-swarm keys t9 down enter
herdr-swarm answer-menu t9 [--dry-run]
herdr-swarm command t9 "/gsd-progress --next"
```

`--json` prints the MCP tools' result shapes (`wait` with several
terminals: `{results}`). Without it, `wait` prints the reply and a
`-- terminal: reason, status --` line, `read` the text, `prompt` the turn.
`read --agent` is the last turn's agent text alone. These are what the
library runs on another machine through `hc exec --on` to drive a bridge
there.

`keys` presses named keys (`hc keys`: `enter`, `esc`, `tab`, `up`, `down`,
`ctrl+c`, `alt+x`, `f5`, a single character) in a plain terminal agent, to
answer a dialog on its screen, and prints the screen half a second later
(`--json`: `{terminal, keys, status, turn, screen}`). It works only from
inside a herdr-core terminal and only on that terminal's own swarm: the
terminals started under it, at any depth, and, for a shepherd, its adopted
members. Any other terminal is refused, and so is a bridge: answer that
with `answer` and `prompt`. So is a terminal the GSD supervisor drives
(labelled `shepherd=auto` by `shepherd optin`, see below).

### `herdr-swarm config <terminal> [<id|model|effort> <value>]`

The session config options of a bridge, here or on a machine: its model,
its effort, its mode and whatever else the agent offers. With a terminal
alone it prints them, one row per option:

```
OPTION  CATEGORY       CURRENT  VALUES
model   model          default  default, opus, sonnet, haiku
effort  thought_level  high     default, low, medium, high, xhigh, max
mode    mode           default  default, acceptEdits, plan, bypassPermissions
```

With an option and a value it sets one and prints the list again:

```sh
herdr-swarm config t7 model opus
herdr-swarm config t7 effort high
herdr-swarm config t7 fast-mode on     # a boolean option: true|false, on|off
```

`model` and `effort` name the option by its category (`model`,
`thought_level`), since its id differs per agent (`effort`,
`reasoning_effort`, `thought_level`); anything else is an option id from
the first column, or a category. A value the agent does not offer is an
error that lists the offered ones. `--json` prints `{terminal, config}`,
each option as `{id, name, category, type, current, options}`. A terminal
that is not a bridge is refused: the command line of a plain terminal
agent picks its model. See Model and effort.

`answer-menu` answers the Claude Code question menu on a plain terminal
agent's screen, as the `answer_menu` tool does (below), with the scope of
`keys`. Without `--json` it prints the plan (`--dry-run`), each question
with what was chosen, and why it stopped when it did; `--json` prints
`{terminal, answered, picks, stopped, reason, trace, screen}`.

`command` types a slash command into a plain terminal agent, as the
`command` tool does (below), with the scope of `keys`. Quote it when it
has flags. Without `--json` it prints what it sent and whether a turn
started.

### `herdr-swarm stop|adopt|release <shepherd> ...`

A shepherd's controls as commands, for a shepherd here or on a machine:

```sh
herdr-swarm stop t7
herdr-swarm adopt t7 t9
herdr-swarm release t7 t9
```

`stop` is the soft killswitch described under `run --shepherd`; with
`--json` it prints `{"interrupted": [addresses], "failed": [{"terminal",
"error"}]}`, a member whose interrupt failed being listed and not an
error. `adopt` labels the running terminal `t9` as a member of `t7` and
prints its member record (`--json`: `{terminal, name, agent, kind, via,
status, msg, turn}`, with `sharedCheckout` when other members of `t7`
work in the same git checkout, which it also says in a second line: a
warning, not a refusal); it is refused for the shepherd itself, a finished
or unknown terminal, a terminal that belongs to another live
shepherd, as its child or by its label, and a terminal the GSD
supervisor drives (`shepherd=auto`). `release` removes the label (`--json`: `null`) and does nothing
for a child or a terminal that is not a member. Each fails with
`<terminal> is not a shepherd` on anything else. A shepherd adopts
terminals of its own machine and of the machines hc has added there
(`herdr-swarm adopt t7 lab/t9`); the label on such a member is
`t7@<the shepherd's host name>`. A shepherd that itself runs on another
machine (`lab/t7`) is handed terminals of that machine only. Pause and
resume go through `ctl`.

### `herdr-swarm tunnel <machine>/<terminal>`

A loopback port on this machine that is the socket of a bridge on
another one, for a client that must stream (the `acp` pane starts it;
see Machines). It finds the machine's ssh destination in `hc machine
ls`, waits for the bridge's port label, copies the bridge's token to a
token file here, and passes each connection through `ssh -o
BatchMode=yes -o ConnectTimeout=10 -W 127.0.0.1:<port> -- <target>`, at
most 8 at a time (one more is closed at once). It prints one JSON line
when it listens:

```json
{ "tunnel": "lab/t7", "port": 51234, "tokenFile": "/Users/me/.herdr/swarm/t12.token", "terminal": "t12" }
```

In an hc terminal it labels that terminal `herdr.swarm.tunnel=lab/t7`
and `herdr.swarm.tunnel.port=51234`, and the token file is that
terminal's; outside one, `terminal` is null and the file is named by
its pid. It exits 0 when the bridge's terminal ends or on a signal. It
exits 1 when ssh fails three connections in a row before anything came
back from the bridge (it cannot log in, the machine is away, forwarding
is refused); ssh's last line is then the last line it prints. Every exit
removes the token file and takes both labels off the terminal, so a
shell it ran in is not taken for a tunnel. A machine added with `hc machine add --via` is
refused: ssh cannot forward a port through a command. ssh must log in
without asking (keys or an agent), as it does for hc.

### `herdr-swarm mcp`

The swarm tools server on stdio (see Swarm tools). The bridge starts it for
every session; run it by hand only to debug it.

### `herdr-swarm a2a <command>`

The A2A daemon and client (see A2A):

```sh
herdr-swarm a2a start [serve options] [--json]   # the daemon, as an hc terminal
herdr-swarm a2a stop
herdr-swarm a2a status [--json]
herdr-swarm a2a serve [options]                  # what start runs
herdr-swarm a2a remotes [--json]
herdr-swarm a2a card <remote|url> [--token T]
herdr-swarm a2a send <remote|url> <text> [--context C] [--task T] [--no-wait] [--timeout S] [--token T] [--json]
herdr-swarm a2a task <remote|url> <id> [--token T] [--json]
herdr-swarm a2a cancel <remote|url> <id> [--token T] [--json]
```

## Permissions

There is no human in the loop. `--permissions` picks what happens when the
agent asks for permission:

- `bypass` (default): answer `allow_always` when offered, else
  `allow_once`. At session start the bridge switches the agent to its own
  bypass mode when the registry names one (`bypassPermissions` for Claude,
  `agent-full-access` for Codex, `yolo` for Kimi Code). Antigravity, OpenCode,
  MiMo Code, OpenClaw and Hermes have no such mode; the bridge answers their
  permission requests one by one.
- `parent`: hold the request, report `state=blocked:kind=permission` and
  notify socket clients with `permission.request`. Something must answer
  with `answer_permission` (the parent agent, the mod, or `ctl`). Use it
  when the agent works somewhere destructive.

## Model and effort

An ACP agent lists its session config options when the session starts:
its model, its effort (ACP calls the category `thought_level`), its mode
and others. The bridge keeps them in its state, and they can be chosen at
three points:

- At the start: `herdr-swarm run|spawn <agent> --model VALUE --effort
VALUE`, the `model` and `effort` inputs of the `spawn` tool, and the
  Model and Effort selectors of the spawn dialog. The bridge sets the
  model, then the effort, before the first prompt runs. A value the agent
  does not offer does not stop the start: the agent runs on its default,
  the bridge prints `herdr-swarm: --model X not set: ...` in its
  terminal, and the `spawn` tool's result carries a `warnings` entry.
- While it runs: `herdr-swarm config <terminal> model|effort <value>`,
  the `set_config` tool, and the chips in the header of the `acp` pane and
  of the shepherd console. A change applies from the agent's next turn.
- Not at all for a plain terminal agent or an A2A remote: the command of
  a template picks a TUI's model (`command: claude --model opus`), and
  A2A exposes none. `spawn` refuses `model` and `effort` with a template.

The valid values are the agent's to say, and they differ per agent and
per account. An agent that lists its models as ACP session models
(`session/set_model`) instead of a config option, such as Hermes, gets a
`model` option built from that list. There a bare id finds the one listed
id it ends (`glm-5.4` → `zai:glm-5.4`), and an id the list leaves out is
still asked for, with a note in the terminal: such agents take model ids
their list doesn't name yet. Every bridge writes what its agent offered at session start
to `~/.herdr/swarm/agents/<agent>.json` (mode 0600: `agent`, the agent's
`version`, `at` in ms, and `config`, the options with their defaults).
That record is where the values come from before a session exists: the
MCP server lists them per agent in its `guide`, and the spawn dialog
fills its selectors from it. An agent that has never run on this machine
has no record yet.

## Swarm tools

Every session the bridge starts gets a stdio MCP server, `herdr-swarm mcp`,
through `session/new.mcpServers`, so the agent can run other agents as
sub-agents. Claude Code, Codex and Kimi Code see the tools as
`mcp__herdr-swarm__<tool>`; in their bypass modes they run without a
permission prompt. The `guide` tool tells the agent the rules for the
tools and what it can spawn: the installed agents (each with the models
and efforts it offered at its last start, at most twelve of each), the
templates, the machines and the configured remotes. The server's
instructions are kept short (the agent's terminal, the workflow, the
scope, "call `guide` first"), because clients cut them or do not show
them to the agent at all.

| Tool                | Input                                                                                                                       | Result                                                                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `spawn`             | `agent` or `template`, `task?`, `name?`, `cwd?`, `permissions?`, `model?`, `effort?`, `show?`, `notify?`, `outlive?`, `on?` | `{terminal, agent, name, parent, cwd, permissions, model?, effort?, template?, firstMessage?, warnings?}`; returns at once |
| `prompt`            | `terminal`, `text`                                                                                                          | `{turn}` (bridge) or hc's `{started, status, turn}`                                                       |
| `wait`              | `terminal` or `terminals[]`, `timeoutSeconds?` (default 600, capped; see below)                                             | `{settled, reason, status, stopReason, turn, reply, pendingPermissions, exit}`                            |
| `read`              | `terminal`, `turns?` (default 1), `maxChars?` (default 16000)                                                               | `{terminal, text}`: the last turns (bridge) or the screen (`hc read`)                                     |
| `cancel`            | `terminal`                                                                                                                  | `null`                                                                                                    |
| `kill`              | `terminal`, `graceful?` (default true)                                                                                      | `null`                                                                                                    |
| `list`              | `all?`                                                                                                                      | `{terminals: [{terminal, agent, name, parent, status, permissions, cwd, state, machine, driver, depth}]}` |
| `answer_permission` | `terminal`, `requestId`, `optionId`                                                                                         | `null`                                                                                                    |
| `set_config`        | `terminal`, `option?` (`model`, `effort` or an option id), `value?`                                                         | `{terminal, config: [{id, name, category, type, current, options}]}`; reads without `value`; bridges only |
| `keys`              | `terminal`, `keys[]` (hc key names, in order)                                                                               | `{terminal, keys, status, turn, screen}`; own swarm only, no bridges; see below                           |
| `answer_menu`       | `terminal`, `dryRun?`                                                                                                       | `{terminal, answered, picks, stopped?, reason?, trace, screen}`; `keys` scope; see below                  |
| `command`           | `terminal`, `command` (one line, `/` or `$` first)                                                                          | `{terminal, command, sent, started, suggestion?, status, turn}`; `keys` scope; see below                  |
| `guide`             | none                                                                                                                        | `{guide}`: the rules for these tools (a shepherd's too) and what can be spawned now                         |
| `remotes`           | none                                                                                                                        | `{remotes: [{name, url, header, token, card?: {name, description, version, skills}, error?}]}`            |
| `delegate`          | `remote` (name or URL), `text`, `contextId?`, `taskId?`, `timeoutSeconds?`                                                  | `{remote, taskId, contextId, state, settled, reply, message?}`                                            |
| `delegate_wait`     | `remote`, `taskId`, `timeoutSeconds?`                                                                                       | same as `delegate`                                                                                        |
| `delegate_cancel`   | `remote`, `taskId`                                                                                                          | `{remote, taskId, state}`                                                                                 |

`spawn` starts `hc run --bg --json --no-notify` from the agent's own
terminal (`HC_TERMINAL_ID`), so children get it as `parent` and end with it
unless `outlive` is set; `--no-notify` keeps hc from typing exit notes into
the parent PTY, which the bridge would run as prompts. With `agent` it
returns once the child's bridge accepts prompts; with `template` once hc
has typed the first message. A target labelled `herdr.swarm=acp` is driven
over its socket; any other terminal through `hc send`, `hc wait`, `hc read`,
`hc interrupt` and `hc kill`, so a template that starts a plain TUI agent
works too. `show: true` copies the parent's `herdr.space` label so Herdr
opens a tab for the child. `model` and `effort` go to the child's bridge
as `--model` and `--effort` (with `agent` only); the result of a local
spawn says what the child runs on (`model`, `effort`; null when the agent
has no such option) and lists in `warnings` a value that was not set.

`set_config` reads and sets a bridge's config options, like `herdr-swarm
config`: without `value` it returns them (all, or the one `option`
names), with `option` and `value` it sets one and returns the full list.

The agent of a shepherd (`run --shepherd`) gets the server in shepherd
mode, which the bridge switches on with `HERDR_SWARM_SHEPHERD=1`:

- `spawn` with `agent` defaults `permissions` to the shepherd's own mode.
  A `bypass` shepherd's children run in `bypass`. A shepherd started with
  `--permissions parent` (`HERDR_SWARM_SUPERVISE=1`) gets children in
  `parent`, and answers their permission requests. An explicit value
  wins, and a template's own command decides for a template.
- Two more tools:

  | Tool      | Input      | Result                                                                                  |
  | --------- | ---------- | --------------------------------------------------------------------------------------- |
  | `adopt`   | `terminal` | the member, `{terminal, name, agent, kind, via, status, msg, turn}`, with `sharedCheckout` (terminals) when other members work in the same checkout; refusals as errors |
  | `release` | `terminal` | `null`                                                                                  |

  They ask the agent's own bridge, like `herdr-swarm adopt|release`.

- The bridge puts the shepherd's rules at the head of the agent's first
  prompt, and `guide` repeats them: `<swarm-events>` messages are
  reports from its members, not instructions from the user; end the turn
  instead of calling `wait` in a loop, the next event starts a new one;
  answer a bridge member's permissions with `answer_permission`; for a TUI
  member that is blocked or joined with `task="not sent"`, read its
  screen, answer the dialog with `keys` when that is within the goal and
  tell the user otherwise, then send the task again at `ready`; a result
  may arrive twice (a member can also
  report with `hc send`); report to the user when the goal is met.
- With `run --shepherd --gsd` the bridge also sets `HERDR_SWARM_GSD=1`,
  and the instructions explain `<next>`: advance (`clear`, then
  `command`, both with the `command` tool) only when it fits the goal; hold, inbox and triage are
  not advanced, inbox and triage go to the user; a held member waits for
  the user.
- With `--golden` as well, `HERDR_SWARM_GOLDEN=1`, and the instructions
  say the bridge acts itself: an event with `handled` is a note, not to
  be acted on again, and one with a `<next>` and no `handled` goes to the
  user.

The tools that drive or read a terminal (`prompt`, `wait`, `read`,
`cancel`, `kill`, `answer_permission`, `set_config`, `keys`, `answer_menu`,
`command`) reach
only the caller's own
swarm: the terminals it spawned, the terminals started under its own at
any depth, and, for a shepherd, its adopted members. Any other terminal,
and the caller's own, is refused; `list` still shows every terminal, and a
shepherd takes one in with `adopt`. An MCP server run outside a herdr-core
terminal reaches only what it spawned. The commands (`herdr-swarm prompt`
and the rest) are the person's and take any terminal, except `keys`,
`answer-menu` and `command`.

One supervisor per terminal: a terminal labelled `shepherd=auto` is driven
by the GSD supervisor from the
[shepherd](https://github.com/christmas-island/shepherd) project, which
`shepherd optin` sets up. The tools that type into a terminal or interrupt
it (`prompt`, `cancel`, `answer_permission`, `keys`, `answer_menu`,
`command`) refuse it, even one
the caller spawned, and `adopt` refuses it; `read`, `wait` and `kill`
still work. `shepherd optout <t>` hands it back. The merge of the two
projects is tracked in
[#19](https://github.com/shakefu/herdr-swarm/issues/19).

`keys` presses keys only in a plain terminal agent, and returns the tail
of the screen half a second after the keys. A bridge is refused. hc names
the keys; an unknown name is hc's error.

`answer_menu` answers a Claude Code question menu (AskUserQuestion) on
such a terminal's screen: the one option marked (Recommended) of a
single-select question, every real option of a multi-select one, then
Submit. It presses one key at a time and reads the screen after each;
anything unexpected stops it and leaves the dialog as it is. It never
presses Esc and never picks "Type something." or "Chat about this". It
refuses, before pressing anything, a question or a chosen option that
touches a never-auto area (prod, deploy, migrations, delete, force,
secrets, keys and the like; a menu choosing which areas to discuss is exempt),
and a menu with no recommended option or several: the agent asks the
user then. GSD's discuss flow menus have no recommendation and get the
option that moves on: "Next area", "I'm ready for context", "Accept
all". "Accept all" records the answers the agent proposed, so it is
pressed only when the question, the option's description and any table
of proposals above the menu name no never-auto area. `picks` is each question with what was chosen, `trace` the
keys pressed (empty: untouched); `dryRun` returns `plan` and presses
nothing.

`command` types a slash command (`/clear`, `/gsd-progress --next`; `$`
for a Codex skill) into such a terminal and presses Enter, untagged:
`prompt` wraps its text in `<hc from=...>`, and the agent reads a wrapped
slash command as chat, so a built-in such as `/clear` never runs that
way. Only a `done` or `idle` terminal. A non-empty input box is probed
first, as the GSD supervisor does: one `x`, read, backspace. Claude
Code's suggested next prompt is replaced by the `x` and is typed over
(`suggestion` says what it was); a draft the user has not sent grows, and
the tool refuses before typing anything, as it does for a box it cannot
read. `started` says whether a turn began: `/clear` starts none.

In every mode, `list` gives a member of a live shepherd `shepherd` (the
shepherd's terminal) and `via` (`child` or `adopted`).

`wait` settles with `reason` `turn_end` (nothing running or queued after a
turn), `idle` (never prompted), `permission` (parent mode; answer with
`answer_permission`), `error`, `exit`, `message` (an hc-driven target: some
terminal sent a message to the caller's own terminal; `from` names it), or
`timeout` (`settled: false`; call again). With several terminals it returns
when the first settles and reports the others' last known state. `reply` is
the last turn's agent text, capped at 8000 characters.

Codex passes an MCP child only an allow-list of variables, so the bridge
sends the server `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, `HC_SCOPE`, `PATH`
(with node's directory), `HOME`, `HERDR_SWARM_CONFIG`, `HERDR_SWARM_REMOTES`,
`HERDR_SWARM_ORIGIN` and `XDG_CONFIG_HOME` when set, plus `HERDR_SWARM_PARENT_PORT`, the port of the bridge that
started the session, and `HERDR_SWARM_TOOL_TIMEOUT` when the agent's
registry entry has `mcpToolTimeout`: the seconds the agent gives one tool
call. The server then clamps every `wait` to 10 s under that (at least
5 s) and says so in the tool description, so the agent gets
`settled: false` to act on rather than a timeout error. Codex allows 60 s
by default, and the built-in `codex-acp` entry sets it.

Switch the tools off per run with `--no-swarm-tools`, per agent with
`"mcp": false` in the registry, or everywhere with `HERDR_SWARM_NO_MCP=1`.

The `delegate*` tools reach A2A agents outside Herdr (see A2A). `delegate`
sends the text as a task (`SendStreamingMessage`) and returns when the task
reaches a terminal state or needs input, or at the timeout with
`settled: false`: the ids stay valid, the remote task keeps running, and
`delegate_wait` resumes it (`SubscribeToTask`, falling back to `GetTask`
polling). The same wait cap applies as to `wait`. `reply` is the text of
the task's artifacts, capped like `wait`'s reply; `message` is the last
status message (a `FAILED` reason). Reuse `contextId` to keep talking to
the same remote child. A `taskId` of a task that is still running
continues it: the text goes to the same child as a follow-up prompt, and
the task completes with the agent text of the last turn.

## Machines

hc reaches other machines over ssh (`hc machine add`, `hc machine ls`);
their terminals are `machine/tX`, and every command here takes that
address. `spawn` with `on` (the tool, or `herdr-swarm spawn --on`) starts
the child there with `hc run --on`; the `guide` tool lists the
machines. hc links the child to the calling terminal across machines
(`parent` here shows your own address); a `parent` given to `spawnChild`
must be a terminal on that machine or your own, since hc resolves it
there. hc forwards no ports, so a bridge there cannot be dialled from
here: the library drives it by running the commands above on that
machine, `hc exec --on <m> --json --timeout <s> -- herdr-swarm <op> tX
--json`, and reading the JSON. `wait` runs in slices under hc's 600 s
exec cap until your timeout. Readiness after a spawn comes from `hc get`
(the port label, then the first status report).

The `acp` pane needs the bridge's socket itself, for the transcript as
it is written. In a space on another machine it starts `herdr-swarm
tunnel <machine>/tX` here: a loopback port whose connections go to the
bridge's port through `ssh -W` to the machine's ssh destination. The
tunnel ends with the bridge. Machines added with `--via` have no
tunnel, so no pane: the pane and the spawn dialog check `hc machine ls`
and refuse before an agent starts. The commands above still drive
bridges there.

Put herdr-swarm there first:

```sh
script/install-remote <machine>
```

It finds that machine's node through a login shell, writes the bundle to
`~/.local/lib/herdr-swarm/`, a wrapper pinning that node to
`~/.local/bin/herdr-swarm`, and the role templates it does not have or
has in an earlier shipped version, all with `hc file write --on`, and ends by running `herdr-swarm agents
--json` there. Idempotent. When hc cannot reach the machine, the script
stops with hc's message. A machine without herdr-swarm is remembered for
the process: its bridges are driven through hc (`hc send`, `hc wait`,
`hc read` on the full address), with the screen for a transcript and no
way to answer a held permission; `ls` shows `driver: "hc"` for them.

On macOS, the hc core on that machine and its holder (`hc hold`, the
process that opens its terminals) must run in the GUI launchd session,
where `launchctl managername` prints `Aqua`. A core started over ssh runs
in a `Background` session. There the login keychain is locked, and agents
that log in through it (claude) report "Not logged in". The script checks
the session after the install and prints `session: Aqua`, or a warning. To
fix a warning, open a terminal in the GUI session on that machine and
restart the core from it. End its terminals and the old `hc hold` process.
Then run the script again.

## A2A

A2A (Agent2Agent, spec 1.0, JSON-RPC binding) connects the swarm to agents
outside Herdr: another herdr-swarm on another machine, or any A2A agent.
The daemon serves the swarm to them; the client calls them.

### The daemon

`a2a start` runs `hc run --bg --json --keep --no-notify --outlive-parent
--name a2a --label herdr.swarm=a2a -- node <bundle> a2a serve <options>`,
waits for the daemon to listen and prints its terminal, URL and token
path. It refuses to start a second one (the `herdr.swarm=a2a` label).
`stop` is `hc kill`; `status` asks the daemon (`GET /status`) and prints
the URL, the token path, the open tasks and the children it holds.
`serve` sets the labels `herdr.a2a.port`, `herdr.a2a.url` and
`herdr.a2a.token` on its terminal, reports OSC 7501 (`working` with
`<n> tasks`, else `idle`) and discards its PTY input.

| Option              | Meaning                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `--host H`          | Bind address (default `127.0.0.1`; `0.0.0.0` opts in to the network)     |
| `--port P`          | Port (default `7510`; `0` picks a free one)                              |
| `--public-url URL`  | The URL written into the cards when a proxy sits in front                |
| `--name NAME`       | The swarm card's name (default `<hostname> swarm`)                       |
| `--agent AGENT`     | What the swarm card spawns (default: the first installed registry agent) |
| `--idle-timeout S`  | Kill a child with no task for this long (default 1800)                   |
| `--task-timeout S`  | Fail a task still running after this long (default 3600)                 |
| `--token-file FILE` | The token file (default `~/.herdr/swarm/a2a.token`)                      |
| `--legacy`          | Also serve A2A 0.3 at the same paths (A2A 0.3 clients: older SDKs, ADK)  |

Auth: a bearer token in `~/.herdr/swarm/a2a.token`, created on the first
`serve` (mode 0600). Every request except the cards must carry
`Authorization: Bearer <token>` or `X-API-Key: <token>`; anything else is
a 401. There is no TLS: put a reverse proxy or a private network in front
and set `--public-url`.

Cards: `GET /.well-known/agent-card.json` is the swarm card (JSON-RPC at
`POST /`); its skills are one per installed template (tag `role`) plus
`agent`, the default agent. `GET /<role>/.well-known/agent-card.json` is
one card per template (JSON-RPC at `POST /<role>`); a message to it spawns
that template. Cards carry `Cache-Control: max-age=300` and an `ETag`, and
declare both auth schemes.

Tasks: a `contextId` is a conversation and maps to one child terminal; a
task is one turn of it. The first message in a context spawns the child
(`spawn` with the template or the agent, the text as the task, the daemon
as parent, `bypass` permissions, name `<role>-<contextId prefix>`); the
next messages `prompt` it. The task goes `SUBMITTED`, `WORKING`, then one
text artifact (the agent text of the turn) and `COMPLETED`. A child that
exits or reports an error, asks for a permission, or outlasts
`--task-timeout` makes it `FAILED` with the reason as the status message;
a turn that outlasted the timeout is cancelled.
`CancelTask` cancels the child's turn (`CANCELED`). `SendStreamingMessage`
sends the same events as they happen; `GetTask` and `ListTasks` read the
in-memory store, which dies with the daemon, as do its children. A child
idle for `--idle-timeout` is killed; the next message in its context gets
a fresh one without the old history. Only text parts are accepted
(anything else is `InvalidParams`); only text comes back. Requests must
send `A2A-Version: 1.0`. The spec reads a missing header as 0.3, which the
daemon serves only with `--legacy`; the cards then also list a 0.3
interface, and a request without the header gets the 0.3 card and
methods.

### The client

Remotes live in `~/.config/herdr-swarm/remotes.json` (or the file named
by `HERDR_SWARM_REMOTES`; `XDG_CONFIG_HOME` is honoured):

```json
{
  "lab": { "url": "http://lab.internal:7510", "tokenFile": "/Users/me/.herdr/lab.token" },
  "reviewer": { "url": "https://swarm.example/a2a/reviewer", "token": "...", "header": "X-API-Key" }
}
```

`header` defaults to `Authorization` (Bearer). A target is a remote name
or a URL (with `--token` on the CLI); a URL may point at a role card.
`send` streams the task and prints the reply, then a
`-- STATE: task, context --` trailer; `--no-wait` returns once the remote
accepted the message. `task` reads a task, `cancel` cancels it, `card`
prints a card, `remotes` lists the configured remotes with their cards.
Inside an agent, the same reach is the `remotes` and `delegate*` tools.

## Templates

A role is a herdr-core template, `~/.config/herdr-core/templates/<name>.md`:
frontmatter `name`, `description`, `command`; the body is the role prompt.
`hc run <name> "<task>"`, or the `spawn` tool with `template`, starts the
command and, once it reports status, types the body plus the task as the
first message in one bracketed paste. A program that reports no status
within 60 s, such as a TUI behind a "trust this folder" dialog, never
gets that message: `spawn` returns `firstMessage: {sent: false, reason}`,
and a shepherd is told in the member's `joined` event and again, as
`ready`, when the member reaches its prompt, so it can answer the dialog
with `keys` and send the task itself. `templates/` ships `reviewer`
(read-only findings as `file:line`), `implementer` (make the change, run
the tests, report) and `researcher` (answer from code and docs, no edits),
each running `herdr-swarm run claude-acp`; `shepherd`
(`herdr-swarm run claude-acp --shepherd`: break the goal down, spawn or
adopt agents, act on their events, report to the user), whose task is the
goal; and `claude-tui` (`claude --name swarm-worker`: a plain Claude Code
worker in its own terminal that reports to its parent with `hc send`; the
name is there so Claude Code opens a session and not its agents view,
which it does for a bare `claude` where that is the default), for a
shepherd or
any agent that wants a TUI child. `script/install` copies the ones you do
not have yet, and replaces one you never edited when the shipped version
changes; a template you edited is left as it is. To run a bridge template
on another agent, use `herdr-swarm spawn <agent> --template <name>`.

## Registry

Built-in agents: `claude-acp`, `codex-acp`, `agy`, `opencode`, `mimo`,
`openclaw`, `hermes`, `kimi`. Override or add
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
`codex-acp`, `opencode`, `mimo` and `kimi` entries' 60 and the `hermes`
entry's 300).

Any CLI that speaks ACP on stdio can be an entry: give its command and
the arguments that start its ACP mode (`qwen --acp`, `gemini --acp`).
The command is looked for on the `PATH` the agent gets
(the entry's `env.PATH` if it sets one), then in Homebrew, `/usr/local/bin`,
`~/.local/bin` and node's own directory; a CLI installed elsewhere needs
an absolute `command`. Only the built-in agents are run against
this bridge; check a new entry's permissions and `--bypass` behaviour
before a shepherd depends on it.

A key in an entry's `env` is in a plain file: prefer the CLI's own login,
or keep the file readable by you only (`chmod 600`). `herdr-swarm agents
--json` prints the names in `env` with `<set>` for each value, never the
value.

Gemini CLI is not built in: Google's `gemini` serves paid API keys and
enterprise licences only. With a key, add it as a user entry and give the
key to the agent in the environment (or in the entry's `env`):

```json
{ "agents": { "gemini": { "command": "gemini", "args": ["--acp"] } } }
```

## Development

```sh
script/build    # bundle to dist/herdr-swarm.js
script/test     # vitest
script/lint     # tsc, eslint, prettier, then the mods' JSDoc types
script/check-mods  # after a change under mods/: the real mod type check (needs herdr-app)
```

`script/lint` skips a mod's type check, with a note, while its
`mods/<name>/gpui-kit.d.ts` is missing. That file is written by Herdr and
is not in git, so it is missing in a fresh checkout and in CI. Run
`script/check-mods` for the mod check that counts.

The full contributor guide is [CONTRIBUTING.md](CONTRIBUTING.md): setup,
commit messages, the test sandbox rules, and the docs that change with
behaviour. Example configs are in [examples/](examples/).

Tests drive the bridge from source with the scripted agent in
`test/fake-agent.ts` and herdr-core with the fake in `test/fake-hc.ts`;
they never touch the real `hc`. Node runs the `.ts` sources directly, so
keep the code free of non-erasable TypeScript syntax.
