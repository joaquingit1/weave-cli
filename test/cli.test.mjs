import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

export const run = promisify(execFile);
export const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("help works before sign-in", async () => {
  const result = await run(process.execPath, [cli, "--help"]);
  assert.match(result.stdout, /weave-cli login/);
  assert.match(result.stdout, /weave-cli "prompt"/);
});

test("invalid or incompatible permission settings fail before inference", async (t) => {
  const f = await fixture(t);
  for (const args of [
    ["--permissions="],
    ["--permissions", "edit"],
    ["--read-only", "--permissions", "full"],
    ["--allow-shell", "--permissions", "commands"],
    ["--permissions", "edits", "--unsafe-shell"],
  ]) {
    const result = await execute([...args, "Fixture"], f, { env: { WEAVE_ROUTER_KEY: key } });
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, /permissions|sandboxed commands/);
  }
  assert.equal(f.calls.length, 0);
});

test("an explicit model selection refuses a mismatched routed response", async (t) => {
  const { Router } = await import("../dist/router.js");
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.headers["x-weave-force-model"], "test/selected");
    responseStream(res, [text("A different model replied.")], { model: "test/other" });
  });
  const router = new Router({ baseUrl: f.url, key });
  await assert.rejects(router.complete({
    messages: [{ role: "user", content: "Fixture" }], tools: [], system: "", thread: "test-thread",
    preference: "fast", worker: false, forcedModel: "test/selected", signal: AbortSignal.timeout(5000),
    onModel() { assert.fail("Unexpected model should not be accepted."); },
    onText() { assert.fail("Unexpected response should not reach the transcript."); },
  }), /Router served test\/other instead of the selected model test\/selected/);
});

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";

const key = ["rk", "fixture"].join("_");
const tool = (name, input, id = name) => ({ type: "tool_use", id, name, input });
const text = (value) => ({ type: "text", text: value });

function responseStream(res, blocks, { model = "fixture-model", stop, complete = true } = {}) {
  const event = (body) => {
    res.write(`event: ${body.type}\r\ndata: ${JSON.stringify(body)}\r\n\r\n`);
  };
  const stopReason = stop ?? (blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn");
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Router-Model": model });
  event({
    type: "message_start",
    message: {
      id: "msg_fixture", model: "wire-model", role: "assistant", type: "message",
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 },
    },
  });
  for (const [index, part] of blocks.entries()) {
    if (part.type === "text") {
      event({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      event({ type: "content_block_delta", index, delta: { type: "text_delta", text: part.text } });
    } else {
      const { input, ...block } = part;
      event({ type: "content_block_start", index, content_block: { ...block, input: {} } });
      const json = JSON.stringify(input);
      const middle = Math.floor(json.length / 2);
      for (const partial_json of [json.slice(0, middle), json.slice(middle)]) {
        event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
      }
    }
    event({ type: "content_block_stop", index });
  }
  event({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
  if (complete) event({ type: "message_stop" });
  res.end();
}

async function fixture(testContext, inference = async (_req, res) => responseStream(res, [text("OK")])) {
  const root = await mkdtemp(join(tmpdir(), "weave-tests-"));
  const workspace = join(root, "workspace");
  const config = join(root, "config");
  await mkdir(workspace);
  const calls = [];
  const faults = [];
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
      const call = { url: req.url, headers: req.headers, body };
      calls.push(call);
      if (req.url === "/health") { res.end("ok"); return; }
      if (req.headers["x-weave-router-key"] !== key) { res.writeHead(401).end(); return; }
      if (req.url === "/validate") { res.end("ok"); return; }
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.method, "POST");
      assert.equal(body.stream, true);
      assert.equal(body.metadata.user_id, `weave-cli:${req.headers["session-id"]}`);
      await inference(call, res);
    } catch (error) {
      faults.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  testContext.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
    if (faults[0]) throw faults[0];
  });
  const env = { PATH: process.env.PATH, HOME: root, WEAVE_CLI_HOME: config, WEAVE_ROUTER_URL: url, NO_COLOR: "1" };
  return { root, workspace, config, calls, url, env };
}

function execute(args, f, { input, env = {}, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: f.workspace, env: { ...f.env, ...env } });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timeout); resolve({ code, signal, stdout, stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    onSpawn?.(child);
  });
}

