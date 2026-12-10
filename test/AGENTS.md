# test

## Layout

- `helpers.ts`: `makeSandbox` (temp `HOME`, work dir, a registry file whose
  agent `fake` is the fake agent, every `HC_*` variable removed),
  `startBridge` and `connectBridge` (a real `herdr-swarm run` process and a
  socket client), `TestClient`. `CLI` is `src/cli.ts`, or the built
  bundle with `HERDR_SWARM_TEST_BUNDLE=1` (CI sets it, after its Build
  step; run `script/build` first when setting it by hand).
- `fake-agent.ts`: a scripted ACP agent over stdio. Its behaviour is set by
  `FAKE_*` environment variables, listed in its header comment. It offers
  four config options (`model` in two groups, `reasoning` as its effort,
  `mode`, the boolean `fast`), listed there too.
- `helpers.ts` also has `DIALOG`, a program that shows a dialog and prints
  the bytes typed at each Enter, for the `keys` tests, and `MENU`
  (`menuArgv`), a scripted Claude Code AskUserQuestion dialog that redraws
  on each key, for the `answer_menu` tests, and `INPUT_BOX`
  (`inputBoxArgv`), Claude Code's input box holding a suggestion or a
  draft, for the `command` tests.
- `fake-hc.ts`: `startFakeHc`: an in-process fake herdr-core plus the `hc`
  shim it writes into the sandbox's `bin/`. Simulates terminals, labels,
  templates and machines (`--on`, `machine/tX`, `exec`, `file read`, `file write`,
  `machine ls`, a machine marked `via`), with and without herdr-swarm installed there. A template
  program that reports no status within `fake.settings.statusWaitMs` gets
  `first_message: {sent: false, reason}` and never its first message.
  `hc keys` types each key's bytes and records its name in the terminal's
  `keys`. `hc send` wraps the text in `<hc from=...>` only when the caller has
  an `HC_TERMINAL_ID`, as hc does. Serves
  `hc events` as a stream fed by every change it makes, and finishes a
  killed or exited terminal's descendants. `fake.eventStreams()` lists the
  open streams; `fake.endEventStreams()` cuts them like a core restart.
- `fake-hc.test.ts`: the fake's event stream through the `hc` shim:
  snapshot, each event type, the filters, the kill cascade.
- `shepherd.test.ts`: the `Watcher` in process against the fake hc, with
  probe programs (TUI members), template programs and real bridges as
  members; with `--gsd`, a fake `GsdAdvisor`: `next`, `nextError`,
  `held` and the advance recorded in `Caps`.
- `render.test.ts`: `MarkdownStream` alone: styles, links, wrap. The bridge
  suites run on pipes, so they see the plain transcript.
- `resume.test.ts`: native list pagination, replay, continuation and duplicate/failed load guards.
- `bridge.test.ts`: the bridge end to end over its socket and PTY, and
  its config options: `State.config`, `config.set`, `--model` and
  `--effort`, the agent record.
- `bridge-shepherd.test.ts`: a `--shepherd` bridge in a fake hc terminal
  with probe and bridge members: event turns, batching, the status rule,
  `wait` on a shepherd; pause and resume, Stop, every exit path's cleanup,
  adopt and release over the socket, the `stop|adopt|release` commands;
  `--gsd` refused without `--shepherd`; and the event prompt's text,
  `<next>` included.
- `swarm.test.ts`: the swarm library and `ls` against the fake hc,
  `command` (untagged send, the input-box probe) included, and the
  `spawn --template` CLI end to end. `template.test.ts`: the template
  file, the command parse, the flag merge and the prompt framing,
  as a unit suite.
- `mcp.test.ts`: the MCP server through an MCP client over stdio.
  `mcp-shepherd.test.ts`: the same in shepherd mode, as the agent of a
  real `--shepherd` bridge: the tool list, the instructions, the `spawn`
  default, `adopt` and `release`, the member marks in `list`; a second
  client with `HERDR_SWARM_GSD=1` for the `<next>` lines.
- `ops.test.ts`: the CLI ops' JSON. `remote.test.ts`: driving a fake
  machine, a shepherd there included. `install-remote.test.ts`:
  `script/install-remote` against one.
- `tunnel.test.ts`: `herdr-swarm tunnel` as a terminal of the fake hc and
  as a process outside it, against a real bridge on the fake machine,
  with a stand-in ssh (`HERDR_SWARM_SSH`) that pipes its stdio to the
  port `-W` names: `hello` through the tunnel, the labels and token
  file, the exit with the bridge, the refusals (`via` machine, unknown
  machine, local address, ended terminal) and the mods' `noTunnel`
  saying the same, the exit after three failed ssh connections (the
  stand-in fails while the file `FAKE_SSH_FAIL` names exists), the
  labels gone from a shell that outlives the tunnel, the connection cap.
  Also: an ssh program that cannot run (`HERDR_SWARM_SSH` names a missing
  file) ends the tunnel after three connections, each failure counted
  once, with the `cannot run` diagnostic last; a bridge whose token file
  is missing or empty fails with a clear error and leaves no local token
  file; SIGTERM with a forwarded connection open kills its ssh (the stand-in
  records each pid in `FAKE_SSH_PIDS`), removes the token file and closes
  the client, and the bridge stays live.
