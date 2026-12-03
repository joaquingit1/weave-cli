import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { link, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { git } from "./project.js";
import { protectedMounts, sandboxedCommand } from "./sandbox.js";
import { homedir, tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { diskUsage } from "./disk.js";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_SCAN_ENTRIES = 5000;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_OUTPUT = 24_000;
const OMIT = new Set([".git", ".svn", ".hg", ".ssh", ".aws", ".gnupg", "node_modules", "vendor", "dist", "build", "coverage", ".next", ".venv", "__pycache__"]);

function protectedName(name: string): boolean {
  const lower = name.toLowerCase();
  return OMIT.has(lower) || /^\.env(?:\.|$)/.test(lower)
    || /^(?:\.npmrc|\.netrc|\.pypirc|auth\.json|credentials\.json|id_rsa|id_ed25519)$/.test(lower)
    || /^auth-[a-f0-9-]+\.tmp$/.test(lower) || /\.(?:pem|p12|pfx|key)$/.test(lower);
}

export function shortOutput(text: string, limit = MAX_TOOL_OUTPUT): string {
  return text.length <= limit ? text : text.slice(0, limit) + "\n[output truncated]";
}

function inside(root: string, path: string): boolean {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

export class Workspace {
  private constructor(
    readonly root: string, readonly startingDirectory: string,
    private readonly gitRoot: string | undefined, private readonly privatePaths: string[],
    private readonly computerAccess = false,
  ) {}

  static async open(path: string, discoverRoot = false): Promise<Workspace> {
    const start = await realpath(resolve(path));
    if (!(await stat(start)).isDirectory()) throw new Error("Workspace must be a directory.");
    const detected = (await git(start, ["rev-parse", "--show-toplevel"]))?.replace(/\r?\n$/, "");
    const gitRoot = detected ? await realpath(detected).catch(() => undefined) : undefined;
    const root = discoverRoot && gitRoot ? gitRoot : start;
    return new Workspace(root, start, gitRoot, await protectedMounts());
  }

  withComputerAccess(): Workspace {
    return new Workspace(this.root, this.startingDirectory, this.gitRoot, this.privatePaths, true);
  }

  async instructions(): Promise<string> {
    const parts = relative(this.root, this.startingDirectory).split(sep).filter(Boolean);
    const paths = [".", ...parts.map((_part, index) => parts.slice(0, index + 1).join(sep))];
    const found: string[] = [];
    let remaining = 24_000;
    for (const directory of paths) {
      for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
        const file = join(directory, name);
        let text: string;
        try {
          ({ text } = await this.load(await this.existing(file)));
        } catch {
          continue;
        }
        if (!text.trim()) continue;
        // Keep room for closer instructions when an ancestor is long.
        const allowance = Math.min(8000, remaining);
        const entry = `Workspace guidance from ${file}:\n${shortOutput(text.trim(), allowance)}`;
        found.push(entry);
        remaining -= entry.length;
        break;
      }
      if (remaining < 1000) break;
    }
    return found.join("\n\n");
  }

  async diff(signal: AbortSignal): Promise<string> {
    if (!this.gitRoot) throw new Error("Diff requires a Git workspace.");
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--color=never"];
    const [head, untracked] = await Promise.all([
      git(this.root, [...args, "HEAD", "--", "."], signal),
      git(this.root, ["ls-files", "-z", "--others", "--exclude-standard", "--", "."], signal),
    ]);
    const changes = head ?? (await Promise.all([
      git(this.root, [...args, "--cached", "--", "."], signal),
      git(this.root, [...args, "--", "."], signal),
    ])).filter(Boolean).join("\n");
    if (untracked === undefined && head === undefined && !changes) {
      throw new Error("Git diff is unavailable or exceeds the output limit.");
    }
    const newFiles = untracked?.split("\0").filter((file) => file && !file.split("/").some(protectedName)) ?? [];
    const sections = [changes.trimEnd(), newFiles.length ? `Untracked files\n${newFiles.join("\n")}` : ""];
    return shortOutput(sections.filter(Boolean).join("\n\n"), 90_000) || "No Git changes.";
  }

  private resolve(input: string): string {
    if (!input || input.includes("\0")) throw new Error("Provide a valid path.");
    if (!this.computerAccess && (isAbsolute(input) || input === "~" || /^~[/\\]/.test(input) || input.split(/[/\\]/).includes(".."))) {
      throw new Error("Use a workspace-relative path or enable Computer access in /access.");
    }
    const path = this.computerAccess && (input === "~" || /^~[/\\]/.test(input))
      ? resolve(homedir(), "." + input.slice(1)) : resolve(this.root, input);
    this.assertPath(path);
    return path;
  }

  private async existing(input: string): Promise<string> {
    const path = await realpath(this.resolve(input));
    this.assertPath(path);
    return path;
  }

  private assertPath(path: string): void {
    if (!this.computerAccess && !inside(this.root, path)) {
      throw new Error("Path is outside the workspace.");
    }
    if (this.display(path).split(sep).some(protectedName)) throw new Error("Path is excluded from agent file tools.");
    if (this.privatePaths.some((secret) => path === secret || path.startsWith(secret + sep))) {
      throw new Error("Private account data is excluded from agent file tools.");
    }
  }

  private display(path: string): string {
    return inside(this.root, path) ? relative(this.root, path) : path;
  }

  private async load(path: string): Promise<{ text: string; mode: number }> {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const attrs = await file.stat();
      if (!attrs.isFile()) throw new Error("Path must be a regular file.");
      if (attrs.size > MAX_FILE_BYTES) throw new Error("File is too large for this tool.");
      const bytes = Buffer.allocUnsafe(attrs.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > attrs.size) throw new Error("File grew while reading. Retry the read.");
      const data = bytes.subarray(0, size);
      if (data.includes(0)) throw new Error("Binary files are excluded.");
      return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data), mode: attrs.mode & 0o777 };
    } finally {
      await file.close();
    }
  }

  async read(path: string, start: number, count: number): Promise<string> {
    const { text } = await this.load(await this.existing(path));
    const lines = text.split("\n");
    if (start > lines.length) return `No lines at offset ${start}. File has ${lines.length} lines.`;
    return shortOutput(lines.slice(start - 1, start - 1 + count).map((line, index) => `${index + start}  ${line}`).join("\n"));
  }

  async inspectDisk(path: string, age: number, minimumMiB: number, limit: number, signal: AbortSignal): Promise<string> {
    const directory = await this.existing(path);
    const inventory = await diskUsage(directory, age, minimumMiB, limit, signal, (candidate) => {
      const name = basename(candidate);
      return name.startsWith(".") || name === "Library" || protectedName(name)
        || this.privatePaths.some((secret) => candidate === secret || candidate.startsWith(secret + sep));
    });
    return `Scope · ${this.computerAccess ? directory : "workspace"}\n${inventory}`;
  }

  private async scan(input: string, signal: AbortSignal): Promise<{ paths: string[]; limited: boolean }> {
    const path = await this.existing(input);
    if (!(await stat(path)).isDirectory()) throw new Error("Path must be a directory.");
    if (this.gitRoot && inside(this.root, path)) {
      const indexed = await git(this.root, [
        "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate", "--", relative(this.root, path) || ".",
      ], signal);
      if (indexed === undefined) throw new Error("Git file list is unavailable or too large. Narrow the directory.");
      const candidates = indexed.split("\0").filter((file) => {
        if (!file) return false;
        try { this.assertPath(join(this.root, file)); return true; } catch { return false; }
      });
      return { paths: candidates.slice(0, MAX_SCAN_ENTRIES).sort(), limited: candidates.length > MAX_SCAN_ENTRIES };
    }
    const paths: string[] = [];
    const pending = [path];
    let visited = 0;
    while (pending.length && visited < MAX_SCAN_ENTRIES) {
      signal.throwIfAborted();
      const path = pending.pop()!;
      const entries = await readdir(path, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (++visited > MAX_SCAN_ENTRIES) break;
        if (protectedName(entry.name)) continue;
        const child = join(path, entry.name);
        try { this.assertPath(child); } catch { continue; }
        if (entry.isDirectory()) pending.push(child);
        else if (entry.isFile()) paths.push(this.display(child));
      }
    }
    return { paths: paths.sort(), limited: visited >= MAX_SCAN_ENTRIES };
  }

  async list(input: string, signal: AbortSignal): Promise<string> {
    const { paths, limited } = await this.scan(input, signal);
    return shortOutput(paths.slice(0, 400).join("\n") + (limited || paths.length > 400 ? "\n[Narrow the directory to see more files.]" : "")) || "No files found.";
  }

  async search(input: string, query: string, signal: AbortSignal): Promise<string> {
    const { paths, limited } = await this.scan(input, signal);
    const matches: string[] = [];
    let bytesRead = 0;
    for (const path of paths) {
      signal.throwIfAborted();
      let text: string;
      try {
        ({ text } = await this.load(await this.existing(path)));
      } catch {
        continue;
      }
      bytesRead += Buffer.byteLength(text);
      const lines = text.split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.includes(query)) matches.push(`${path}:${index + 1}: ${shortOutput(line, 400)}`);
        if (matches.length === 60) return shortOutput(matches.join("\n") + "\n[Match limit reached.]");
      }
      if (bytesRead >= MAX_SEARCH_BYTES) return shortOutput(matches.join("\n") + "\n[Scan limit reached. Narrow the directory.]");
    }
    return shortOutput(matches.join("\n") + (limited ? "\n[Scan limit reached. Narrow the directory.]" : "")) || "No matches.";
  }

  async edit(input: string, before: string, after: string): Promise<string> {
    if (!before || before === after) throw new Error("Provide nonempty old text and a different replacement.");
    const path = await this.existing(input);
    const { text, mode } = await this.load(path);
    const first = text.indexOf(before);
    if (first < 0) throw new Error("Old text was not found. Read the file and retry.");
    if (text.indexOf(before, first + 1) >= 0) throw new Error("Old text matches more than once. Include more context.");
    await this.writeAtomic(path, text.slice(0, first) + after + text.slice(first + before.length), mode, text);
    return `Edited ${this.display(path)}`;
  }

  async create(input: string, text: string): Promise<string> {
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("New file is too large.");
    const path = this.resolve(input);
    if (path === this.root || path === parse(path).root) throw new Error("Provide a file path.");
    let parent = inside(this.root, path) ? this.root : parse(path).root;
    const parts = relative(parent, dirname(path)).split(sep).filter(Boolean);
    for (const part of parts) {
      const next = join(parent, part);
      try {
        await mkdir(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      parent = await realpath(next);
      this.assertPath(parent);
      if (!(await stat(parent)).isDirectory()) throw new Error("Parent must be a directory.");
    }
    const destination = join(parent, basename(path));
    this.assertPath(destination);
    await this.writeAtomic(destination, text, 0o666);
    return `Created ${this.display(destination)}`;
  }

  private async writeAtomic(path: string, text: string, mode: number, original?: string): Promise<void> {
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("Edited file is too large.");
    const temp = join(dirname(path), `.weave-edit-${randomUUID()}.tmp`);
    const file = await open(temp, "wx", mode);
    try {
      try {
        await file.writeFile(text);
        if (original !== undefined) await file.chmod(mode);
      } finally {
        await file.close();
      }
      if (original === undefined) {
        await link(temp, path);
      } else {
        if ((await this.load(path)).text !== original) throw new Error("File changed while editing. Read it again.");
        await rename(temp, path);
      }
    } finally {
      await rm(temp, { force: true });
    }
  }
}

export async function runCommand(
  root: string,
  command: string,
  args: string[],
  signal: AbortSignal,
  unrestricted = false,
  readOnlyWorkspace = false,
  onOutput?: (chunk: string) => void,
): Promise<{ output: string; success: boolean }> {
  if (unrestricted && readOnlyWorkspace) throw new Error("A read-only workspace requires sandboxed execution.");
  signal.throwIfAborted();
  const scratch = unrestricted ? undefined : await realpath(await mkdtemp(join(tmpdir(), "weave-command-")));
  try {
    const launch = scratch ? await sandboxedCommand(await realpath(root), scratch, command, args, readOnlyWorkspace) : { bin: command, args, env: {} };
    return await captureCommand(root, launch.bin, launch.args, signal, launch.env, onOutput);
  } finally {
    if (scratch) await rm(scratch, { force: true, recursive: true });
  }
}

async function captureCommand(
  root: string, command: string, args: string[], signal: AbortSignal, overrides: Record<string, string>, onOutput?: (chunk: string) => void,
): Promise<{ output: string; success: boolean }> {
  signal.throwIfAborted();
  // Toolchain locations are passed through so shims resolve the same installs as the user's shell.
  // Credentials and other variables stay out of commands.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|NO_COLOR|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|USERPROFILE|PATHEXT|CI)$/i.test(name)
    || /^(DEVELOPER_DIR|SDKROOT|JAVA_HOME|GOPATH|GOROOT|CARGO_HOME|RUSTUP_HOME|PYENV_ROOT|VIRTUAL_ENV|CONDA_PREFIX|NVM_DIR|VOLTA_HOME|BUN_INSTALL|PNPM_HOME)$/.test(name)));
  Object.assign(env, overrides);
  return new Promise((resolveResult, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(command, args, { cwd: root, env, detached: group, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let seen = 0;
    const chunks: Buffer[] = [];
    let killTimer: NodeJS.Timeout | undefined;
    let failure: string | undefined;
    const decoder = onOutput ? new StringDecoder("utf8") : undefined;

    function collect(chunk: Buffer) {
      const available = MAX_OUTPUT_BYTES - seen;
      if (available > 0) {
        const part = chunk.subarray(0, available);
        chunks.push(part);
        const text = decoder?.write(part);
        if (text) onOutput?.(text);
      }
      seen += chunk.length;
    }
    function kill(killSignal: NodeJS.Signals) {
      try {
        if (group && child.pid) process.kill(-child.pid, killSignal);
        else child.kill(killSignal);
      } catch {
        // The process can exit between cancellation and delivery.
      }
    }
    function stop(reason: string) {
      if (failure) return;
      failure = reason;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 750);
    }
    function cancelled() { stop("Command cancelled."); }
    function cleanup() {
      signal.removeEventListener("abort", cancelled);
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
    }
    const timeout = setTimeout(() => stop("Command exceeded two minutes."), 120_000);
    signal.addEventListener("abort", cancelled, { once: true });
    if (signal.aborted) cancelled();
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", () => { cleanup(); reject(new Error("Could not start the approved command.")); });
    child.once("close", (code, exitSignal) => {
      if (failure) kill("SIGKILL");
      cleanup();
      const output = Buffer.concat(chunks).toString("utf8") + (seen > MAX_OUTPUT_BYTES ? "\n[output truncated]" : "");
      resolveResult({ success: !failure && code === 0, output: `${failure || `Exit ${code ?? exitSignal}`}\n${output}` });
    });
  });
}
