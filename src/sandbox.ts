import { access, lstat, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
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
; Commands read like the user's own shell so toolchains under Xcode, Homebrew, or the home
; directory work. Private account data is denied after this rule, and writes stay limited.
(allow file-read* file-map-executable)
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
    ...[
      ".ssh", ".aws", ".gnupg", ".npmrc", ".netrc", ".config", ".codex", ".claude", ".kube", "Library/Keychains",
      ".docker", ".git-credentials", ".pypirc", ".gem/credentials", ".cargo/credentials", ".cargo/credentials.toml",
      ".terraform.d", ".azure", ".password-store", ".local/share/keyrings", "Library/Cookies",
      ".bash_history", ".zsh_history", ".zsh_sessions",
    ].map((item) => join(homedir(), item)),
  ];
  const paths = await Promise.all(sensitive.map(async (path) => realpath(path).catch(() => resolve(path))));
  return [...new Set(paths)];
}

// Home stays readable so toolchain shims find their installs. Temporary files, caches, and
// configuration that tools would write under the read-only home go to the scratch directory.
async function sandboxEnvironment(scratch: string): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    XDG_CONFIG_HOME: join(scratch, "config"), XDG_CACHE_HOME: join(scratch, "cache"), GOCACHE: join(scratch, "go-build"),
  };
  // Shims such as /usr/bin/git ask xcrun for the active tool. Inside the sandbox xcrun cannot
  // locate its per-user lookup cache and starts xcodebuild for every call (about a second, plus
  // log noise). Pointing it at the existing cache keeps lookups instant; the sandbox keeps it read-only.
  const xcrunCache = join(tmpdir(), "xcrun_db");
  if (process.platform === "darwin" && (await stat(xcrunCache).catch(() => undefined))?.isFile()) env.xcrun_db = xcrunCache;
  return env;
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
      env: await sandboxEnvironment(scratch),
    };
  }
  if (process.platform === "linux") {
    const wrapper = (await Promise.all(LINUX_SANDBOXES.map(executable))).findIndex(Boolean);
    if (wrapper >= 0) {
      const masks: string[] = [];
      for (const path of await protectedMounts()) {
        const attrs = await stat(path).catch(() => undefined);
        if (attrs?.isDirectory()) masks.push("--tmpfs", path);
        else if (attrs?.isFile()) masks.push("--ro-bind", "/dev/null", path);
      }
      // The host tree is read-only. Runtime directories hold Unix sockets such as Docker,
      // D-Bus, and agent sockets, which a read-only bind would still let a command connect to.
      const runtime = ["/tmp", "/run"];
      const legacyRun = await lstat("/var/run").catch(() => undefined);
      if (legacyRun?.isDirectory()) runtime.push("/var/run");
      return {
        bin: LINUX_SANDBOXES[wrapper]!,
        args: [
          "--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
          ...runtime.flatMap((path) => ["--tmpfs", path]),
          readOnlyWorkspace ? "--ro-bind" : "--bind", root, root, "--bind", scratch, scratch,
          ...masks,
          "--ro-bind-try", join(root, ".git"), join(root, ".git"),
          "--chdir", root, "--", bin, ...args,
        ],
        env: await sandboxEnvironment(scratch),
      };
    }
  }
  throw new Error("Workspace sandbox is unavailable. Install bubblewrap on Linux, or use explicit unrestricted command mode for a trusted repository.");
}
