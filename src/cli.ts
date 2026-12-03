#!/usr/bin/env node
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { cwd, stderr, stdin, stdout } from "node:process";
import {
  connectionFor, HOSTED_URL, logout, routerKey, routerUrl, saveConnection, savedConnection, SETUP_URL, verifyConnection,
} from "./auth.js";
import type { Event } from "./session.js";
import { approvalReview, permissionModes, type Approve, type PermissionMode } from "./permissions.js";
import { SessionStore, type Snapshot } from "./store.js";
import { activity, openBrowser, plainTerminal, printText, renderDiff, terminalQuestion } from "./ui.js";
import { Workspace } from "./workspace.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
const MAX_PROMPT_BYTES = 64 * 1024;
const hasTerminal = !!(stdin.isTTY && stderr.isTTY && stdout.isTTY);

const HELP = `Weave CLI ${version}

Usage
  weave-cli                     Start an interactive session
  weave-cli "prompt"             Run a task
  weave-cli run -                Read a prompt from stdin
  weave-cli sessions             List saved sessions in this workspace
  weave-cli diff                 Show local Git changes
  weave-cli login                Connect to Weave Router
  weave-cli status               Check connection and key
  weave-cli logout               Remove the saved key

Options
  --cwd <directory>              Set the workspace boundary
  --base-url <url>               Use a different Weave Router endpoint
  --workers <1–8>                Maximum concurrent workers (default 8)
  --read-only                    Inspect without edits or commands
  --permissions <mode>           edits, commands (default), or full
  --allow-shell                  Alias for --permissions full
  --unsafe-shell                 Start with Computer access for file tools and commands
  --theme <dark|light>           Set the interactive terminal theme
  --continue                     Continue the latest session here
  --resume <id>                  Continue a saved session
  --no-save                      Keep this run out of session storage
  --json                         Emit JSON Lines for a one-shot task
  --key-stdin                    Read an inference key from stdin (login only)
  --no-browser                   Print the connection link (login only)
  -h, --help                     Show help
  -v, --version                  Show version
`;
const controller = new AbortController();
let jsonOutput = false;
function interrupt() { controller.abort(new Error("Cancelled.")); }
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const data of stdin) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    received += chunk.length;
    if (received > limit) throw new Error("Input is too long.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function login(baseOverride: string | undefined, keyStdin: boolean, noBrowser: boolean) {
  const signal = controller.signal;
  const saved = await savedConnection().catch(() => undefined);
  const baseUrl = routerUrl(baseOverride || process.env.WEAVE_ROUTER_URL || saved?.baseUrl || HOSTED_URL);
  let input: string;
  if (keyStdin) {
    if (stdin.isTTY) throw new Error("Pipe a key to --key-stdin or run weave-cli login for a hidden prompt.");
    input = await readStdin(1024);
  } else if (process.env.WEAVE_ROUTER_KEY) {
    input = process.env.WEAVE_ROUTER_KEY;
  } else {
    const setupUrl = baseUrl === HOSTED_URL || baseUrl === "https://router.workweave.ai" ? SETUP_URL : baseUrl;
    stderr.write(`\nGet a Weave Router key at ${setupUrl}\n`);
    if (!hasTerminal) throw new Error("Sign in on a terminal or set WEAVE_ROUTER_KEY.");
    if (!noBrowser) await openBrowser(setupUrl);
    input = await terminalQuestion("Paste Router key (hidden)  ", { secret: true, signal });
  }
  const connection = { baseUrl, key: routerKey(input) };
  signal.throwIfAborted();
  await verifyConnection(connection, signal);
  await saveConnection(connection);
  activity("Connected", baseUrl);
  return connection;
}

function jsonEvent(event: object) {
  stdout.write(JSON.stringify(event) + "\n");
}

function printEvent(event: Event) {
  if (jsonOutput) {
    if (event.type === "worker") {
      const { id: _id, ...worker } = event;
      jsonEvent(worker);
    } else jsonEvent(event);
    return;
  }
  if (event.type === "model") activity("Model", event.model);
  if (event.type === "tool") activity(event.name.replaceAll("_", " "), event.target);
  if (event.type === "notice") activity("Session", event.message);
  if (event.type === "effect") activity("Result", event.label);
  if (event.type === "worker") activity("Worker", [event.name, event.state, event.model].filter(Boolean).join(" / "));
}

