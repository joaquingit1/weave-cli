import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const testFiles = readdirSync("test").filter((name) => name.endsWith(".test.mjs"))
  .map((name) => join("test", name));

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: "inherit", ...options });
}

run(npm, ["run", "check"]);
run(npm, ["run", "build"]);
run(process.execPath, ["--test", "--experimental-test-coverage", ...testFiles]);
run(process.execPath, ["scripts/mutation-check.mjs"]);
run(npm, ["audit", "--audit-level=moderate"]);

const dest = mkdtempSync(join(tmpdir(), "weave-verify-"));
try {
  const manifest = JSON.parse(run(npm, ["pack", "--json", "--pack-destination", dest], {
    stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }))[0];
  assert.ok(manifest.files.some((entry) => entry.path === "npm-shrinkwrap.json"), "Release tarball needs its dependency lock.");
  const prefix = join(dest, "installed");
  run(npm, ["install", "--prefix", prefix, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", join(dest, manifest.filename)]);
  run(npm, ["audit", "--prefix", prefix, "--omit=dev", "--audit-level=moderate"]);
  const entry = join(prefix, "node_modules", manifest.name, "dist", "cli.js");
  const isolatedEnv = { PATH: process.env.PATH, HOME: dest, WEAVE_CLI_HOME: join(dest, "config") };
  const version = run(process.execPath, [entry, "--version"], { env: isolatedEnv, stdio: "pipe", encoding: "utf8" });
  assert.equal(version.trim(), manifest.version);
  const help = run(process.execPath, [entry, "--help"], { env: isolatedEnv, stdio: "pipe", encoding: "utf8" });
  assert.match(help, /weave-cli login/);
  assert.equal(JSON.parse(readFileSync(join(prefix, "node_modules", manifest.name, "package.json"), "utf8")).bin["weave-cli"], "dist/cli.js");
  process.stdout.write(`Fresh package install verified for ${manifest.name}@${manifest.version}.\n`);
} finally {
  rmSync(dest, { recursive: true, force: true });
}

const files = [
  ".github/workflows/ci.yml", ".gitignore", "package.json", "npm-shrinkwrap.json", "tsconfig.json",
  "README.md", "LICENSE", "CONTRIBUTING.md", "CHANGELOG.md", "docs/usage.md", "docs/architecture.md",
  ...readdirSync("examples/pagination").map((file) => join("examples/pagination", file)),
  ...["src", "test", "scripts"].flatMap((directory) => readdirSync(directory).map((file) => join(directory, file))),
].sort();
const hash = createHash("sha256");
for (const file of files) {
  const contents = readFileSync(file, "utf8");
  assert.ok(contents.endsWith("\n"), `${file} is missing its final newline.`);
  for (const [index, line] of contents.split("\n").entries()) {
    assert.doesNotMatch(line, /[ \t]+$/, `${file}:${index + 1} has trailing whitespace.`);
  }
  hash.update(file + "\0" + contents + "\0");
}
process.stdout.write(`Source SHA-256 ${hash.digest("hex")}\n`);