test("computer access opens structured tools outside a Git workspace while the default keeps them scoped", async (t) => {
  const calls = [
    ["read_file", { path: "~/outside/note.txt" }],
    ["list_files", { path: "../outside" }],
    ["search_files", { path: "../outside", query: "fixture original" }],
    ["inspect_disk", { path: "../outside", min_mib: 1 }],
    ["edit_file", { path: "../outside/note.txt", old_text: "original", new_text: "edited" }],
    ["create_file", { path: "../outside/nested/new.txt", content: "created" }],
    ["read_file", { path: "../outside/secret-link.txt" }],
    ["create_file", { path: "../outside/config-link/blocked.txt", content: "blocked" }],
  ];
  let external;
  let results;
  const f = await fixture(t, async ({ body }, res) => {
    const last = body.messages.at(-1).content;
    if (typeof last === "string") {
      responseStream(res, calls.map(([name, input], index) => tool(name,
        index === 2 ? { ...input, path: external } : input, "outside" + index)));
    } else {
      results = last;
      responseStream(res, [text("Inspection complete.")]);
    }
  });
  external = join(f.root, "outside");
  await run("git", ["init", "-q"], { cwd: f.workspace });
  await mkdir(external);
  await mkdir(f.config);
  await writeFile(join(external, "note.txt"), "fixture original\n");
  await writeFile(join(external, "credentials.json"), "excluded fixture");
  await symlink("credentials.json", join(external, "secret-link.txt"));
  await symlink(f.config, join(external, "config-link"));
  const env = { WEAVE_ROUTER_KEY: key };
  const workspace = await execute(["--no-save", "Workspace scope"], f, { env });
  assert.equal(workspace.code, 0, workspace.stderr);
  assert.equal(results.length, calls.length);
  assert.ok(results.every((result) => result.is_error));
  assert.equal(await readFile(join(external, "note.txt"), "utf8"), "fixture original\n");
  await assert.rejects(stat(join(external, "nested")), { code: "ENOENT" });

  const computer = await execute(["--no-save", "--unsafe-shell", "Computer scope"], f, { env });
  assert.equal(computer.code, 0, computer.stderr);
  assert.deepEqual(results.map((result) => !!result.is_error), [false, false, false, false, false, false, true, true]);
  assert.match(results[0].content, /1  fixture original/);
  assert.ok(results[1].content.split("\n").some((path) => path.startsWith("/") && path.endsWith("/outside/note.txt")));
  assert.match(results[2].content, /note\.txt:1: fixture original/);
  assert.match(results[3].content, /Scope · \/.*\/outside/);
  assert.doesNotMatch(results[1].content, /credentials\.json/);
  assert.match(results[6].content, /excluded/);
  assert.match(results[7].content, /Private account data/);
  assert.equal(await readFile(join(external, "note.txt"), "utf8"), "fixture edited\n");
  assert.equal(await readFile(join(external, "nested/new.txt"), "utf8"), "created");
  await assert.rejects(stat(join(f.config, "blocked.txt")), { code: "ENOENT" });
});

test("login verifies before saving, binds the endpoint and preserves a good key on failed rotation", async (t) => {
  const f = await fixture(t);
  const destination = join(f.config, "auth.json");
  const initial = await execute(["login", "--key-stdin"], f, { input: key });
  assert.equal(initial.code, 0, initial.stderr);
  assert.deepEqual(f.calls.map((call) => call.url), ["/health", "/validate"]);
  assert.equal(f.calls[0].headers["x-weave-router-key"], undefined);
  assert.equal(f.calls[1].headers["x-weave-router-key"], key);
  assert.deepEqual(JSON.parse(await readFile(destination, "utf8")), { key, baseUrl: f.url });
  if (process.platform !== "win32") assert.equal((await stat(destination)).mode & 0o777, 0o600);
  const rejected = await execute(["login", "--key-stdin"], f, { input: "rk_bad" });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /rejected the key/);
  assert.ok(!rejected.stderr.includes("rk_bad"));
  assert.equal(JSON.parse(await readFile(destination, "utf8")).key, key);
  const other = await fixture(t);
  const mismatch = await execute(["status", "--base-url", other.url], f);
  assert.equal(mismatch.code, 1);
  assert.deepEqual(other.calls, []);
  assert.equal((await execute(["status"], f)).stdout, `Connected to ${f.url}\n`);
  assert.equal((await execute(["logout"], f)).code, 0);
  await assert.rejects(readFile(destination), { code: "ENOENT" });
});

