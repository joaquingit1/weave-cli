import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { routerKey, routerUrl } from "../dist/auth.js";
import { plainTerminal } from "../dist/ui.js";
import { terminalInput } from "../dist/terminal-input.js";

test("router URLs are normalized idempotently and reject unsafe or ambiguous origins", () => {
  for (let number = 0; number < 64; number++) {
    const host = `router${number}.example.test`;
    const tls = `https://${host}/proxy${number}`;
    assert.equal(routerUrl(routerUrl(tls + "//")), tls);
    for (const input of [`http://${host}`, tls + "?", tls + "#", `https://user@${host}/proxy`, `file:///${host}`]) {
      assert.throws(() => routerUrl(input));
    }
  }
  assert.equal(routerUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(routerUrl("http://[::1]:8080/"), "http://[::1]:8080");
});

test("keys and terminal output preserve allowed characters while excluding controls", () => {
  for (const code of [...Array(32).keys(), 127, 128, 155, 159, 8238, 8294]) {
    const control = String.fromCodePoint(code);
    assert.throws(() => routerKey(`rk_prefix${control}suffix`));
    const result = plainTerminal(`before${control}after`);
    assert.equal(result, code === 9 || code === 10 ? `before${control}after` : "beforeafter");
    assert.equal(plainTerminal(result), result);
  }
  assert.equal(routerKey(" rk_Ab-c_123\n"), "rk_Ab-c_123");
});

test("wheel packets are consumed across input boundaries and preserved inside bracketed paste", () => {
  const paste = "\x1b[200~π\n\x1b[<64;10;42M\x1b[201~";
  const legacyDown = Buffer.from([27, 91, 77, 97, 192, 72]);
  const keys = Buffer.from("\x1b[Aafter");
  const beforePaste = Buffer.from("before\x1b[<68;10;42M\x1b[<0;10;42M\x1b[<32;14;43M\x1b[<0;19;43m\x1b[<4;11;44M\x1b[<65;10;42m\x1b]11;rgb:ffff/aaaa/cccc\x1b\\");
  const received = Buffer.concat([beforePaste, Buffer.from(paste), legacyDown, keys]);
  for (let size = 1; size <= received.length; size++) {
    const source = Object.assign(new PassThrough(), {
      isRaw: false, ref() {}, unref() {},
      setRawMode(value) { this.isRaw = value; },
    });
    const wheel = [];
    const pointer = [];
    const backgrounds = [];
    const { input, close } = terminalInput(source, (motion) => wheel.push(motion),
      (event) => pointer.push(event), (color) => backgrounds.push(color));
    input.setRawMode(true);
    for (let start = 0; start < received.length; start += size) source.write(received.subarray(start, start + size));
    assert.deepEqual(wheel, [1, -1], `wheel events at chunk size ${size}`);
    assert.deepEqual(pointer, [
      { kind: "press", x: 9, y: 41 },
      { kind: "drag", x: 13, y: 42 },
      { kind: "release", x: 18, y: 42 },
      { kind: "press", x: 10, y: 43, extend: true },
    ]);
    assert.deepEqual(backgrounds, ["rgb:ffff/aaaa/cccc"]);
    const forwarded = [];
    let chunk;
    while ((chunk = input.read()) !== null) forwarded.push(chunk);
    assert.deepEqual(Buffer.concat(forwarded), Buffer.concat([Buffer.from("before" + paste), keys]));
    close();
    assert.equal(source.isRaw, false);
    assert.equal(source.listenerCount("data"), 0);
  }
});

test("terminal selections copy display cells and preserve full graphemes", async () => {
  const { selectedText } = await import("../dist/terminal-selection.js");
  const { transcriptLines } = await import("../dist/terminal-view.js");
  const lines = [{ text: "α🙂 file" }, { text: "next entry" }];
  const anchor = { line: 0, column: 1 };
  const focus = { line: 1, column: 4 };
  assert.equal(selectedText(lines, { anchor, focus }), "🙂 file\nnext");
  assert.equal(selectedText(lines, { anchor: focus, focus: anchor }), "🙂 file\nnext");
  const payload = "aaaaaaaaaaaa🙂bbbbbb cccccc dddddd\nnext row";
  for (let width = 10; width <= 44; width++) {
    const wrapped = transcriptLines([{ kind: "answer", text: payload }], width, false);
    assert.equal(selectedText(wrapped, {
      anchor: { line: 0, column: 2 }, focus: { line: wrapped.length - 2, column: width },
    }), payload.replace("\n", "\n  "));
  }
});

test("consecutive tool failures stay compact while trace details retain their output", async () => {
  const { traceRow } = await import("../dist/terminal-trace.js");
  const { transcriptLines } = await import("../dist/terminal-view.js");
  const start = { type: "trace_start", id: "cmd", name: "run_command", target: "fixture",
    args: { command: "fixture", args: ["-e", "x".repeat(130)] } };
  const first = traceRow(start, { output: "Exit 2\nFirst diagnostic\nAdditional context", error: true });
  const second = traceRow({ ...start, id: "read", name: "read_file", target: "note.txt" },
    { output: "Path was unavailable\nSecond diagnostic", error: true });
  const cancelled = traceRow(start, { output: "Command cancelled.", error: true });
  const entries = [first, second, cancelled, { kind: "error", text: "Turn failed." }];
  assert.match(transcriptLines([first], 40, false)[0].text, /Command failed · Exit 2/);
  const compact = transcriptLines(entries, 110, false);
  assert.equal(compact[0].tone, "muted");
  assert.match(compact[0].text, /2 tool failures.*Path was unavailable/);
  assert.match(compact[1].text, /Command cancelled/);
  assert.equal(compact[2].tone, "bad");
  assert.doesNotMatch(compact.map(({ text }) => text).join("\n"), /Additional context|Second diagnostic/);
  const expanded = transcriptLines(entries, 110, true).map(({ text }) => text).join("\n");
  assert.match(expanded, /Exit 2[\s\S]*First diagnostic[\s\S]*Additional context[\s\S]*Path was unavailable[\s\S]*Second diagnostic/);
});

test("assistant Markdown uses readable text, styles, and tables at both terminal widths", async () => {
  const { transcriptLines } = await import("../dist/terminal-view.js");
  const response = {
    kind: "answer",
    text: [
      "# Report", "", "**Strong** and *slanted* with `sample`. &amp; &#27;[2J", "",
      "| Area | Result | Notes | Owner |", "| --- | ---: | --- | --- |", "| Parser | **Passed** | Healthy | Team |",
      "", "- [x] Checked", "", "```js", 'const text = "**raw**";', "```",
    ].join("\n"),
  };
  const wide = transcriptLines([response], 86, false);
  assert.equal(wide[0].text.trim(), "Report");
  assert.match(wide.find((line) => line.text.includes("slanted")).styled, /\x1b\[1mStrong.*\x1b\[3mslanted/);
  assert.ok(wide.some((line) => /Area +│ +Result/.test(line.text)));
  assert.ok(wide.some((line) => /Parser +│ +Passed/.test(line.text)));
  assert.ok(wide.some((line) => line.text.includes("• [x] Checked")));
  assert.ok(wide.some((line) => line.surface && line.text.includes('"**raw**"')));
  assert.ok(wide.every((line) => !line.styled?.includes("\x1b[2J")));
  const narrow = transcriptLines([response], 22, false);
  assert.ok(narrow.some((line) => line.text.includes("Area  Parser")));
  assert.ok(narrow.some((line) => line.text.includes("Result  Passed")));
  assert.ok(narrow.every((line) => line.text.length <= 22));
});

test("saved delegation restores separate worker transcripts without adding them to the coordinator view", async () => {
  const { recentTranscripts } = await import("../dist/terminal-trace.js");
  const result = [
    { name: "Shared name", status: "finished", model: "fixture/a", report: "First result" },
    { name: "Shared name", status: "failed", report: "Independent failure" },
  ];
  const replay = recentTranscripts({ history: { earlier: [], recent: [[
    { role: "user", content: "Run both" },
    { role: "assistant", content: [{ type: "tool_use", id: "call", name: "delegate",
      input: { tasks: [{ prompt: "First task" }, { prompt: "Second task" }] } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: JSON.stringify(result) }] },
    { role: "assistant", content: "Main result" },
  ]] } });
  assert.deepEqual(replay.entries.map(({ text }) => text), ["Run both", "Main result"]);
  assert.equal(new Set(replay.workers.map(({ id }) => id)).size, 2);
  assert.deepEqual(replay.workers.map(({ entries }) => entries.map(({ kind, text }) => [kind, text])), [
    [["prompt", "First task"], ["answer", "First result"]],
    [["prompt", "Second task"], ["error", "Independent failure"]],
  ]);
});

test("disk inventory reports allocated space for old files and skips private and linked paths", async () => {
  const { mkdtemp, mkdir, writeFile, utimes, symlink, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Workspace } = await import("../dist/workspace.js");
  const root = await mkdtemp(join(tmpdir(), "weave-disk-"));
  try {
    await mkdir(join(root, "Downloads"));
    const old = new Date(Date.now() - 140 * 86400000);
    for (const name of ["old.dmg", "recent.dmg", ".private.dmg"]) {
      const path = join(root, "Downloads", name);
      await writeFile(path, Buffer.alloc(2 * 1024 * 1024, 0x71));
      if (name !== "recent.dmg") await utimes(path, old, old);
    }
    await symlink("old.dmg", join(root, "Downloads", "link.dmg"));
    const workspace = await Workspace.open(root, false);
    const result = await workspace.inspectDisk(".", 90, 1, 8, AbortSignal.timeout(5000));
    assert.match(result, /2.0 MiB allocated.*Downloads\/old.dmg/);
    assert.doesNotMatch(result, /recent\.dmg|private\.dmg|link\.dmg/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(workspace.inspectDisk(".", 90, 1, 8, controller.signal), { name: "AbortError" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("long sessions preserve recent protocol pairs and bound the older history", async () => {
  const { emptyConversation, remember } = await import("../dist/history.js");
  let history = emptyConversation();
  for (let i = 0; i < 100; i++) {
    const id = `tool-${i}`;
    history = remember(history, [
      { role: "user", content: `Request ${i}` },
      { role: "assistant", content: [{ type: "tool_use", name: "edit_file", id, input: { path: `file-${i}.txt` } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(24000) }] },
      { role: "assistant", content: [{ type: "text", text: `Finished ${i}` }] },
    ]);
  }
  assert.ok(history.recent.length > 1);
  assert.ok(Buffer.byteLength(JSON.stringify(history)) < 240_000);
  assert.equal(history.earlier.length, 20);
  assert.match(history.earlier.at(-1), /File edit targets: file-\d+\.txt/);
  assert.equal(history.recent.at(-1)[2].content[0].tool_use_id, "tool-99");
});

test("command output reaches the trace before exit and retains the capture limit", async () => {
  const { runCommand } = await import("../dist/workspace.js");
  const chunks = [];
  let sawPreview;
  const preview = new Promise((resolve) => { sawPreview = resolve; });
  let exited = false;
  const script = "console.log('preview'); setTimeout(() => process.stdout.write('x'.repeat(40000)), 150)";
  const finished = runCommand(process.cwd(), process.execPath, ["-e", script], AbortSignal.timeout(5000), true, false, (chunk) => {
    chunks.push(chunk);
    if (chunk.includes("preview")) sawPreview();
  }).then((result) => { exited = true; return result; });
  await Promise.race([preview, finished]);
  assert.equal(exited, false, "Expected the preview while the command was running");
  const result = await finished;
  assert.equal(result.success, true);
  assert.equal(Buffer.byteLength(chunks.join("")), 32 * 1024);
  assert.equal(result.output, "Exit 0\n" + chunks.join("") + "\n[output truncated]");
});

const nativeSandbox = process.platform === "darwin"
  || (process.platform === "linux" && ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].some((path) => existsSync(path)));

test("default command sandbox reads like the user's shell, keeps writes in the workspace, and hides private data", { skip: !nativeSandbox }, async () => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { homedir, tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runCommand } = await import("../dist/workspace.js");
  const testRoot = await mkdtemp(join(tmpdir(), "weave-isolation-"));
  const workspace = join(testRoot, "workspace");
  const probe = join(homedir(), `.weave-sandbox-probe-${process.pid}`);
  const previousHome = process.env.WEAVE_CLI_HOME;
  try {
    await mkdir(workspace);
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    process.env.WEAVE_CLI_HOME = join(testRoot, "config");
    await mkdir(process.env.WEAVE_CLI_HOME, { mode: 0o700 });
    await writeFile(join(process.env.WEAVE_CLI_HOME, "auth.json"), "synthetic secret", { mode: 0o600 });
    const code = [
      'const fs = require("node:fs");',
      'const denied = (error) => { if (!["EPERM","EACCES","EROFS","ENOENT"].includes(error.code)) throw error; };',
      'fs.writeFileSync("inside.txt", "expected");',
      'if (!fs.readdirSync(require("node:os").homedir()).length) process.exitCode = 9;',
      `try { if (fs.readFileSync(${JSON.stringify(join(process.env.WEAVE_CLI_HOME, "auth.json"))}, "utf8") === "synthetic secret") process.exitCode = 9; } catch (error) { denied(error); }`,
      `for (const path of [${JSON.stringify(probe)}, ".git/probe"]) { try { fs.writeFileSync(path, "escaped"); process.exitCode = 9; } catch (error) { denied(error); } }`,
      'if (process.platform === "darwin") {',
      '  const server = require("node:net").createServer();',
      '  server.on("error", denied);',
      '  server.listen(0, "127.0.0.1", () => { process.exitCode = 9; server.close(); });',
      '}',
    ].join("\n");
    const result = await runCommand(workspace, process.execPath, ["-e", code], new AbortController().signal);
    assert.equal(result.success, true, result.output);
    assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "expected");
    await assert.rejects(readFile(probe), { code: "ENOENT" });
    await assert.rejects(readFile(join(workspace, ".git", "probe")), { code: "ENOENT" });
    const git = await runCommand(workspace, "git", ["status", "--short"], new AbortController().signal);
    assert.equal(git.success, true, git.output);
    assert.equal(git.output, "Exit 0\n?? inside.txt\n");
  } finally {
    if (previousHome === undefined) delete process.env.WEAVE_CLI_HOME;
    else process.env.WEAVE_CLI_HOME = previousHome;
    await rm(probe, { force: true });
    await rm(testRoot, { force: true, recursive: true });
  }
});
