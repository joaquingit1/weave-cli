# Contributing

Install Node.js 22 or newer and run:

```sh
npm ci
npm run build
node dist/cli.js --help
```

Use `npm test` for the local suite. Before sending a change, run `npm run verify` for types, integration tests, mutation checks, dependency auditing, and a fresh install smoke test. The standard tests use a loopback Router fixture.

When reporting a problem, include the CLI version, OS, Node.js version, and the smallest prompt or fixture that reproduces it. Redact your Router key and private repository content. Terminal screenshots are helpful for layout and input issues.

For a hosted smoke test of a tarball, set `WEAVE_ROUTER_KEY` in your environment and run `node scripts/live-smoke.mjs <tarball>`. It uses a disposable fixture and validates authentication, delegation, editing, and a command result.
