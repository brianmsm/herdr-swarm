# mods

Herdr mods: JavaScript that describes native GPUI elements. The mod contract
(elements, the `herdr` module, rules) is `~/.config/herdr-app/AGENTS.md`,
with `gpui-kit.d.ts` and `herdr.d.ts` beside it; Herdr rewrites them on
every start, so read them there.

## Layout

- `acp/`: the agent pane over one bridge. `main.js` is the UI; `bridge.js`
  is the socket `Connection` and the `Model` that folds notifications into
  a transcript, with `eventSummary` for the card of a shepherd's event
  turn and `configOption` for the header's model and effort chips.
  `history.js` is the pure bounded history navigation and detail paging
  policy, tested independently of GPUI. Props
  `{ terminal }` attach, `{ spawn: {...} }` starts a bridge in the pane's
  tab (`spawn.shepherd`: with `--shepherd`; `spawn.model`, `spawn.effort`:
  with `--model`, `--effort`). In a space on another machine, and for
  `{ terminal: "<machine>/tX" }`, the bridge is on that machine and the
  pane connects through a `herdr-swarm tunnel` terminal it starts here
  (`ensureTunnel`); the other mods do not. It ends only a tunnel it
  started (`tunnelOwn`, kept in its localStorage record), and starts no
  agent on a machine no tunnel reaches (`noTunnelTo`, over `noTunnel`
  in `bridge.js`). The composer stages local file paths using
  `pickFiles` and external file drops; it sends only after explicit submit
  and when the snapshot advertises `fileAttachments`. `attachments.js`
  is display-only metadata for acknowledged turns of the same bridge;
  small previews are native local image assets, and `acp-preview` opens
  the enlarged copy in a dialog.
- `acp-new/`: the spawn dialog; opens an `acp` tab with `spawn` props.
  Its Model and Effort selectors read the chosen agent's record,
  `~/.herdr/swarm/agents/<agent>.json`. Props `{ shepherd: true }` open
  it with the Shepherd switch on. From a space on another machine
  (`SpaceInfo.machine`) the agents, the records and the folder are that
  machine's (`exec` and `readTextFile` with `on`), and the mock is left out;
  on a machine no tunnel reaches (`noTunnel`) it says so and Spawn is off.
- `swarm/`: the swarm board, built on Herdr's live `terminals()`;
  `bridge.js` is a one-shot `call` per action. `treeOf` in `main.js`
  places adopted terminals under their shepherd.
- `shepherd/`: the console of one shepherd. `main.js` is the UI and, with
  props `{ adopt }`, its own Adopt popup; `bridge.js` is the `Connection`,
  the one-shot `call` (a member's bridge, the popup's adopt) and the
  `Model` that folds `State.shepherd`, `State.config` and the
  `shepherd.*` and `config` notifications.
  Props `{ terminal }` attach; without props it finds the live shepherds.
- Each folder: `main.js`, `mod.json`, `jsconfig.json` (committed),
  `gpui-kit.d.ts` (written by Herdr, ignored).

## Conventions

- A mod folder is self-contained: `script/install` copies each folder to
  `~/.config/herdr-app/mods/<name>/`, so a mod cannot import from another
  folder or from `src/`. Shared code (`Connection`, `call`,
  `configOption`, `labelShepherd`, `noTunnel`, `spinner.svg`) is copied; `test/mods.test.ts` fails when
  the copies differ.
- The repo is the source. Edit here, then `script/install`; Herdr does not
  hot-reload symlinked folders, and edits in the installed copy are lost.
- Mods find a bridge by the `herdr.swarm.port` label on its terminal and
  read its token from `~/.herdr/swarm/<terminal>.token`. For a bridge on
  another machine the `acp` pane takes both from its tunnel's terminal
  instead: the `herdr.swarm.tunnel.port` label and that terminal's token
  file. They speak
  `docs/bridge-protocol.md`; a protocol change updates every `bridge.js`
  and `tools/mock-bridge.mjs`.
- Plain JS with JSDoc types under a strict `jsconfig.json`; not linted or
  formatted by eslint or prettier.
- To check the mods without touching the live setup, run
  `script/check-mods [name...]`: it copies each mod to a scratch folder,
  runs `herdr-app check <copy>` (loads it once and writes `gpui-kit.d.ts`
  there), then `tsc -p <copy>/jsconfig.json`. CI has no Herdr and does
  not run it. `script/lint`
  type-checks a mod only when its `gpui-kit.d.ts` is present in the repo
  folder.
- `herdr-app check` renders the initial state only. Try the mod in Herdr
  too, against `tools/mock-bridge.mjs` (agent `mock` in the spawn dialog,
  with the Shepherd switch on for `--shepherd`: the console and the event
  card) when no real agent is needed. To check a later state without Herdr, patch the scratch
  copy's `init` to set that state and run `herdr-app check --print-spec`
  on it. For the ACP history renderer, run
  `node tools/bench-transcript.mjs --baseline /path/to/clean/checkout`
  to compare synthetic 100–5,000-item snapshots, including expanded
  command, output, diff and oversized-message states. It uses scratch
  copies and no live agent. Counts, description bytes and native check
  times are construction/materialization metrics, not frame-rate tests.
- All mods use `"place": "none"`: Herdr 0.1.14 does not dock a mod from its
  `mod.json` into shipped layouts. They are opened as panes, tabs or
  dialogs, or docked by a personal layout (`script/dock-swarm`).
