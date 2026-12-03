<h1 align="center">Weave CLI</h1>

<p align="center">A terminal coding agent with per-task model routing.</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#pagination-demo">Demo</a> ·
  <a href="docs/usage.md">Docs</a> ·
  <a href="https://github.com/joaquingit1/weave-cli/releases">Releases</a>
</p>

<p align="center">
  <a href="docs/screenshots/session.png"><img src="docs/screenshots/session.png" width="100%" alt="Peach Light session showing two routed subagents, the one-line pagination fix, and passing tests"></a>
</p>

## Quick start

Install on macOS or Linux with Node.js 22 or newer. Sign in with a Weave Router inference key.

```sh
npm install -g https://github.com/joaquingit1/weave-cli/releases/download/v0.6.3/weave-coding-cli-0.6.3.tgz
weave-cli login
```

Run `weave-cli` from your project. Type `/` to find commands or press <kbd>Ctrl</kbd>+<kbd>P</kbd> to open the command palette. See the [usage guide](docs/usage.md) for self-hosted Router setup, model selection, and permissions.

[![Weave CLI in Peach Light, showing the outlined W and the session composer](docs/screenshots/hero.png)](docs/screenshots/hero.png)

## How routing works

The coordinator can hand off independent investigations and run up to eight subagents in parallel. [Weave Router](https://github.com/weave-os/router) selects a model for each subagent. The coordinator uses their findings to edit files and run checks, with shell commands requiring approval by default.

Open a subagent in the sidebar to see its model, file reads, and findings. Press <kbd>Ctrl</kbd>+<kbd>O</kbd> to expand tool output in any transcript.

## Pagination demo

The screenshot at the top comes from a live run of this example. Two subagents inspected the pagination function and its tests. The coordinator fixed the offset and ran `node --test`. Both tests passed.

[Run the example](examples/pagination/README.md) · [Inspect a subagent transcript](docs/screenshots/subagent.png) · [See the approval prompt](docs/screenshots/approval.png)

## Development

```sh
git clone https://github.com/joaquingit1/weave-cli.git
cd weave-cli
npm ci
npm run build
node dist/cli.js --help
```

See the [architecture](docs/architecture.md) for the agent loop and tool boundaries, or [contributing](CONTRIBUTING.md) for the verification commands.

Weave CLI is an independent project licensed under [Apache 2.0](LICENSE).