- `a2a-server.test.ts` (in-process daemon, SDK client over a real port),
  `a2a-client.test.ts` (against a scripted SDK server), `a2a-cli.test.ts`
  (`start`/`status`/`stop` under the fake hc).
- `acp-history.test.ts`: the ACP pane's bounded history window, navigation
  coverage and overlap, anchors under streaming/eviction and lossless text
  paging (including UTF-16 boundaries), without a native window.
- `mock-bridge.test.ts`: `tools/mock-bridge.mjs` as a process in the
  sandbox home, with and without `--shepherd`, and the shepherd mod's
  `Model` (`mods/shepherd/bridge.js`, imported at run time) folded from
  the mock's notifications against its `state`; the acp mod's `Model` and
  `eventSummary` (`mods/acp/bridge.js`) on the mock's event turns; the
  mock's `config.set` and both mods' `config` folding and `configOption`;
  the mock's `next` and `held` (mock-3's stall).
- `gsd-*.test.ts`: `src/gsd` case for case against shepherd's Python
  suites, with `gsd-helpers.ts` faking the runner and fs and the fixtures in
  `fixtures/gsd/`; nothing runs git, node or python3. `gsd-menu.test.ts`
  drives the answerer against an in-process fake TUI. `gsd-next.test.ts`
  covers `next.ts`: `nextFor` on faked projects, the caps, `wantsClear`.
  `gsd-corpus.test.ts` covers `corpus.ts` and `triage-eval` against case files in a temp dir.
  `gsd-io.test.ts` is the exception: it runs the real runner (`nodeRunner`) on `node`.
  `gsd-golden.test.ts` covers `golden.ts`: each act and guard against
  fake `GoldenActs`. `bridge-shepherd.test.ts` runs a `--golden` bridge
  end to end: a git checkout with the GSD marker, a stand-in
  `gsd-tools.cjs` in the sandbox home, `inputBoxArgv` as the member.
- `stdin`, `state`, `osc`, `registry`, `ctl`, `handlers`, `util`: unit suites.
- `replay-media.test.ts`: typed media and Codex historical wrappers, ordered
  summary names, bounds and image-only rows; resume tests cover the bridge.
- `preview-ledger.test.ts`: durable per-turn records, concurrent writes, bridge
  identity isolation, metadata-only persistence, expiry and path safety.
- `attachment-preview.test.ts`: bridge-incarnation turn association,
  summary rendering, preview ownership/expiry and bounded raster creation.
- `clipboard.test.ts`: structured file URI validation, owned temporary
  cleanup, byte-preserving small images and optional native reduction
  of oversized PNGs across the aggregate image budget.
- `prompt-files.test.ts`: attachment validation, size bounds, path/URI
  encoding, capability negotiation and exact ACP prompt blocks through the
  fake agent, without retaining media bytes in snapshots.
- `paths.test.ts`: `ensureNodeOnPath` against shell scripts named `node`
  in temp dirs: one that starts, one that aborts.
- `mcp-env.test.ts`: every `HERDR_SWARM_*` variable the source reads is
  passed to the MCP server or listed as not the server's.
- `mods.test.ts`: the code the mods copy from each other (`Connection`,
  `call`, `configOption`, `labelShepherd`, `noTunnel`, `spinner.svg`) is the same in every copy. Also:
  `tools/mock-bridge.mjs` answers every method `src/bridge.ts` does.
- `mod-transport.test.ts`: fragmented JSON-RPC, multi-megabyte responses,
  split UTF-8, pending requests and socket close races, plus the ACP and
  Shepherd watchdog schedule using the actual mod code and fake sockets.

## Conventions

- Tests never touch the real `hc`, `~/.herdr` or `~/.config`: build the
  environment from `makeSandbox().env` and pass it to `startFakeHc` and to
  every child process.
- The fake hc records every command line it dispatched
  (`fake.state.commands`, `fake.machine(name).commands`): assert on those
  to check which route was taken.
- A new `hc` command or flag used by `src/` needs the fake to implement it
  first; an unknown command fails the test, by design.
- Suites start real processes; the vitest timeout is 30 s per test and
  hook.
- New fake-agent behaviour is a new `FAKE_*` variable, documented in the
  header comment.
