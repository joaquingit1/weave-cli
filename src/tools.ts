import type { Tool } from "@anthropic-ai/sdk/resources/messages";
import type { Preference } from "./router.js";
import type { Approve, PermissionMode } from "./permissions.js";
import { runCommand, type Workspace } from "./workspace.js";

type Args = Record<string, unknown>;
type Property = Record<string, unknown>;

export interface Assignment {
  name: string;
  prompt: string;
  preference: Preference;
}

export interface ToolContext {
  workspace: Workspace;
  signal: AbortSignal;
  approve?: Approve;
  permissions: PermissionMode;
  unrestricted?: boolean;
  commandOutput?: (chunk: string) => void;
  delegate?: (tasks: Assignment[]) => Promise<string>;
}

interface ToolSpec {
  schema: Tool;
  label: (args: Args) => string;
  run: (args: Args, context: ToolContext) => Promise<{ text: string; error?: boolean; effect?: string }>;
}

function define(
  name: string, description: string, properties: Record<string, Property>, required: string[],
  label: ToolSpec["label"], run: ToolSpec["run"],
): ToolSpec {
  return { schema: { name, description, input_schema: { type: "object", properties, required, additionalProperties: false } }, label, run };
}

export function object(value: unknown): Args {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Tool input must be an object.");
  return value as Args;
}

const str = (description: string): Property => ({ type: "string", description });
const filePath = "Workspace-relative path, or an explicit outside path with Computer access";

function text(args: Args, key: string, max = 4096): string {
  const value = args[key];
  if (typeof value !== "string" || value.length > max) throw new Error(`${key} must be a string of at most ${max} characters.`);
  return value;
}

