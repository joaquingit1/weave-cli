import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configDir } from "./auth.js";

const MAC_SANDBOX = "/usr/bin/sandbox-exec";
const LINUX_SANDBOXES = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
const SEATBELT = `
(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow system-mac-syscall (mac-policy-name "vnguard"))
(allow system-mac-syscall
  (require-all (mac-policy-name "Sandbox") (mac-syscall-number 67)))
(allow file-read-metadata file-test-existence)
(allow file-map-executable file-read*
  (literal "/")
  (subpath "/bin") (subpath "/sbin") (subpath "/usr") (subpath "/opt/homebrew")
  (subpath "/System") (subpath "/Library/Apple") (subpath "/Library/Developer")
  (subpath "/private/etc") (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (subpath (param "WORKSPACE")) (subpath (param "SCRATCH")))
(allow file-write* (literal "/dev/null") (subpath (param "SCRATCH")))
(allow file-read* file-write-data file-ioctl (literal "/dev/dtracehelper"))
(allow mach-lookup
  (global-name "com.apple.system.logger") (global-name "com.apple.logger")
  (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.logd")
  (global-name "com.apple.cfprefsd.daemon"))
`;

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function quotePath(path: string): string {
  // Seatbelt strings use the same escape forms for quotes, whitespace, and backslashes.
  return JSON.stringify(path);
}

export async function protectedMounts(): Promise<string[]> {
  const sensitive = [
    configDir(),
    ...[".ssh", ".aws", ".gnupg", ".npmrc", ".netrc", ".config", ".codex", ".claude", ".kube", "Library/Keychains"]
      .map((item) => join(homedir(), item)),
  ];
  const paths = await Promise.all(sensitive.map(async (path) => realpath(path).catch(() => resolve(path))));
  return [...new Set(paths)];
}

export async function sandboxedCommand(root: string, scratch: string, bin: string, args: string[], readOnlyWorkspace: boolean) {
  // A sandbox is enforced below the command's argv, including its descendants.
  if (process.platform === "darwin" && await executable(MAC_SANDBOX)) {
    const protectedPaths = await protectedMounts();
    const denies = protectedPaths.map((path) => `(subpath ${quotePath(path)})`).join(" ");
    const gitPath = quotePath(join(root, ".git"));
    const workspaceWrites = readOnlyWorkspace ? "" : '\n(allow file-write* (subpath (param "WORKSPACE")))';
    const policy = SEATBELT + workspaceWrites + `\n(deny file-read* file-write* ${denies})\n(deny file-write* (subpath ${gitPath}))`;
    return {
      bin: MAC_SANDBOX,
      args: ["-D", `WORKSPACE=${root}`, "-D", `SCRATCH=${scratch}`, "-p", policy, "/usr/bin/env", "--", bin, ...args],
    };
  }
  if (process.platform === "linux") {
    const wrapper = (await Promise.all(LINUX_SANDBOXES.map(executable))).findIndex(Boolean);
    if (wrapper >= 0) {
      const paths = ["/usr", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/opt"];
      const masks: string[] = [];
      for (const path of (await protectedMounts()).filter((item) => item.startsWith(root + "/"))) {
        const attrs = await stat(path).catch(() => undefined);
        if (attrs?.isDirectory()) masks.push("--tmpfs", path);
        else if (attrs?.isFile()) masks.push("--ro-bind", "/dev/null", path);
      }
      return {
        bin: LINUX_SANDBOXES[wrapper]!,
        args: [
          "--unshare-all", "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
          ...paths.flatMap((path) => ["--ro-bind-try", path, path]),
          readOnlyWorkspace ? "--ro-bind" : "--bind", root, root, "--bind", scratch, scratch,
          ...masks,
          "--ro-bind-try", join(root, ".git"), join(root, ".git"),
          "--chdir", root, "--", bin, ...args,
        ],
      };
    }
  }
  throw new Error("Workspace sandbox is unavailable. Install bubblewrap on Linux, or use explicit unrestricted command mode for a trusted repository.");
}