function showSessions(records: Snapshot[]) {
  if (!records.length) { stdout.write("No saved sessions in this workspace.\n"); return; }
  for (const session of records.slice(0, 15)) {
    printText(`${session.id}  ${session.updated.slice(0, 16).replace("T", " ")}Z  ${session.title}\n`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
      cwd: { type: "string" }, "base-url": { type: "string" }, workers: { type: "string" },
      "read-only": { type: "boolean" }, "allow-shell": { type: "boolean" },
      permissions: { type: "string" },
      "unsafe-shell": { type: "boolean" }, theme: { type: "string" },
      "key-stdin": { type: "boolean" }, "no-browser": { type: "boolean" },
      "no-save": { type: "boolean" }, json: { type: "boolean" },
      resume: { type: "string" }, continue: { type: "boolean" },
    },
  });
  const [action, ...more] = positionals;
  jsonOutput = !!values.json;
  if (values.help || action === "help") { stdout.write(HELP); return; }
  if (values.version) { stdout.write(`${version}\n`); return; }
  const command = ["login", "status", "logout", "sessions", "diff"].includes(action ?? "");
  if (command && values.json) throw new Error("--json is available for a one-shot task.");
  if (command && more.length) throw new Error(`Unexpected arguments for weave-cli ${action}.`);
  const baseOverride = values["base-url"];
  if (action === "login") {
    await login(baseOverride, !!values["key-stdin"], !!values["no-browser"]);
    return;
  }
  if (values["key-stdin"] || values["no-browser"]) throw new Error("Those options are available with weave-cli login.");
  if (action === "logout") {
    await logout();
    activity("Signed out", process.env.WEAVE_ROUTER_KEY ? "Saved key removed. WEAVE_ROUTER_KEY is still set." : "Saved key removed.");
    return;
  }
  if (action === "status") {
    const connection = await connectionFor(baseOverride);
    if (!connection) throw new Error("No key configured for this endpoint. Run weave-cli login.");
    await verifyConnection(connection, controller.signal);
    stdout.write(`Connected to ${connection.baseUrl}\n`);
    return;
  }
  const store = new SessionStore();
  const workspace = await Workspace.open(values.cwd || cwd(), !values.cwd);
  if (action === "sessions") { showSessions(await store.list(workspace.root)); return; }
  if (action === "diff") { renderDiff(await workspace.diff(controller.signal)); return; }

  const promptParts = action === "run" ? more : positionals;
  const interactive = action !== "run" && !promptParts.length && hasTerminal;
  if (!promptParts.length && !interactive) throw new Error('Pass a prompt, or use weave-cli run - to read stdin.');
  if (promptParts[0] === "-" && promptParts.length !== 1) throw new Error("A stdin prompt cannot take extra arguments.");
  if (values.json && interactive) throw new Error("--json is available for a one-shot task.");
  const workers = Number(values.workers ?? 8);
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error("--workers must be an integer from 1 to 8.");
  if (values["read-only"] && (values["allow-shell"] || values["unsafe-shell"])) throw new Error("Read-only mode cannot run commands.");
  if (values["allow-shell"] && values.permissions !== undefined) throw new Error("Choose --allow-shell or --permissions.");
  if (values.permissions !== undefined && !permissionModes.some(({ value }) => value === values.permissions)) {
    throw new Error("--permissions must be edits, commands, or full.");
  }
  if (values["read-only"] && values.permissions !== undefined) throw new Error("Read-only mode has fixed permissions.");
  let permissions = (values.permissions ?? (values["allow-shell"] ? "full" : "commands")) as PermissionMode;
  let unrestricted = !!values["unsafe-shell"];
  if (permissions === "edits" && unrestricted) throw new Error("Approve edits requires sandboxed commands.");
  if (values.theme !== undefined && values.theme !== "light" && values.theme !== "dark") throw new Error("--theme must be light or dark.");
  if (values.resume && values.continue) throw new Error("Choose --resume or --continue.");

  let connection = await connectionFor(baseOverride);
  if (!connection) {
    if (!hasTerminal || promptParts[0] === "-" || values.json) {
      throw new Error("No key configured for this endpoint. Run weave-cli login or set WEAVE_ROUTER_KEY.");
    }
    connection = await login(baseOverride, false, false);
  }
  const { baseUrl } = connection;
  const saved = values.resume ? await store.load(values.resume)
    : values.continue ? (await store.list(workspace.root, baseUrl))[0] : undefined;
  if (values.continue && !saved) throw new Error("No saved sessions in this workspace for this Router.");
  if (saved && saved.root !== workspace.root) throw new Error("That session belongs to a different workspace.");
  if (saved && saved.endpoint !== baseUrl) throw new Error("That session belongs to a different Router endpoint.");
  const [{ Router }, { Session }, guidance] = await Promise.all([
    import("./router.js"), import("./session.js"), workspace.instructions(),
  ]);
  let notify: (event: Event) => void = printEvent;
  let ask: Approve = async (request, signal) => {
    if (!hasTerminal || values.json || promptParts[0] === "-") return false;
    const { title, detail } = approvalReview(request);
    const answer = await terminalQuestion(`\n${title}\n${detail}\n[y/N] `, { signal });
    return /^(y|yes)$/i.test(answer.trim());
  };
  const router = new Router(connection);
  const session = new Session({
    workspace, router, workers, readOnly: !!values["read-only"], unrestricted: () => unrestricted,
    events: (event) => notify(event), trace: interactive ? (event) => notify(event) : undefined, history: saved?.history, guidance,
    permissions: () => permissions, approve: (request, signal) => ask(request, signal),
  });
  let title = saved?.title;
  let persisted = false;
  async function runTurn(prompt: string, signal: AbortSignal) {
    if (!prompt.trim()) throw new Error("Prompt is empty.");
    if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error("Prompt is too long.");
    signal.throwIfAborted();
    const before = session.history;
    persisted = false;
    try {
      return await session.turn(prompt, signal);
    } finally {
      if (session.history !== before && !values["no-save"]) {
        title ??= plainTerminal(prompt).replace(/\s+/g, " ").slice(0, 90);
        try {
          await store.save({
            version: 1, id: session.id, title, root: workspace.root, endpoint: baseUrl,
            updated: new Date().toISOString(), history: session.history,
          });
          persisted = true;
        } catch (error) {
          notify({ type: "notice", message: error instanceof Error ? error.message : "Could not save this session." });
        }
      }
    }
  }
  if (!interactive) {
    const answer = await runTurn(promptParts[0] === "-" ? await readStdin(MAX_PROMPT_BYTES) : promptParts.join(" "), controller.signal);
    if (values.json) {
      jsonEvent({ type: "session", id: session.id, saved: persisted });
      jsonEvent({ type: "result", text: answer });
    } else if (answer) printText(answer + "\n");
    return;
  }

  const [{ openTerminal }, { recentTranscripts }, { savedTheme, saveTheme }] = await Promise.all([
    import("./terminal.js"), import("./terminal-trace.js"), import("./theme.js"),
  ]);
  let pendingTheme = Promise.resolve();
  await openTerminal({
    root: workspace.root, endpoint: new URL(baseUrl).hostname, version,
    theme: values.theme ?? await savedTheme(), initial: recentTranscripts(saved), signal: controller.signal,
    saveTheme: (theme) => {
      pendingTheme = pendingTheme.catch(() => {}).then(() => saveTheme(theme));
      return pendingTheme;
    },
    readOnly: !!values["read-only"], unrestricted,
    setUnrestricted: (enabled) => {
      if (values["read-only"] || (enabled && permissions === "edits")) throw new Error("Computer access is unavailable with the current permissions.");
      unrestricted = enabled;
    },
    permissions, permissionChoices: values["read-only"] ? [] : permissionModes,
    setPermissions: (mode) => {
      if (values["read-only"] || (mode === "edits" && unrestricted)) throw new Error("Approve edits requires sandboxed commands.");
      permissions = mode;
    },
    models: (signal) => router.models(signal), selectModel: (model) => session.selectModel(model),
    run: (prompt, signal, emit, approve) => {
      notify = emit;
      ask = approve;
      return runTurn(prompt, signal);
    },
    diff: (signal) => workspace.diff(signal),
    sessions: () => store.list(workspace.root, baseUrl),
    resume: (snapshot) => {
      if (snapshot.root !== workspace.root || snapshot.endpoint !== baseUrl) throw new Error("Session belongs to another workspace or Router.");
      title = snapshot.title;
      session.restore(snapshot.history);
      return recentTranscripts(snapshot);
    },
    reset: () => { title = undefined; session.clear(); },
  });
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : "Unexpected error.";
  if (jsonOutput) jsonEvent({ type: "error", message: plainTerminal(detail) });
  stderr.write(`weave-cli: ${plainTerminal(detail)}\n`);
  process.exitCode = controller.signal.aborted ? 130 : 1;
}).finally(() => {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
});
