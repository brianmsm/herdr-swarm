# Bridge control protocol (v1)

Each `herdr-swarm run` process serves this protocol for one agent session.
Clients: the Herdr `acp` mod, `herdr-swarm ctl`, the MCP server (phase 2),
the A2A daemon (phase 3), the `shepherd` mod (phase 4).

The protocol version stays `1`. Everything a shepherd adds (marked
"shepherd" below) is optional for an old client: new fields it can ignore,
new notifications it can drop, and requests it never sends. A client that
reads them treats a missing `Bridge.shepherd` as `false`, a missing
`source` as unknown and a missing `State.shepherd` as `null`.

The config options (`State.config`, `config.set`, the `config`
notification) are optional for an old client in the same way. A client
that reads them treats a missing `State.config` as empty, and a bridge
that answers `config.set` with `-32601` as one that has none.

## Transport

- TCP on `127.0.0.1`, random port. The bridge writes the port to the hc
  label `herdr.swarm.port` on its own terminal (`HC_TERMINAL_ID`).
- Messages are JSON-RPC 2.0 objects, one per line, UTF-8, `\n` terminated.
  No embedded newlines.
- Auth: the bridge writes a random token to
  `~/.herdr/swarm/<HC_TERMINAL_ID>.token` (mode 0600; `<pid>.token` when
  not under hc). The first message on a connection MUST be `hello` with
  that token. Anything else closes the connection. Wrong token: error
  `-32001 unauthorized`, then close.
- Many clients may connect. Every notification goes to every client.
- Requests from client to bridge carry `id`. Bridge to client messages are
  notifications only (no `id`).

## Labels the bridge sets on its terminal

| Label                     | Value                                          |
| ------------------------- | ---------------------------------------------- |
| `herdr.swarm`             | `acp`                                          |
| `herdr.swarm.agent`       | registry name (`claude-acp`, `codex-acp`, ...) |
| `herdr.swarm.port`        | the TCP port                                   |
| `herdr.swarm.session`     | the ACP `sessionId`, once known                |
| `herdr.swarm.permissions` | `bypass` or `parent`                           |
| `herdr.swarm.role`        | `shepherd`, on a shepherd bridge only          |
| `herdr.swarm.origin`      | on a shepherd bridge only: its `<origin>`      |

A shepherd also sets one label on other terminals:

| Label                  | Value                                                    |
| ---------------------- | -------------------------------------------------------- |
| `herdr.swarm.shepherd` | on an adopted member: its shepherd. `t7` on a terminal of the shepherd's machine, `t7@<origin>` (origin: the shepherd's host name) on a terminal of another machine |

`herdr-swarm tunnel <machine>/<tX>` is not a bridge and sets none of the
labels above. It sets two on its own terminal, which is on this machine:

| Label                      | Value                                                        |
| -------------------------- | ------------------------------------------------------------ |
| `herdr.swarm.tunnel`       | the bridge it reaches, `<machine>/<tX>`                      |
| `herdr.swarm.tunnel.port`  | the loopback port here that is that bridge's socket          |

A client connects to that port as to a local bridge and says `hello`
with the bridge's token, which the tunnel wrote to its own terminal's
token file (`~/.herdr/swarm/<tunnel terminal>.token`). The tunnel
removes both labels and the token file on every exit, so a terminal that
outlives it (a shell that ran it) carries neither. Both labels are stale
once the tunnel's terminal is not live, and on a live terminal whose
token file is gone or whose port refuses a connection (a tunnel killed
with SIGKILL could not remove them): a client passes such a terminal
over. The tunnel carries at most 8 connections at a time and closes one
more at once.

`herdr.swarm.shepherd` is stale when the terminal it names is not live or
does not carry `herdr.swarm.role=shepherd` (a shepherd that was killed
with SIGKILL could not remove it). Every reader treats a stale label as
absent. `t7@<origin>` names the local `t7` only where `<origin>` is this
machine's; a reader without the host name (a mod) compares it with `t7`'s
`herdr.swarm.origin`. A shepherd bridge removes `herdr.swarm.role` and
`herdr.swarm.origin` from its own
terminal when it exits, so a terminal that outlives its bridge (a shell
that ran it) is not taken for a shepherd.

## Requests (client → bridge)

### `hello {token, client}`

Result: `{bridge: Bridge, state: State}`.

```
Bridge = { version, protocol: "1", terminal: string|null, agent: string, cwd: string,
           permissions: "bypass"|"parent", pid: number, port: number,
           shepherd: boolean,
           gsd: boolean, golden: boolean,   // the shepherd's --gsd and --golden
           triage: string|null }            // --triage's backends
```