test("a standalone turn reads, edits, and verifies real workspace files", async (t) => {
  let step = 0;
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.headers["x-app"], "weave-cli");
    assert.equal(req.body.model, "claude-sonnet-4-6");
    assert.equal(req.headers["x-weave-routing-alpha"], "0.8");
    const result = req.body.messages.at(-1).content;
    switch (step++) {
      case 0: responseStream(res, [tool("read_file", { path: "value.txt" })]); break;
      case 1:
        assert.match(result[0].content, /1  wrong/);
        responseStream(res, [tool("edit_file", { path: "value.txt", old_text: "wrong", new_text: "right" })]); break;
      case 2:
        assert.equal(result[0].content, "Edited value.txt");
        responseStream(res, [tool("run_command", {
          command: process.execPath,
          args: ["-e", "if (process.env.WEAVE_ROUTER_KEY || require('fs').readFileSync('value.txt','utf8') !== 'right\\n') process.exit(1); console.log('verified')"],
        })]); break;
      default:
        assert.match(result[0].content, /Exit 0\nverified/);
        responseStream(res, [text("Fixed and verified.")]);
    }
  });
  await writeFile(join(f.workspace, "value.txt"), "wrong\n", { mode: 0o644 });
  const result = await execute(["--allow-shell", ...(process.platform === "darwin" ? [] : ["--unsafe-shell"]), "Fix value"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Fixed and verified.\n");
  assert.match(result.stderr, /Model  fixture-model/);
  assert.equal(await readFile(join(f.workspace, "value.txt"), "utf8"), "right\n");
  assert.equal(new Set(f.calls.map((call) => call.body.metadata.user_id)).size, 1);
});

