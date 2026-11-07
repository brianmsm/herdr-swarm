# Bridge control protocol (v1)

Each `herdr-swarm run` process serves this protocol for one agent session.
Clients: the Herdr `acp` mod, `herdr-swarm ctl`, the MCP server (phase 2),
the A2A daemon (phase 3).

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

## Requests (client → bridge)

### `hello {token, client}`

Result: `{bridge: Bridge, state: State}`.

```
Bridge = { version, protocol: "1", terminal: string|null, agent: string, cwd: string,
           permissions: "bypass"|"parent", pid: number, port: number }
```

### `state`

Result: `State` (below).

### `prompt {text, images?}`

Queues a user turn. `images`: `[{mimeType, data(base64)}]`, optional.
Result: `{turn: number}` at once. The turn runs when the agent is idle;
turns run one at a time in order. `turn.start` and `turn.end` report
progress.

### `cancel`

Sends `session/cancel` for the running turn and drops queued turns.
Queued turns end with `stopReason` `cancelled`: their `turn.end` go out at
once, in order, before the running turn's own `turn.end`. Result: `null`.

### `answer_permission {requestId, optionId}`

Answers a pending request (parent mode). Result: `null`. Error
`-32002 unknown_request` when the id is not pending.

### `set_mode {modeId}`

Sends `session/set_mode`. Result: `null`.

### `close`

Cancels, sends `session/close` when the agent supports it, ends the agent
process, exits 0. Result: `null`, sent before exit.

### `kill`

Ends the agent process at once, exits 1. Result: `null`.

## Notifications (bridge → client)

### `update {update}`

The ACP `session/update` params verbatim (`sessionId`, `update`). Every
`sessionUpdate` variant passes through unchanged.

### `status {state, kind?, msg?}`

Mirrors the OSC 7501 report: `state` in `idle|working|blocked|done|error`.

### `queue {queued}`

Sent whenever the number of waiting turns changes.

### `turn.start {turn, text}` / `turn.end {turn, stopReason}`

`stopReason`: ACP's `end_turn|max_tokens|max_turn_requests|refusal|cancelled`,
or `error`.

### `permission.request {requestId, toolCall, options}`

Parent mode only. `toolCall` and `options` as ACP sends them.

### `permission.answered {requestId, optionId?, cancelled?}`

### `exit {code, reason}`

Last message before the bridge exits.

## State

The bridge keeps a merged snapshot so a client that connects late sees
everything. The transcript is bounded (2 MiB; oldest entries drop).

```
State = {
  status: { state, kind?, msg? },
  sessionId: string|null,
  turn: number,                     // last turn number started
  running: boolean,                 // a turn is in progress
  queued: number,                   // turns waiting
  transcript: Entry[],
  toolCalls: { [toolCallId]: ToolCall },   // latest merged ACP fields
  plan: PlanEntry[] | null,
  modes: { available: Mode[], current: string|null },
  commands: AvailableCommand[],
  pendingPermissions: PermissionRequest[],
  lastStopReason: string|null,
  error: string|null
}
Entry = { turn, role: "user"|"agent"|"thought"|"tool", text, toolCallId? }
// chunks merged per turn and role; a "tool" entry (text = title) marks where a
// tool call first appeared, so tool cards interleave with the text
```

`PlanEntry`, `Mode`, `AvailableCommand` are ACP's shapes. `ToolCall` is
ACP's `ToolCall` plus `turn`: the turn in which the call was first seen,
so a late client can place tool cards from the snapshot alone.

## PTY behaviour

- stdin: each line is a `prompt`. Empty lines are ignored. The tty echoes
  typed lines, so the bridge does not print them again; prompts from
  `--task` or the socket print as `> text`.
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
- Start: prints `herdr-swarm <version> · <agent> · <cwd> · port <port>`.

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

## Errors

JSON-RPC error codes: `-32700` parse error, `-32600` invalid request,
`-32601` unknown method, `-32602` invalid params, `-32603` internal (a
handler threw), `-32001` unauthorized, `-32002` unknown_request, `-32003`
no_session (before `session/new` succeeds or after close).