`shepherd` is `true` when the bridge runs with `--shepherd`. `gsd`, `golden` and `triage` say how it runs, so a client can show that a
golden shepherd types into its members on its own. `triage` names the
backends (`fm:pcc>cmd:classify`): of a `cmd:` the program's name only,
never its arguments, which may hold a key. An older bridge
leaves them out, which a client reads as `false`, `false` and `null`.

### `state`

Result: `State` (below).

### `ping`

Result: `null`. A client that hears nothing after it takes the connection
as dead and connects again. A bridge from before `ping` answers with
`-32601`, which is an answer too.

### Native replay attachment metadata

On session load, a bridge may include optional `replayAttachments` in the
snapshot, mapping the new replay turn number to compact ordered display
records (`name`, `kind`, optional `bytes` and `preview`). These are derived
from actual historical user media, not inferred from old turn numbers.
Codex ACP's standalone historical inline image data-URL and file wrappers
are recognized in addition to native ACP image/resource-link blocks.
`replayPreviewHome` identifies the local Herdr asset home; remote or different
app-home panes do not use these asset IDs. Once load completes, the bridge
may publish `replay.attachments {turn,files}` as bounded private thumbnails
become ready. Binary image payloads are not included in this display
metadata or the replay transcript. Missing media or decoder support does
not prevent native session load.

### `prompt {text, images?, files?}`

Queues a user turn. `images`: `[{mimeType, data(base64)}]`, optional.
`files` is an optional list of absolute paths on the bridge's machine;
when present, the bridge validates up to eight regular files before
accepting the turn. PNG, JPEG, GIF and WebP files become native ACP image
blocks when the agent advertises image support (4 MiB each, 8 MiB total).
PNG/JPEG sources up to 16 MiB may be reduced by a bounded, optional
local native worker; originals are not modified. The total image budget
is apportioned across selected images. Oversized GIF/WebP are rejected
rather than silently discarding animation.
Other files, or images without that capability, become ACP
`resource_link` blocks with file URIs. These are references, not uploads.
The transcript contains attachment names, not the submitted image bytes.

Clients discover this extension through the optional `State.fileAttachments`
object (`image`, `maxFiles`, `maxImageBytes`, `maxTotalImageBytes`).
It is announced as a `file_attachments` notification once the agent is
ready, so early clients also receive the capability. A missing object
means that file attachments are unavailable. A failed validation does not
enqueue a turn. An attachment-only prompt may have empty `text`.

Result: `{turn: number}` once accepted. The turn runs when the agent is
idle; queued turns run one at a time in order. `turn.start` and `turn.end`
report progress.

### `cancel`

Sends `session/cancel` for the running turn and drops queued turns.
Queued turns end with `stopReason` `cancelled`: their `turn.end` go out at
once, in order, before the running turn's own `turn.end`. Result: `null`.

### `answer_permission {requestId, optionId}`

Answers a pending request (parent mode). Result: `null`. Error
`-32002 unknown_request` when the id is not pending.

### `set_mode {modeId}`

Sends `session/set_mode`. Result: `null`. When the agent also lists its
mode as a config option (category `mode`), that option's `current`
follows, and a `config` notification says so.

### `config.set {id, value}`

Sets one of the agent's session config options (`State.config`): sends
ACP's `session/set_config_option` and takes the agent's answer, the full
list of options, as the new `State.config`. `id` is the option's `id`;
`value` is one of its `options[].value` for a `select` option and `true`
or `false` for a `boolean` one. Result: `{config: ConfigOption[]}`, the
list after the change; a `config` notification carries the same list to
every client. Changing one option can change another's values (the
efforts a model has), which is why the whole list comes back.

Errors: `-32602` when `id` names no option of this agent, when `value` is
not one the option offers, or when a boolean option gets anything but a
boolean; the message lists what is known or offered. `-32003 no_session`
before the session is ready. `-32603` when the agent refuses the request;
`State.config` is then unchanged. When the option's category is `mode`,
`State.modes.current` follows.

For the `model` option a bridge builds from ACP session models (see
`ConfigOption`), `config.set` sends `session/set_model` instead, and
`value` may be any id: a listed one, a bare id that one listed id ends
under its provider (`glm-5.4` for `zai:glm-5.4`), or one the list leaves
out. Only the option's `current` changes.

### `close`

Cancels, sends `session/close` when the agent supports it, ends the agent
process, exits 0. Result: `null`, sent before exit.