test("delegation runs bounded parallel workers with independent routing and preserves partial success", async (t) => {
  let active = 0;
  let peak = 0;
  const work = ["Check alpha", "Check beta", "Check gamma"];
  const f = await fixture(t, async (req, res) => {
    const prompt = req.body.messages[0].content;
    const continuation = req.body.messages.at(-1).content;
    if (req.headers["x-app"] === "weave-cli-worker") {
      assert.ok(req.body.tools.every((item) => ["read_file", "list_files", "search_files"].includes(item.name)));
      if (req.body.messages.length > 1) {
        assert.equal(continuation[0].is_error, true);
        responseStream(res, [text("Beta read-only confirmed")], { model: "review-model" });
        return;
      }
      assert.equal(req.headers["x-weave-routing-alpha"], prompt === work[0] ? "0.25" : "0.8");
      peak = Math.max(peak, ++active);
      await delay(100);
      active--;
      if (prompt === work[0]) responseStream(res, [text("Alpha evidence")], { model: "fast-model" });
      if (prompt === work[1]) responseStream(res, [tool("edit_file", { path: "value.txt", old_text: "old", new_text: "bad" })]);
      if (prompt === work[2]) res.writeHead(502).end('{"error":{"message":"Provider unavailable"}}');
      return;
    }
    if (req.body.messages.length === 1) {
      responseStream(res, [
        tool("delegate", { tasks: work.map((prompt, index) => ({ name: prompt, prompt, preference: index ? "quality" : "fast" })) }),
      ]);
    } else {
      const results = JSON.parse(continuation[0].content);
      assert.deepEqual(results.map((worker) => [worker.name, worker.status]), work.map((name, index) => [name, index === 2 ? "failed" : "finished"]));
      assert.equal(results[0].model, "fast-model");
      assert.equal(results[1].model, "review-model");
      assert.match(results[2].report, /502/);
      responseStream(res, [text("Combined both successful reports.")]);
    }
  });
  await writeFile(join(f.workspace, "value.txt"), "old");
  const result = await execute(["--workers", "2", "Investigate both systems"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Combined both successful reports.\n");
  assert.equal(peak, 2);
  assert.equal(await readFile(join(f.workspace, "value.txt"), "utf8"), "old");
  assert.equal(new Set(f.calls.map((call) => call.body.metadata.user_id)).size, 4);
});

test("a subagent keeps its tools beyond the old per-worker and shared request limits", async (t) => {
  let steps = 0;
  let result;
  const f = await fixture(t, async ({ headers, body }, res) => {
    const last = body.messages.at(-1).content;
    if (headers["x-app"] === "weave-cli-worker") {
      if (++steps === 33) {
        responseStream(res, Array.from({ length: 33 }, (_, index) =>
          tool("read_file", { path: "evidence.txt", start_line: steps, line_count: 1 }, "parallel" + index)));
      } else if (steps <= 100) {
        responseStream(res, [tool("read_file", { path: "evidence.txt", start_line: steps, line_count: 1 }, "read" + steps)]);
      } else {
        assert.equal(last[0].tool_use_id, "read100");
        assert.match(last[0].content, /Last verified finding/);
        responseStream(res, [text("Last verified finding.")]);
      }
    } else if (typeof last === "string") {
      responseStream(res, [tool("delegate", { tasks: [{ name: "Inspect evidence", prompt: "Read and report the evidence." }] })]);
    } else {
      result = JSON.parse(last[0].content)[0];
      responseStream(res, [text("Done.")]);
    }
  });
  await writeFile(join(f.workspace, "evidence.txt"), "Sample\n".repeat(99) + "Last verified finding\n");
  const process = await execute(["--json", "--read-only", "--no-save", "Inspect evidence"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(process.code, 0, process.stderr);
  assert.equal(steps, 101);
  assert.ok(f.calls.every(({ body }) => body.tool_choice?.type !== "none"));
  assert.equal(result.status, "finished");
  assert.match(result.report, /Last verified finding/);
  const usage = process.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.type === "usage");
  assert.equal(usage.requests, 103);
});

test("delegation queues a large batch and runs at most eight subagents at a time", async (t) => {
  const names = Array.from({ length: 26 }, (_, index) => `Check ${index}`);
  let active = 0;
  let peak = 0;
  let reports;
  let releaseFirstWave;
  const firstWave = new Promise((resolve) => { releaseFirstWave = resolve; });
  const f = await fixture(t, async ({ headers, body }, res) => {
    const last = body.messages.at(-1).content;
    if (headers["x-app"] === "weave-cli-worker") {
      peak = Math.max(peak, ++active);
      if (active === 8) releaseFirstWave();
      try {
        await Promise.race([firstWave, delay(2000, undefined, { ref: false })]);
        await delay(10);
      } finally {
        active--;
      }
      responseStream(res, [text(last + " complete. " + "Evidence found. ".repeat(78))]);
    } else if (typeof last === "string") {
      responseStream(res, [tool("delegate", { tasks: names.map((name) => ({ name, prompt: name })) })]);
    } else {
      reports = last[0];
      responseStream(res, [text("All checks complete.")]);
    }
  });
  const process = await execute(["--json", "--read-only", "Run the independent checks"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(process.code, 0, process.stderr);
  assert.equal(peak, 8);
  assert.ok(!reports.is_error, reports.content);
  assert.deepEqual(JSON.parse(reports.content).map(({ name, status }) => [name, status]), names.map((name) => [name, "finished"]));
  const saved = process.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.type === "session");
  assert.ok(saved.saved);
  const snapshot = JSON.parse(await readFile(join(f.config, "sessions", saved.id + ".json"), "utf8"));
  const { recentTranscripts } = await import("../dist/terminal-trace.js");
  assert.deepEqual(recentTranscripts(snapshot).workers.map(({ name }) => name), names);
});

test("a truncated model stream never executes a proposed edit", async (t) => {
  const f = await fixture(t, async (_req, res) => {
    responseStream(res, [tool("edit_file", { path: "value.txt", old_text: "old", new_text: "bad" })], { complete: false });
  });
  await writeFile(join(f.workspace, "value.txt"), "old");
  const result = await execute(["Edit the file"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /ended before a complete response/);
  assert.equal(await readFile(join(f.workspace, "value.txt"), "utf8"), "old");
});

test("invalid paths, command denials, and malformed tool inputs stay inside the workspace", async (t) => {
  const f = await fixture(t, async (req, res) => {
    if (req.body.messages.length > 1) {
      const results = req.body.messages.at(-1).content;
      assert.ok(results.every((result) => result.is_error));
      assert.match(results[0].content, /outside the workspace/);
      assert.match(results[1].content, /not approved/);
      assert.match(results[2].content, /must be a string/);
      responseStream(res, [text("No changes made.")]);
    } else {
      responseStream(res, [
        tool("edit_file", { path: "escape", old_text: "outside", new_text: "changed" }),
        tool("run_command", { command: process.execPath, args: ["-e", "require('fs').writeFileSync('denied', 'ran')"] }),
        tool("read_file", { path: 3 }),
      ]);
    }
  });
  const outside = join(f.root, "outside.txt");
  await writeFile(outside, "outside");
  await symlink(outside, join(f.workspace, "escape"));
  const result = await execute(["Test boundaries"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "No changes made.\n");
  await assert.rejects(readFile(join(f.workspace, "denied")), { code: "ENOENT" });
  assert.equal(await readFile(outside, "utf8"), "outside");
});

test("approve edits blocks unattended writes while allowing sandboxed read-only commands", { skip: process.platform !== "darwin" }, async (t) => {
  const bin = process.execPath;
  const write = "require('node:fs').writeFileSync('forbidden.txt', 'changed')";
  const f = await fixture(t, async (req, res) => {
    if (req.body.messages.length === 1) {
      responseStream(res, [
        tool("edit_file", { path: "value.txt", old_text: "original", new_text: "changed" }),
        tool("create_file", { path: "new.txt", content: "changed" }),
        tool("run_command", { command: bin, args: ["-e", write] }, "readonly-write"),
        tool("run_command", { command: bin, args: ["-e", write], writes_workspace: true }, "unapproved-write"),
        tool("run_command", { command: bin, args: ["-e", "console.log(require('node:fs').readFileSync('value.txt', 'utf8'))"] }, "allowed-read"),
      ]);
      return;
    }
    const results = Object.fromEntries(req.body.messages.at(-1).content.map((result) => [result.tool_use_id, result]));
    assert.match(results.edit_file.content, /not approved/);
    assert.match(results.create_file.content, /not approved/);
    assert.equal(results["readonly-write"].is_error, true);
    assert.match(results["readonly-write"].content, /EPERM|EACCES/);
    assert.match(results["unapproved-write"].content, /not approved/);
    assert.equal(results["allowed-read"].is_error, undefined);
    assert.match(results["allowed-read"].content, /Exit 0\noriginal/);
    responseStream(res, [text("Approval boundary verified.")]);
  });
  await writeFile(join(f.workspace, "value.txt"), "original");
  const result = await execute(["--permissions", "edits", "Exercise the approval boundary"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Approval boundary verified.\n");
  assert.equal(await readFile(join(f.workspace, "value.txt"), "utf8"), "original");
  await assert.rejects(readFile(join(f.workspace, "new.txt")), { code: "ENOENT" });
  await assert.rejects(readFile(join(f.workspace, "forbidden.txt")), { code: "ENOENT" });
});

test("SIGINT cancels a pending inference and returns exit 130", async (t) => {
  let notify;
  const reached = new Promise((resolve) => { notify = resolve; });
  const f = await fixture(t, async (_req, res) => {
    notify();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": still waiting\n\n");
  });
  const result = await execute(["Investigate"], f, {
    env: { WEAVE_ROUTER_KEY: key },
    onSpawn: (child) => { void reached.then(() => child.kill("SIGINT")); },
  });
  assert.equal(result.code, 130, result.stderr);
  assert.match(result.stderr, /cancelled/i);
  assert.equal(result.stdout, "");
});

test("file creation makes missing directories and leaves existing files intact", async (t) => {
  const f = await fixture(t, async (req, res) => {
    if (req.body.messages.length === 1) {
      responseStream(res, [
        tool("create_file", { path: "lib/nested/new.txt", content: "new\n" }, "new"),
        tool("create_file", { path: "existing.txt", content: "replacement\n" }, "existing"),
      ]);
      return;
    }
    const results = req.body.messages.at(-1).content;
    assert.equal(results[0].content, "Created lib/nested/new.txt");
    assert.equal(results[1].is_error, true);
    responseStream(res, [text("Created a file.")]);
  });
  await writeFile(join(f.workspace, "existing.txt"), "original\n");
  const result = await execute(["Create a file"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(join(f.workspace, "lib", "nested", "new.txt"), "utf8"), "new\n");
  assert.equal(await readFile(join(f.workspace, "existing.txt"), "utf8"), "original\n");
});

test("configuration in a public directory is rejected without changing that directory's permissions", async (t) => {
  if (process.platform === "win32") return;
  const f = await fixture(t);
  await mkdir(f.config, { mode: 0o755 });
  const result = await execute(["login", "--key-stdin"], f, { input: key });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /config directory must be private/);
  assert.equal((await stat(f.config)).mode & 0o777, 0o755);
  await assert.rejects(readFile(join(f.config, "auth.json")), { code: "ENOENT" });
});

test("inference rejects redirect destinations before sending a model request or token", async (t) => {
  const redirected = await fixture(t);
  const f = await fixture(t, async (_req, res) => {
    res.writeHead(307, { Location: `${redirected.url}/v1/messages` }).end();
  });
  const result = await execute(["Inspect the repo"], f, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 1);
  assert.deepEqual(redirected.calls, []);
  assert.ok(!result.stdout.includes(key) && !result.stderr.includes(key));
});

test("saved sessions resume across processes, preserve recent context, and support JSON Lines", async (t) => {
  const f = await fixture(t, async (req, res) => {
    const messages = req.body.messages;
    if (messages.length > 1) {
      assert.equal(messages[0].content, "Remember the page number is 17.");
      assert.equal(messages.at(-1).content, "Which page number?");
      responseStream(res, [text("17")]);
    } else {
      responseStream(res, [text("I will remember.")]);
    }
  });
  const env = { WEAVE_ROUTER_KEY: key };
  const first = await execute(["run", "--json", "Remember the page number is 17."], f, { env });
  assert.equal(first.code, 0, first.stderr);
  const events = first.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.find((event) => event.type === "result").text, "I will remember.");
  const record = events.find((event) => event.type === "session");
  assert.match(record.id, /^[a-f0-9-]{36}$/);
  assert.equal((await stat(join(f.config, "sessions", record.id + ".json"))).mode & 0o777, 0o600);
  const listing = await execute(["sessions"], f);
  assert.match(listing.stdout, new RegExp(record.id));
  const follow = await execute(["run", "--continue", "Which page number?"], f, { env });
  assert.equal(follow.code, 0, follow.stderr);
  assert.equal(follow.stdout, "17\n");
  assert.notEqual(f.calls[0].headers["session-id"], f.calls[1].headers["session-id"]);
  const runs = await Promise.all([1, 2].map(() =>
    execute(["run", "--json", "--no-save", "--resume", record.id, "Which page number?"], f, { env }),
  ));
  const branches = runs.map((run) => {
    assert.equal(run.code, 0, run.stderr);
    const snapshot = run.stdout.trim().split("\n").map((event) => JSON.parse(event)).find((event) => event.type === "session");
    assert.equal(snapshot.saved, false);
    return snapshot.id;
  });
  assert.equal(new Set(branches).size, 2);
  assert.equal((await readdir(join(f.config, "sessions"))).length, 2);
  const otherRouter = await fixture(t);
  const wrongRouter = await execute(["run", "--resume", record.id, "Read this"], {
    ...f, env: { ...f.env, WEAVE_ROUTER_URL: otherRouter.url },
  }, { env });
  assert.equal(wrongRouter.code, 1);
  assert.match(wrongRouter.stderr, /different Router endpoint/);
  assert.deepEqual(otherRouter.calls, []);
  const otherWorkspace = join(f.root, "elsewhere");
  await mkdir(otherWorkspace);
  const denied = await execute(["run", "--cwd", otherWorkspace, "--resume", record.id, "Read this"], f, { env });
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /different workspace/i);
});

test("Git guidance is applied from the root down and repository search honors ignore rules", async (t) => {
  const f = await fixture(t, async (req, res) => {
    const { messages, system } = req.body;
    assert.match(system, /ROOT GUIDANCE[\s\S]*NESTED OVERRIDE/);
    assert.doesNotMatch(system, /FALLBACK SHOULD NOT LOAD/);
    if (messages.length === 1) {
      responseStream(res, [
        tool("list_files", {}),
        tool("search_files", { query: "SAMPLE_MATCH" }),
      ]);
      return;
    }
    const results = messages.at(-1).content;
    assert.match(results[0].content, /app[\\/]source\.txt/);
    assert.doesNotMatch(results[0].content, /ignored\.txt/);
    assert.match(results[1].content, /source\.txt:1: SAMPLE_MATCH/);
    assert.doesNotMatch(results[1].content, /ignored\.txt/);
    responseStream(res, [text("Found it.")]);
  });
  const app = join(f.workspace, "app");
  await mkdir(app);
  await run("git", ["init", "-q", f.workspace]);
  await writeFile(join(f.workspace, ".gitignore"), "ignored.txt\n");
  await writeFile(join(f.workspace, "AGENTS.md"), "ROOT GUIDANCE\n");
  await writeFile(join(f.workspace, "ignored.txt"), "SAMPLE_MATCH");
  await writeFile(join(app, "AGENTS.md"), "FALLBACK SHOULD NOT LOAD");
  await writeFile(join(app, "AGENTS.override.md"), "NESTED OVERRIDE");
  await writeFile(join(app, "source.txt"), "SAMPLE_MATCH\n");
  const result = await execute(["Find the sample"], { ...f, workspace: app }, { env: { WEAVE_ROUTER_KEY: key } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Found it.\n");
  const diff = await execute(["diff"], { ...f, workspace: app });
  assert.equal(diff.code, 0, diff.stderr);
  assert.match(diff.stdout, /app[\\/]source\.txt/);
  assert.doesNotMatch(diff.stdout, /ignored\.txt/);
});

test("a turn that loses its stream after editing can be resumed with the completed effect recorded", async (t) => {
  const f = await fixture(t, async (req, res) => {
    const messages = req.body.messages;
    if (messages.length === 1) {
      responseStream(res, [tool("edit_file", { path: "value.txt", old_text: "before", new_text: "after" })]);
    } else if (messages.at(-1).content === "What happened?") {
      assert.match(messages[1].content, /Edited value.txt/);
      responseStream(res, [text("The edit succeeded before the stream failed.")]);
    } else {
      res.writeHead(502).end();
    }
  });
  const env = { WEAVE_ROUTER_KEY: key };
  await writeFile(join(f.workspace, "value.txt"), "before");
  const failed = await execute(["Update value.txt"], f, { env });
  assert.equal(failed.code, 1);
  assert.equal(await readFile(join(f.workspace, "value.txt"), "utf8"), "after");
  const continued = await execute(["run", "--continue", "What happened?"], f, { env });
  assert.equal(continued.code, 0, continued.stderr);
  assert.match(continued.stdout, /edit succeeded/);
});
