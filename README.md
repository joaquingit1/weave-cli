# Weave CLI

A standalone coding agent for the terminal, powered by [Weave Router](https://github.com/weave-os/router).

Give the coordinator a task. It can investigate in parallel, show the model and tool activity in each subagent's transcript, then make and verify the change in your workspace.

[Install](#install) · [Try a task](#try-a-task) · [Command reference](docs/usage.md) · [Architecture](docs/architecture.md)

![Peach Light terminal session showing a pagination fix, passing tests, and routed subagents](docs/screenshots/session.png)

## Install

Use Node.js 22 or newer on macOS or Linux. You'll need a Weave Router inference key for live coding sessions.

```sh
npm install -g https://github.com/joaquingit1/weave-cli/releases/download/v0.6.3/weave-coding-cli-0.6.3.tgz
weave-cli login
weave-cli status
```

Login opens the Weave setup page and prompts for an inference key. An existing `rk_` key works. For a self-hosted Router, run `weave-cli login --base-url http://127.0.0.1:8080`. The [command reference](docs/usage.md) covers environment variables and unattended use.

### Build from source

```sh
git clone https://github.com/joaquingit1/weave-cli.git
cd weave-cli
npm ci
npm run build
node dist/cli.js --help
```

## Try a task

Start in a repository and enter a task to work interactively:

```sh
weave-cli
```

For a read-only run, try:

```sh
weave-cli --read-only "Trace how pagination works and identify the boundary conditions."
```

The [pagination walkthrough](examples/pagination/README.md) reproduces the workflow shown above in a disposable workspace.

## Inside a session

- **Routing.** Automatic routes through Weave Router. Use `/model` to pin the coordinator to an available model. Subagents still route independently.
- **Subagents.** Open a separate transcript from the sidebar or `/subagents`. Up to eight run concurrently. Extra assignments wait for a slot.
- **Tool activity.** See the reads, changes, and command results behind an answer. Press Ctrl+O to expand retained output.
- **Approvals.** Review shell commands by default. `/permissions` changes when edits and commands need approval. `/access` changes the workspace boundary.
- **Sessions.** Queue follow-ups while a turn runs. Use `weave-cli --continue` to reopen a session, or `weave-cli run --json` for structured output.

## Screenshots

All captures use Peach Light. The task screenshots come from a hosted Router run against the pagination example.

<details>
<summary>Welcome screen</summary>

![Peach Light welcome screen showing the outlined W and the empty composer](docs/screenshots/welcome.png)

</details>

<details>
<summary>Command approval</summary>

![Command review for node --test displayed below the pagination edit](docs/screenshots/approval.png)

</details>

<details>
<summary>Routed subagent transcript</summary>

![A separate subagent transcript showing the assignment, selected model, file read, and findings](docs/screenshots/subagent.png)

</details>

## Development

Run `npm run verify` to check types, run the tests and mutation checks, audit dependencies, and test a fresh tarball install. See [CONTRIBUTING.md](CONTRIBUTING.md).

Weave CLI is an independent project that integrates with [Weave Router](https://github.com/weave-os/router). The source is distributed under the [Apache 2.0 license](LICENSE).