### `kill`

Ends the agent process at once, exits 1. Result: `null`.

A shepherd interrupts its adopted members (those with `via: "adopted"`),
removes their `herdr.swarm.shepherd` label and its own
`herdr.swarm.role`, on `close`, on `kill` and on every other exit path it
can run (SIGTERM, SIGINT, SIGHUP, agent exit, protocol error, a failed
start), within the close budget. The interrupts and the label changes run
side by side from the moment the exit begins. Its children end through
hc's die-with-parent cascade. Once the exit has begun no `shepherd.*`
notification is sent: the `left` events of the released members are not
announced.

### Shepherd requests

On a bridge that is not a shepherd each of these fails with `-32602`
(`not a shepherd`). `shepherd.stop`, `shepherd.adopt` and
`shepherd.release` need the session (`-32003 no_session` before it is
ready and once the bridge is closing); pause and resume do not.

#### `shepherd.pause` / `shepherd.resume`

Stops and restarts the delivery of events. Events keep buffering while
paused; resume lets the buffer flush as one turn. Result: `null`. Pausing
a paused shepherd, or resuming a running one, is not an error.

#### `shepherd.stop`

The soft killswitch. In this order: sets paused, cancels the running turn
and drops queued turns (as `cancel` does), clears the event buffer,
interrupts every member, reports `idle` with msg `stopped`. Nothing is
killed. Result:

```
{ interrupted: string[],                         // member addresses
  failed: { terminal: string, error: string }[] }
```

A member whose interrupt fails is listed in `failed`; the request still
succeeds. `shepherd.resume` restarts delivery afterwards.

The cleared events stay in `Shepherd.events` with `dropped: true` and
`batch: null`, and `Shepherd.pending` goes to 0; no notification says so,
a client reads `state`. An event that arrives after the clear (an
interrupted member reporting `done`, say) is buffered as usual and waits
for the resume. The `stopped` report goes out once: after the members
were interrupted, or at the end of the cancelled turn when that comes
later. A prompt still runs while the shepherd is stopped; when one has
started a turn before the report was due, there is no `stopped` report.

#### `shepherd.adopt {terminal}`

Sets `herdr.swarm.shepherd=<this shepherd>` on the terminal and makes it
a member. Result: its `Member`, plus `sharedCheckout: string[]` when
other members of this shepherd on this machine have their cwd in the
same checkout (git toplevel) as it: a warning that they change one
working tree, never a refusal, and absent when there are none or it
could not be worked out. Buffers a `joined` event. Error `-32602`
with the reason when the terminal is the shepherd itself, carries the
label of a shepherd on a machine this one cannot ask, is
finished or unknown, or has another live shepherd: it carries that
shepherd's label, or is its child. Adopting a terminal that is already a
member answers its `Member` and changes nothing. A missing or empty
`terminal` is `-32602` too, here and for `shepherd.release`. Any other
failure (hc refused the label, the shepherd began to close meanwhile) is
`-32603`, and leaves no label behind.

#### `shepherd.release {terminal}`

Removes the label from an adopted member, which then produces a `left`
event. Result: `null`. A no-op for a terminal that is not a member and
for a child; a child that carries the label all the same (set by hand)
loses the label and stays a member, with no event.

## Notifications (bridge → client)

### `session.loaded {state}`

For a bridge started with `--resume ID`, ACP `session/load` replays history
before the session is published. The bridge merges those historical updates
into its usual bounded State, separating contiguous user chunks from later
turns, without emitting live `turn.start` or prompting the model.
After loading and configuring the session, it sends this complete snapshot
once. A client replaces its transcript and configuration with the snapshot,
then handles live events normally. A later `hello` or `state` already contains
the loaded history. The original session ID is preserved. The next live
turn starts after the last reconstructed historical turn.

### `update {update}`

Live ACP `session/update` params verbatim (`sessionId`, `update`). Every
live `sessionUpdate` variant passes through unchanged. Historical updates
during `session/load` are represented by the completed `session.loaded`
snapshot instead.

### `status {state, kind?, msg?}`

Mirrors the OSC 7501 report: `state` in `idle|working|blocked|done|error`.

### `queue {queued}`

Sent whenever the number of waiting turns changes.

### `turn.start {turn, text, source}` / `turn.end {turn, stopReason}`

`source` says where the prompt came from: `stdin` (the PTY), `socket` (a
`prompt` request), `task` (`--task`) or `event` (a shepherd's batch of
events; `text` is then the event prompt below).