function number(args: Args, key: string, fallback: number, max: number): number {
  const value = args[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function pathLabel(args: Args): string { return typeof args.path === "string" ? args.path.slice(0, 180) : "."; }

const read = define("read_file", "Read UTF-8 files with line numbers.", {
  path: str(filePath),
  start_line: { type: "integer", minimum: 1 },
  line_count: { type: "integer", minimum: 1, maximum: 300 },
}, ["path"], pathLabel, async (args, context) => ({
  text: await context.workspace.read(text(args, "path"), number(args, "start_line", 1, 500_000), number(args, "line_count", 160, 300)),
}));

const list = define("list_files", "List files recursively. Narrow the path for large directories.", {
  path: str(`Directory. ${filePath}. Defaults to .`),
}, [], pathLabel, async (args, context) => ({
  text: await context.workspace.list(args.path === undefined ? "." : text(args, "path"), context.signal),
}));

const search = define("search_files", "Find a literal string in files and return matching lines.", {
  path: str(`Directory. ${filePath}. Defaults to .`), query: str("Literal case-sensitive search text"),
}, ["query"], pathLabel, async (args, context) => {
  const query = text(args, "query");
  if (!query) throw new Error("Search text is empty.");
  return { text: await context.workspace.search(args.path === undefined ? "." : text(args, "path"), query, context.signal) };
});

const disk = define("inspect_disk",
  "Read-only, bounded inventory of large old regular files by space allocated. Use for disk cleanup, old downloads, and space usage before running shell scans. Skips hidden, account, and system-library paths.", {
    path: str(`Directory. ${filePath}. Defaults to .`),
    min_days: { type: "integer", minimum: 1, maximum: 36500, description: "Minimum age in days. Defaults to 90. Omit unless the user supplied a threshold." },
    min_mib: { type: "integer", minimum: 1, maximum: 1_000_000, description: "Minimum allocated size in MiB. Defaults to 32. Omit unless the user supplied a threshold." },
    limit: { type: "integer", minimum: 1, maximum: 30 },
  }, [], pathLabel, async (args, context) => ({
    text: await context.workspace.inspectDisk(
      args.path === undefined ? "." : text(args, "path"), number(args, "min_days", 90, 36500),
      number(args, "min_mib", 32, 1_000_000), number(args, "limit", 12, 30), context.signal,
    ),
  }));

const edit = define("edit_file", "Replace one exact occurrence in an existing file. Read it first and include enough context to match once.", {
  path: str(filePath), old_text: str("Exact existing text"), new_text: str("Replacement"),
}, ["path", "old_text", "new_text"], pathLabel, async (args, context) => {
  const path = text(args, "path");
  const before = text(args, "old_text", 512_000);
  const after = text(args, "new_text", 512_000);
  if (context.permissions === "edits" && !await context.approve?.({ kind: "edit", path, before, after }, context.signal)) {
    return { text: "Edit was not approved.", error: true };
  }
  context.signal.throwIfAborted();
  const result = await context.workspace.edit(path, before, after);
  return { text: result, effect: result };
});

const create = define("create_file", "Create a new file and any needed directories. An existing file cannot be overwritten.", {
  path: str(filePath), content: str("File contents"),
}, ["path", "content"], pathLabel, async (args, context) => {
  const path = text(args, "path");
  const content = text(args, "content", 512_000);
  if (context.permissions === "edits" && !await context.approve?.({ kind: "create", path, content }, context.signal)) {
    return { text: "File creation was not approved.", error: true };
  }
  context.signal.throwIfAborted();
  const result = await context.workspace.create(path, content);
  return { text: result, effect: result };
});

const command = define("run_command", "Run a command from the workspace for checks such as tests or git diff. Specify argv entries separately.", {
  command: str("Executable name"), args: { type: "array", items: { type: "string" }, maxItems: 80 },
  writes_workspace: { type: "boolean", description: "Set true if the command needs to write to the workspace. In Approve edits mode this asks for approval. Omit for read-only workspace commands." },
}, ["command", "args"], (args) => typeof args.command === "string" ? args.command.slice(0, 80) : "", async (args, context) => {
  const bin = text(args, "command", 300);
  const argv = args.args;
  if (!bin || bin.includes("\0") || !Array.isArray(argv) || argv.length > 80 ||
      !argv.every((arg): arg is string => typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0"))) {
    throw new Error("Provide a command and an array of up to 80 arguments.");
  }
  const wantsWrite = args.writes_workspace === true;
  if (args.writes_workspace !== undefined && typeof args.writes_workspace !== "boolean") {
    throw new Error("writes_workspace must be a boolean.");
  }
  const review = context.permissions === "commands" || (context.permissions === "edits" && wantsWrite);
  const kind = context.permissions === "edits" ? "writable-command" : "command";
  if (review && !await context.approve?.({ kind, bin, args: argv }, context.signal)) {
    return { text: "Command was not approved.", error: true };
  }
  const readOnlyWorkspace = context.permissions === "edits" && !wantsWrite;
  const result = await runCommand(context.workspace.root, bin, argv, context.signal, !!context.unrestricted, readOnlyWorkspace, context.commandOutput);
  const hint = readOnlyWorkspace && !result.success ? "\nThe workspace was read-only. Request writes_workspace only if the command needs to change workspace files." : "";
  return { text: result.output + hint, error: !result.success, effect: `Ran ${bin}: ${result.success ? "completed" : "failed or interrupted"}.` };
});

function assignments(args: Args): Assignment[] {
  if (!Array.isArray(args.tasks) || !args.tasks.length) {
    throw new Error("Provide at least one task to delegate.");
  }
  return args.tasks.map((item) => {
    const task = object(item);
    const name = text(task, "name", 70).trim();
    const prompt = text(task, "prompt", 12_000).trim();
    const preference = task.preference ?? "balanced";
    if (!name || !prompt || name.includes("\n") ||
        (preference !== "quality" && preference !== "balanced" && preference !== "fast")) {
      throw new Error("Each task needs a name, prompt, and optional quality, balanced, or fast preference.");
    }
    return { name, prompt, preference };
  });
}

const delegate = define("delegate", "Run independent read-only subtasks with up to eight active subagents. Additional tasks wait for free slots. You choose each scope and routing preference. Weave Router chooses models. Avoid duplicate work or delegating trivial tasks.", {
  tasks: {
      type: "array", minItems: 1, items: {
      type: "object", additionalProperties: false, required: ["name", "prompt"],
      properties: {
        name: str("Short task name"), prompt: str("Self-contained assignment with expected evidence"),
        preference: { type: "string", enum: ["fast", "balanced", "quality"] },
      },
    },
  },
}, ["tasks"], (args) => Array.isArray(args.tasks) ? `${args.tasks.length} tasks` : "Workers", async (args, context) => {
  if (!context.delegate) throw new Error("Only the main agent can delegate.");
  return { text: await context.delegate(assignments(args)) };
});

export function toolsFor(worker: boolean, readOnly: boolean): Map<string, ToolSpec> {
  const specs = [read, list, search];
  if (!worker) {
    specs.push(disk, delegate);
    if (!readOnly) specs.push(edit, create, command);
  }
  return new Map(specs.map((tool) => [tool.schema.name, tool]));
}
