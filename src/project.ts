import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function git(root: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", [
      "--no-optional-locks", "-c", "core.fsmonitor=false", "--literal-pathspecs", "-C", root, ...args,
    ], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SYSTEMROOT: process.env.SYSTEMROOT, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      timeout: 4000, maxBuffer: 2 * 1024 * 1024, signal, windowsHide: true,
    });
    return stdout;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