`stopReason`: ACP's `end_turn|max_tokens|max_turn_requests|refusal|cancelled`,
or `error`.

### `permission.request {requestId, toolCall, options}`

Parent mode only. `toolCall` and `options` as ACP sends them.

### `permission.answered {requestId, optionId?, cancelled?}`

### `config {config}`

The full `ConfigOption[]` (below), sent whenever it changes: after a
`config.set`, after a `set_mode` or the agent's `current_mode_update`
moved the `mode` option, and after the agent's own `config_option_update`
(which also passes through as an `update`). Not sent for the options
`session/new` listed. `--model` and `--effort` are set before the session
is published; a client that said `hello` before that sees a `config` for
each, while `sessionId` is still null.

### `shepherd.event {event}`

Shepherd only. Sent when an `Event` (below) enters the buffer, after its
details were fetched.

### `shepherd.members {members}`

Shepherd only. The full `Member[]`, sent when a member joins or leaves or
any field of a member changes: `status`, `msg` and `turn`, and also
`name`, `agent`, `kind` and `via` (a bridge started from a template
labels itself only once it runs, so a member can turn from `tui` to
`bridge`).

### `shepherd.paused {paused}`

Shepherd only. Sent when the paused flag changes, `shepherd.stop`
included.

### `exit {code, reason}`

Last message before the bridge exits.

## State

The bridge keeps a merged snapshot so a client that connects late sees
everything. The transcript is bounded (2 MiB; oldest entries drop).

```
State = {
  status: { state, kind?, msg? },
  sessionId: string|null,
  fileAttachments?: { image: boolean, maxFiles: number, maxImageBytes: number, maxTotalImageBytes: number },
  turn: number,                     // last turn number started
  running: boolean,                 // a turn is in progress
  queued: number,                   // turns waiting
  transcript: Entry[],
  toolCalls: { [toolCallId]: ToolCall },   // latest merged ACP fields
  plan: PlanEntry[] | null,
  modes: { available: Mode[], current: string|null },
  config: ConfigOption[],           // the agent's config options; [] when it has none
  commands: AvailableCommand[],
  pendingPermissions: PermissionRequest[],
  lastStopReason: string|null,
  error: string|null,
  shepherd: Shepherd | null         // null when the bridge is not a shepherd
}
Entry = { turn, role: "user"|"agent"|"thought"|"tool", text, toolCallId?, source? }
// source: on "user" entries only, the turn's source as in turn.start
// chunks merged per turn and role; a "tool" entry (text = title) marks where a
// tool call first appeared, so tool cards interleave with the text
```

```
ConfigOption = {
  id: string,                       // the agent's id for it: "model", "effort",
                                    // "reasoning_effort", "fast-mode", ...
  name: string,
  category: string|null,            // ACP's: "model", "thought_level", "mode",
                                    // "model_config", or the agent's own
  type: "select"|"boolean",
  current: string|boolean,          // a select's value, a boolean's state
  options: ConfigValue[]            // [] for a boolean
}
ConfigValue = { value: string, name: string, description?: string,
                group?: string }    // group: the name of the group ACP listed it in
```

`config` is ACP's `configOptions` normalised: the options `session/new`
listed, replaced by every `session/set_config_option` answer and every
`config_option_update`. ACP lists a select's values flat or in groups;
here they are always flat, each value carrying its group's name. The
option `id` differs per agent (the effort is `effort` for one agent,
`reasoning_effort` for another, `thought_level` for a third), so a client
that wants "the model" or "the effort" finds the option by `category`
(`model`, `thought_level`) and falls back to the id. `--model` and
`--effort` of `herdr-swarm run` do the same, before the session is
published: the model first, then the effort. A value the agent does not
offer, or a request it refuses, leaves the agent on its default and the
start goes on; the bridge prints
`herdr-swarm: --model <value> not set: <why>` on its PTY.

