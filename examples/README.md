# Examples

Starting points for the two user config files. Both use placeholder paths
and hosts; nothing here is a credential.

| File | Goes to | Read |
| --- | --- | --- |
| [agents.json](agents.json) | `~/.config/herdr-swarm/agents.json` (or `$HERDR_SWARM_CONFIG`) | [Registry](../README.md#registry) |
| [remotes.json](remotes.json) | `~/.config/herdr-swarm/remotes.json` (or `$HERDR_SWARM_REMOTES`) | [The client](../README.md#the-client) |

## Try one without touching live config

Point the variable at a copy. `herdr-swarm agents` only reads the file, so
this is safe to run anywhere:

```sh
HERDR_SWARM_CONFIG="$PWD/examples/agents.json" herdr-swarm agents --json
```

`my-agent` shows as not installed until `/path/to/my-agent/bin/my-agent`
exists; `claude-acp` keeps the built-in command and only adds its env.

## Adapt them

1. Copy the file to a scratch path, edit it there, and keep a copy you
   control.
2. To install it, create the config directory and copy only where no config
   exists yet: `mkdir -p ~/.config/herdr-swarm`, then
   `cp -n examples/remotes.json ~/.config/herdr-swarm/remotes.json`.
   `-n` does not overwrite a file you already have.
3. Replace every `/path/to/...` and `example` host with your own.

Field rules that matter here:

- `agents.json` merges field by field over the built-in agents. A
  `null` value removes a field, or the whole agent when it is the entry
  itself (`"gemini": null`).
- A user entry needs a `command` unless it is patching a built-in one.
- `remotes.json` needs a `url` per remote. Prefer `tokenFile` over an
  inline `token`, so the secret stays out of the config file itself.

## Token files

Write the token as one line with your editor, so it does not land in shell
history:

```sh
umask 077
mkdir -p ~/.herdr
${EDITOR:-vi} ~/.herdr/lab.token
chmod 600 ~/.herdr/lab.token
```

Keep token files out of the repository.

## Remote pane walkthrough

With a `lab` machine in `hc machine ls` and herdr-swarm installed there
(`script/install-remote lab`):

1. Start the agent on the machine: `herdr-swarm spawn claude-acp --on lab
   --task "..."`. It prints a terminal such as `lab/t7`.
2. Open a pane on it from Herdr:

   ```sh
   herdr-app do tab.new --name "lab agent" --mod acp --props '{"terminal":"lab/t7"}'
   ```

   The pane starts `herdr-swarm tunnel lab/t7` in a terminal here, so it
   needs ssh to `lab`. The [Machines](../README.md#machines) section has
   the details.
3. Read its latest reply without a pane: `herdr-swarm read lab/t7 --agent`.

## Mock bridge (no agent, no machine)

To develop a mod without any agent, run the mock bridge inside Herdr from
the repository root:

```sh
hc run --bg --label herdr.space=<id> --label herdr.tab=<id> -- node tools/mock-bridge.mjs
```

It speaks [docs/bridge-protocol.md](../docs/bridge-protocol.md) and streams
a canned turn for each prompt; see the header of `tools/mock-bridge.mjs`.
