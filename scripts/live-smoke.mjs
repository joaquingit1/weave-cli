import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const key = process.env.WEAVE_ROUTER_KEY;
if (!key) throw new Error("Set WEAVE_ROUTER_KEY to run the hosted smoke test.");
const endpoint = process.env.WEAVE_ROUTER_URL ?? "https://router.weaveos.com";
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const archive = resolve(process.argv[2] ?? `weave-coding-cli-${version}.tgz`);
const temp = mkdtempSync(join(tmpdir(), "weave-live-"));
const cwd = join(temp, "fixture");
const install = join(temp, "install");
const config = join(temp, "config");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const env = { PATH: process.env.PATH, HOME: temp, WEAVE_CLI_HOME: config, NO_COLOR: "1" };

function run(command, args, input) {
  const result = spawnSync(command, args, {
    cwd, env, input, encoding: "utf8", timeout: 120_000,
  });
  process.stdout.write((result.stdout ?? "").replaceAll(key, "[redacted]"));
  process.stderr.write((result.stderr ?? "").replaceAll(key, "[redacted]"));
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${args[0] ?? command} failed.`);
  return result;
}

try {
  mkdirSync(cwd);
  writeFileSync(join(cwd, "pagination.txt"), "page=0\n");
  writeFileSync(join(cwd, "check.cjs"),
    "if (require('node:fs').readFileSync('pagination.txt', 'utf8') !== 'page=1\\n') process.exit(1); console.log('PAGINATION_OK');\n");
  run(npm, ["install", "--global", "--prefix", install, "--ignore-scripts", "--no-audit", "--silent", archive]);
  const cli = join(install, "bin", "weave-cli");
  run(cli, ["--version"]);
  run(cli, ["login", "--key-stdin", "--base-url", endpoint], key + "\n");
  run(cli, ["status"]);
  const result = run(cli, ["--allow-shell", "--workers", "2", [
    "Call delegate once with two parallel workers.",
    "Ask a fast worker to read pagination.txt and report its current value.",
    "Ask a quality worker to read check.cjs and report the expected value.",
    "Then update pagination.txt with edit_file, run node check.cjs, and report whether it passed.",
  ].join(" ")]);
  assert.equal((result.stderr.match(/\/ started\b/g) ?? []).length, 2, "Expected one batch with two workers.");
  assert.equal((result.stderr.match(/\/ finished\b/g) ?? []).length, 2, "Expected both routed workers to finish.");
  assert.match(result.stderr, /run command\s+node/);
  assert.equal(readFileSync(join(cwd, "pagination.txt"), "utf8"), "page=1\n");
  run(process.execPath, ["check.cjs"]);
  run(cli, ["logout"]);
  assert.throws(() => readFileSync(join(config, "auth.json")), { code: "ENOENT" });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