Some agents (Hermes Agent) list their models as ACP session models
(`models` on `session/new`, set with `session/set_model`) and offer no
config option of category `model`. The bridge then adds a `select` option
`{id: "model", category: "model"}` at the front of `config`, its values
the listed `modelId`s and `current` the agent's `currentModelId`; it stays
there through every `config_option_update`. `--model` on such an agent
asks for the id even when the list leaves it out (these agents take ids
they don't list) and prints
`herdr-swarm: --model <value>: not in <agent>'s list; asked for it anyway`.

At every session start the bridge also writes what the agent offered to
`~/.herdr/swarm/agents/<agent>.json` (mode 0600, written whole and
renamed into place; a failure to write is ignored):

```
{ agent: string,                    // the registry name
  version: string|null,             // the agent's own, from ACP initialize
  at: number,                       // ms since the epoch
  config: ConfigOption[] }          // as session/new listed them: `current`
                                    // is the agent's default
```

It tells a client the valid values before a session exists. `<agent>` is
the registry name with every character outside `A-Za-z0-9._-` replaced
by `_`.

`PlanEntry`, `Mode`, `AvailableCommand` are ACP's shapes. `ToolCall` is
ACP's `ToolCall` plus `turn`: the turn in which the call was first seen,
so a late client can place tool cards from the snapshot alone.

## Shepherd

A shepherd bridge (`--shepherd`) watches its members, which are its
direct children plus the terminals labelled `herdr.swarm.shepherd=<its
address>`, and delivers what happens to them as prompts.
`docs/design.md` (phase 4) has the reasons; this section has the shapes.

```
Shepherd = {
  paused: boolean,                  // delivery is held
  members: Member[],
  pending: number,                  // events buffered, not yet delivered
  events: Event[]                   // the last 200, oldest first
}
Member = {
  terminal: string,                 // address: "t7" or "machine/t7"
  name: string|null,                // hc name
  agent: string,                    // herdr.swarm.agent label, else status app,
                                    // else template, else program name,
                                    // else "unknown"
  kind: "bridge"|"tui",             // bridge: the terminal carries herdr.swarm=acp
  via: "child"|"adopted",
  status: "idle"|"working"|"blocked"|"done"|"error"|null,   // null: none reported
  msg: string|null,                 // the status msg
  turn: number,                     // hc's turn counter
  task?: "not sent",                // hc could not send its first message and it
                                    // has not been ready since: likely a dialog
  held?: { rule: string,            // --gsd: a cap holds it ("stall", "rate-repo",
           reason: string }         // "rate-global") until a done without one
}
Event = {
  id: number,                       // counts up from 1 per bridge
  at: number,                       // ms since the epoch
  type: "joined"|"left"|"ready"|"done"|"blocked"|"error"|"exit"|"note",
  terminal, name, agent, kind, via, // the member, as in Member
  batch: number|null,               // the shepherd turn that delivered it;
                                    // null while buffered
  dropped?: true,                   // cleared by shepherd.stop, never delivered
  msg?: string,                     // done, blocked, error: the status msg
  turn?: number,                    // done: the member's turn
  reply?: string,                   // done: see below
  truncated?: true,                 // done: reply was cut to its last 4000 characters
  blocked?: "permission"|"question"|"auth",   // blocked: the OSC 7501 kind
  permissions?: { requestId: string, title: string,
                  options: { optionId: string, name: string, kind: string }[] }[],
                                    // blocked, kind permission, bridge member
  task?: "not sent",                // joined, ready: hc could not send the member
                                    // its first message (template body and task)
  reason?: string,                  // exit: hc's reason ("exited", "killed", ...)
                                    //       or "removed"
                                    // joined with task: why hc did not send
  exitCode?: number|null,           // exit
  enrichError?: string,             // fetching reply or permissions failed
  next?: Next,                      // done, --gsd, a TUI member of this machine
                                    // in a GSD project: see below; with --golden
                                    // a blocked on a question menu too
  nextError?: string,               // done, --gsd: working out next failed
  handled?: string                  // --golden: what the bridge did about it
                                    // without its agent; the event is a note
}
Next = {
  workflow: "core"|"path",
  root: string,                     // the project root (the git toplevel)
  phase: string|null,
  situation: string,                // core: smart-entry's situation;
                                    // path: "<phase>/<status>"
  action: "advance"|"hold"|"inbox"|"triage"|"answer"|"reply",
                                    // answer, reply: --golden only
  rule: string,                     // the policy rule that decided: "advance",
                                    // "gate-human", "stall", "rate-repo", ...
  reason: string,
  command?: string,                 // what to send: an advance's, or a gate's
  clear?: string,                   // advance: send this first ("/clear", "/new")
  input?: string,                   // advance: the input box's text (a suggested
                                    // prompt or the person's draft); probe it first
  fingerprint?: string,             // the router's state fingerprint
  reply?: string,                   // reply: the text ("Go with the recommended option.")
  handled?: string,                 // --golden: what it did ("advanced: /clear, then ...")
  goldenError?: string,             // --golden: it tried and failed; nothing more typed
  triage?: { class: string, confidence: number, rationale: string, backend: string }
         | { error: string, backend: string }
                                    // --golden --triage: the verdict on what golden
                                    // mode was about to answer; golden-veto on
                                    // prod_or_destructive or credentials
}
```

`reply` is the agent text of the member's last turn for a bridge and the
tail of the screen for a TUI member. A member whose status becomes
`working` or `idle` changes `members` and produces no event, with one
exception, `ready`. The shepherd's own terminal is never a member and
never the subject of an event.

A member started from a template gets the template's body and its task as
one first message, typed by hc once the program reports a status. A
program that reports none (a TUI behind a dialog) never gets it: hc gives
up after 60 s, records `first_message: {sent: false, reason}` on the
terminal and does not try again. The `joined` event of such a member
carries `task: "not sent"` and hc's `reason`. When the member then reports
its first status and that status is `idle`, one `ready` event follows,
also with `task: "not sent"`: the member is at its prompt and has no
task. A first status of `working` or `done` means the task arrived some
other way, and nothing follows. `ready` has no other use.

A shepherd started with `--gsd` asks the GSD rules (`src/gsd/next.ts`)
about every `done` of a TUI member on its own machine and puts their
answer on the event as `next`: a suggestion, which nothing types into
the member. A member that is not in a GSD project, or whose agent the
rules do not know (`claude-code`, `codex`), gets none; a bridge member
gets none either. When the answer is a cap (`rule` `stall`, `rate-repo`
or `rate-global`), the member carries `held` until a later `done` whose
answer is not a cap. `docs/design.md` ("GSD suggestions") has the rest.

With `--golden` as well, the bridge acts on the suggestion itself: it
advances (`/clear`, then the command), answers a question menu (a
`blocked` TUI member is asked about too), or replies to a prose question
that offers a recommended option. What it did is `handled`, on the event
and on its `next`; a menu it stopped on comes back as `action: "inbox"`,
rule `golden-menu-stopped`. `docs/design.md` ("Golden mode") has the
rest.

A `note` event is golden mode speaking on its own: its re-check of a
sibling hold (S2) found something other than the same hold. Its `reason`
is `re-checked after a sibling hold`. When the re-check acted it has
`handled` and `next`, and like any handled event it starts no turn.
When it did not act (a gate, a cap, an inbox answer, a failed act) it
has `next` and no `handled`, and it starts a turn as a `done` with that
answer would; a re-check that failed has `nextError`. A cap in its
`next` sets `held` as a `done`'s would. It goes out in order behind the
member's other events.

### Delivery

Events buffer apart from the turn queue. The buffer flushes when no turn
is running, no turn is queued, `paused` is false and the buffer holds an
event without `handled`: every buffered event goes into one turn with
source `event`. A handled event is a note: it starts no turn, waits in the
buffer for one that does, and counts in `Shepherd.pending`; the status
rule treats a buffer of notes alone as empty.
Prompts from `stdin`, `socket` and `task` therefore always run first.
`State.queued` and the `queue` notification do not count buffered events;
`Shepherd.pending` does.

### Event prompt

The text of an event turn, which the agent receives and `turn.start`
carries:

```
<swarm-events count="3">
<event type="done" terminal="t12" name="tests" agent="claude-acp" kind="bridge" via="child" turn="2">
All 119 tests pass.
</event>
<event type="blocked" terminal="t13" name="fix" agent="claude-acp" kind="bridge" via="child" blocked="permission" msg="Run rm -rf build">
<permission requestId="perm-4" title="Run rm -rf build">
<option id="allow" kind="allow_once">Allow</option>
<option id="reject" kind="reject_once">Reject</option>
</permission>
</event>
<event type="exit" terminal="t14" name="scout" agent="claude" kind="tui" via="adopted" reason="killed" code="1"/>
</swarm-events>
```

A member whose first message hc could not send, and the same member once
it is at its prompt:

```
<event type="joined" terminal="t15" name="ui" agent="claude-tui" kind="tui" via="child" task="not sent" reason="it never reported its status, so it may be showing a dialog; check its screen (hc read t15), then hc send t15"/>
<event type="ready" terminal="t15" name="ui" agent="claude" kind="tui" via="child" task="not sent"/>
```

A `--gsd` shepherd's `done` of a member in a GSD Core project:

```
<event type="done" terminal="t20" name="exec" agent="claude" kind="tui" via="child" turn="4">
<next action="advance" rule="advance" reason="Phase 4 of 7 · 0% · executing" command="/gsd-progress --next" clear="/clear" workflow="core" phase="04"/>
⏺ Plan 03 complete. All tests pass.
</event>
```

A `--golden` shepherd's note, delivered with the event that woke the agent:

```
<event type="blocked" terminal="t20" name="exec" agent="claude" kind="tui" via="child" blocked="question" msg="Which fruit?" handled="answered the menu: Which fruit? → Banana (Recommended)">
<next action="answer" rule="golden-menu" reason="golden path: Which fruit?" workflow="core" phase="04"/>
</event>
```

Rules:

- One `<swarm-events count="N">` block, N the number of events, events in
  buffer order (`id` ascending). A `blocked` on a permission is left out
  when the same terminal's next event in the batch is another one that
  carries its `<permission>` list: a member that asks for several things
  at once reports once per request, and the last report lists them all.
  The events left out are still in `State.shepherd.events`. Lines end with `\n`; no indentation; no
  trailing newline after the last line. After `</swarm-events>`, one line
  of the rule for `<next>` when an event without `handled` has one
  (`NEXT_HELP`), and one for notes when an event has `handled`
  (`HANDLED_HELP`), in that order.
- Every `<event>` has `type`, `terminal`, `agent`, `kind` and `via`, in
  that order with `name` after `terminal` when the member has one. Then,
  when present, in this order: `turn`, `blocked`, `msg`, `task`, `reason`, `code`
  (`exitCode`; left out when null), `truncated="true"`, `enrich-error`,
  `next-error` (`nextError`), `handled`.
  On a `done` event `msg` is left out.
- An event with no body is self-closing, with no space before `/>`. The
  body of `done` is the reply, on its own lines; an empty reply gives a
  self-closing element. An event with `next` (a `done`, or under
  `--golden` a `blocked`) starts its body with one
  self-closing `<next>` line, before the reply: `action`, `rule`, `reason`,
  `command`, `clear`, `input`, `reply` and `golden-error` (`goldenError`)
  when present, `workflow`, and `phase` unless it is
  null; `root`, `situation` and `fingerprint` stay out of the prompt. An
  event with `next` and no reply has a body of that line alone.
  The body of `blocked` is one `<permission>` element per pending request, each
  holding one `<option id kind>name</option>` line per option.
- Attribute values escape `&` as `&amp;`, `"` as `&quot;`, `<` as `&lt;`
  and `>` as `&gt;`; a run of whitespace that contains a line break
  becomes one space. Option names are escaped the same way.
- A reply is copied as it is, except that `</event` and `</swarm-events`
  inside it are written `&lt;/event` and `&lt;/swarm-events`, so a
  member's text cannot close the block, and `<next` followed by a
  non-word character is written `&lt;next`, so it cannot pass for the
  rules' suggestion.

## PTY behaviour

- stdin: each line is a `prompt`. Empty lines are ignored. Typed lines
  are echoed, by the tty or, on a real terminal, by the bridge itself
  (below), so the bridge does not print them again; prompts from
  `--task` or the socket print as `> text`, and so does a shepherd's
  event turn.
- Bracketed paste: the bridge enables it (`ESC [ ? 2004 h` after the
  banner, `ESC [ ? 2004 l` on exit). A paste (`ESC [ 200 ~` ... `ESC [ 201 ~`)
  is one prompt whatever it contains: inner newlines stay, outer whitespace
  is trimmed, an empty paste is ignored, text typed before the start marker
  on the same line begins the prompt, and the Enter hc presses afterwards is
  an empty line. hc's `<hc from="..." ...>text</hc>` wrapper around template
  bodies and `hc send` text is passed through as prompt text.
- stdout: the transcript as text. Agent text chunks stream as they arrive;
  thoughts are not printed; each tool call prints one line
  `[kind] title (status)` when it starts, and once more if it fails; each
  turn ends with a blank line and `-- <stopReason> --`. OSC 7501 reports
  go to stdout too. No JSON. Agent text is stripped of every control
  character except tab and newline before it reaches the PTY, so an agent
  cannot forge a status report.
- stdout on a real terminal (a tty, without `NO_COLOR` and without
  `HERDR_SWARM_PLAIN=1`): the same transcript made readable. The agent's
  markdown is styled as it streams, a word at a time (`src/render.ts`):
  `**bold**`, `` `code` ``, `# headings` and fenced code (a fence indented
  under a list item included) lose their marks and get a style, `[text](url)` prints its text, as an OSC 8 link when
  the target is `http(s)://` or `file://`. Lines wrap at word boundaries,
  a list item's under its text. Lists, tables and everything else pass
  through as written. Tool lines, echoed prompts and the start line are
  dim. A turn that ends with `end_turn` prints a blank line and no
  marker; any other stop reason prints a dim `-- <stopReason> --`. An
  idle bridge shows a prompt mark, `❯ `, which is erased when output
  that is not typed follows. When stdin is a terminal too, the bridge
  holds it in raw mode and echoes input itself (`LineEditor` in
  `src/stdin.ts`): typed text, a paste as its text without the paste
  marks the tty would print as `^[[200~`, and no other control sequence.
  Backspace and Ctrl-U edit the line (a wide character is erased by its
  two columns, `src/width.ts`), Ctrl-C ends the bridge as SIGINT
  does, arrows and other keys that send a sequence do nothing. The mode
  is given back at exit. The styles and the link sequences are the
  bridge's own, added after the agent's text was stripped. Nothing reads
  this text: clients use the socket, and `read` of a bridge formats the
  transcript from its state.
- Start: prints `herdr-swarm <version> · <agent> · <cwd> · port <port>`,
  and one `herdr-swarm: --model <value> not set: <why>` line (or
  `--effort`) for a start option the agent did not take.

## OSC 7501 mapping

| Event                                                       | Report                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------- |
| session ready, no turn                                      | `state=idle:app=<agent>`                                    |
| turn starts                                                 | `state=working:app=<agent>`                                 |
| turn ends, stopReason end_turn or cancelled, nothing queued | `state=done:app=<agent>`                                    |
| turn ends with another stopReason, nothing queued           | `state=done:app=<agent>:msg=<b64 stopReason>`               |
| `session/prompt` rejected                                   | `state=error:app=<agent>:msg=<b64 reason>`                  |
| permission held (parent mode)                               | `state=blocked:kind=permission:app=<agent>:msg=<b64 title>` |
| agent exit or protocol error                                | `state=error:app=<agent>:msg=<b64 reason>`                  |
| bridge exit                                                 | `state=clear`                                               |

`app` is the registry name.

With several permissions held the message is the title of the oldest,
then ` (+N more)`: it changes whenever the set does (a request added or
answered), so a reader that compares messages hears of a second request
with the same title. `working` returns when none is held.

A shepherd replaces the two "turn ends" rows and adds three. "Quiet"
means no member has status `working`, no event is buffered and none is on
its way (its details are being fetched, or a new child's `joined` is held
back); N is the number of working members, which can be 0.

| Event                                                    | Report                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| turn ends, nothing queued, not quiet                     | `state=working:app=<agent>:msg=<b64 "waiting on N agents">` (`waiting on 1 agent`) |
| N changes while waiting, no event on its way             | the same report with the new N                                                     |
| turn ends, nothing queued, quiet                         | as for a plain bridge (`done`, with the stopReason msg when it has one)            |
| the subtree goes quiet while waiting, nothing to deliver | the report the last turn's end would have made (`done`, or `error` when it failed) |
| `shepherd.stop`                                          | `state=idle:app=<agent>:msg=<b64 "stopped">`                                       |

When a turn ends with nothing queued and events are buffered that can be
delivered, there is no report: the event turn starts at once and reports
`working`. A turn that failed (`session/prompt` rejected) reports `error`
at once when turns are queued behind it, when events are about to be
delivered (the event turn's `working` follows it) or when the subtree is
quiet; otherwise the waiting report comes first and `error` follows when
the subtree goes quiet. The waiting report is made only at a turn's end: a
member that starts working while the shepherd reports `done` or `idle`
changes nothing until the next turn ends.

While a shepherd is stopped with no turn running, the `stopped` report
stands until a turn starts. Pause adds no row: held events are buffered
events, so a paused shepherd whose turn ends while it holds some reports
`waiting on N agents` (N can be 0) until `shepherd.resume`, and one that
holds none goes quiet as usual. A prompt that runs after `shepherd.stop`
ends the same way while the events of the interrupted members are held.
Every other row applies to a shepherd unchanged.

A client that waits for a shepherd to finish cannot go by `turn.end`
alone: the shepherd has settled when no turn is running or queued and its
status is not `working`.

## Errors

JSON-RPC error codes: `-32700` parse error, `-32600` invalid request,
`-32601` unknown method, `-32602` invalid params (also a `shepherd.*`
request to a bridge that is not a shepherd, a refused `shepherd.adopt`,
and a `config.set` with an unknown option or value), `-32603` internal (a handler threw), `-32001`
unauthorized, `-32002` unknown_request, `-32003` no_session (before
`session/new` succeeds or after close).
