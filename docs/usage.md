# Command reference

## Run a task

| Command | Behavior |
| --- | --- |
| `weave-cli` | Open a terminal session. The default workspace is the current Git root or working directory. |
| `weave-cli "Inspect the cache invalidation path"` | Run a task once. The result goes to stdout and activity goes to stderr. |
| `weave-cli run --json "Inspect the cache invalidation path"` | Emit JSON Lines for the response, tools, routing, subagents, and usage. |
| `weave-cli run -` | Read the task from stdin. |
| `weave-cli --cwd <directory>` | Use that directory as the workspace boundary. |
| `weave-cli --read-only "Review the proposed changes"` | Inspect without file edits or shell commands. |
| `weave-cli --workers 2` | Set subagent concurrency to two. The default and ceiling are eight. |
| `weave-cli --no-save` | Keep the run out of session storage. |

The CLI reads workspace guidance from `AGENTS.md` or `AGENTS.override.md` along the path from the Git root to the starting directory. File lists and searches use Git ignore rules when a Git index is available.

## Connect to Router

```sh
weave-cli login
weave-cli status
```

`weave-cli login --no-browser` prints the setup URL. `--key-stdin` accepts a key from stdin. For temporary credentials, set `WEAVE_ROUTER_KEY` and `WEAVE_ROUTER_URL` in the same environment. Saved keys are tied to the endpoint they were validated against. `weave-cli logout` removes the saved key.

Configuration and session history live under `$XDG_CONFIG_HOME/weave-cli` or `~/.config/weave-cli`. Set `WEAVE_CLI_HOME` to use another directory. Router sends inference requests to the configured deployment and providers.

## Interactive controls

| Control | Behavior |
| --- | --- |
| `/` or Ctrl+P | Browse or search session commands. |
| `/model` | Pick Automatic routing or pin a coordinator model. |
| `/subagents` or Ctrl+G | Browse or focus subagents. Enter opens a transcript and Esc returns to the main chat. |
| `/permissions` | Choose an approval mode. |
| `/access` | Choose Workspace sandbox or Computer access. |
| `/themes` | Preview and save Peach Light or Dark. `--theme` sets the theme for one launch. |
| `/diff` | View workspace changes. |
| `/sessions` | Reopen a recent session. |
| Ctrl+O | Toggle expanded tool details. |
| Wheel or PgUp/PgDn | Scroll the transcript. Drag and press Ctrl+Y to copy a selection. |
| Ctrl+J | Add a line to the composer. |
| Enter or Tab during a turn | Queue a follow-up. Cancelling the active turn advances the queue. |
| Ctrl+C | Cancel the active turn or exit an idle session. |

Use `weave-cli sessions` for saved IDs, `weave-cli --continue` to reopen the latest session, or `weave-cli --resume <id>` for a specific one.

## Permissions and workspace access

| Mode | Behavior |
| --- | --- |
| Approve commands | Allow edits in the selected scope and review each shell command. This is the default. |
| Approve edits | Review edits and commands that request write access. Other commands use a read-only workspace. |
| Full permissions | Allow edits and commands within the selected scope without prompts. |

Workspace sandbox uses Seatbelt on macOS and bubblewrap on Linux. Sandboxed commands can run any installed tool and read files anywhere on the computer, except private account data such as SSH keys, cloud and registry credentials, shell history, and the Weave CLI config. They write only to the workspace and a temporary directory, cannot modify `.git`, and have no network access. Linux shell execution requires bubblewrap and kernel support for its namespaces. Computer access uses your OS account permissions for commands and lets the coordinator inspect explicit paths outside the workspace. Enable it with `/access` or `--unsafe-shell`. Structured file tools exclude private account data, and subagents use read-only workspace tools.
