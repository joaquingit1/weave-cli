import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cases = [
  ["endpoint binding", "auth.js", "routerUrl(explicitBaseUrl) !== saved.baseUrl", "routerUrl(explicitBaseUrl) === saved.baseUrl",
    "cli.test.mjs", "login verifies before saving"],
  ["worker tool permissions", "tools.js", "if (!worker)", "if (true)",
    "cli.test.mjs", "delegation runs bounded parallel workers"],
  ["parallel workers", "session.js", "Math.min(items.length, limit)", "Math.min(items.length, 1)",
    "cli.test.mjs", "delegation runs bounded parallel workers"],
  ["URL delimiters", "auth.js", 'url.href.includes("?") || url.href.includes("#")', "url.search || url.hash",
    "protocol.test.mjs", "router URLs are normalized"],
  ["computer scope activation", "session.js", "computerAccess ? this.options.workspace.withComputerAccess()", "false ? this.options.workspace.withComputerAccess()",
    "cli.test.mjs", "computer access opens structured tools"],
  ["outside Git scan", "workspace.js", "this.gitRoot && inside(this.root, path)", "this.gitRoot",
    "cli.test.mjs", "computer access opens structured tools"],
  ["private path validation", "workspace.js", "this.privatePaths.some((secret) => path === secret || path.startsWith(secret + sep))", "false",
    "cli.test.mjs", "computer access opens structured tools"],
  ["compact failure grouping", "terminal-view.js", "if (last > index)", "if (false)",
    "protocol.test.mjs", "consecutive tool failures"],
  ["copy across soft wraps", "terminal-selection.js", "part.slice(continuationIndent)", '"\\n" + part',
    "protocol.test.mjs", "terminal selections copy display cells"],
];
cases.push(["interrupted turn recovery", "session.js", "if (stats.effects.length)", "if (false)",
  "cli.test.mjs", "a turn that loses its stream"]);
if (process.platform === "darwin") {
  cases.push(["native sandbox by default", "workspace.js", "const scratch = unrestricted ? undefined", "const scratch = true ? undefined",
    "protocol.test.mjs", "default command sandbox"]);
  cases.push(["sandbox private paths", "sandbox.js", "(deny file-read* file-write* ${denies})", "",
    "protocol.test.mjs", "default command sandbox"]);
}
const temp = mkdtempSync(join(tmpdir(), "weave-mutants-"));
try {
  for (const file of ["dist", "test", "package.json"]) cpSync(file, join(temp, file), { recursive: true });
  symlinkSync(resolve("node_modules"), join(temp, "node_modules"), "junction");
  for (const [name, target, from, to, testFile, pattern] of cases) {
    const file = join(temp, "dist", target);
    const original = readFileSync(file, "utf8");
    assert.equal(original.split(from).length, 2, `Mutation anchor for ${name} must match once.`);
    try {
      writeFileSync(file, original.replace(from, to));
      const run = spawnSync(process.execPath, ["--test", "--test-name-pattern", pattern, join("test", testFile)], {
        cwd: temp, encoding: "utf8", timeout: 20_000,
      });
      if (run.error) throw run.error;
      assert.equal(run.status, 1, `Mutant survived: ${name}\n${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, /AssertionError/, `Expected the behavioral assertion to catch ${name}.`);
      process.stdout.write(`Caught mutant: ${name}\n`);
    } finally {
      writeFileSync(file, original);
    }
  }
  process.stdout.write(`${cases.length}/${cases.length} mutants caught.\n`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
