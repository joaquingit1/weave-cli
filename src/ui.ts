import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { spawn } from "node:child_process";
import { stderr, stdin, stdout } from "node:process";

export function plainTerminal(value: string): string {
  // Also disable bidi controls that could make an approval display misleading.
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
}

function color(code: string, value: string): string {
  return stderr.isTTY && !Object.hasOwn(process.env, "NO_COLOR") && process.env.TERM !== "dumb"
    ? `\u001b[${code}m${value}\u001b[0m` : value;
}

export function activity(label: string, value: string): void {
  const accent = /error|failed/i.test(label) ? "31" : "38;5;209";
  const detail = plainTerminal(value).replaceAll("\n", " ");
  stderr.write(`  ${color(accent, "+")} ${color("1", label)}  ${detail}\n`);
}

export function renderDiff(diff: string): void {
  const output = plainTerminal(diff).split("\n").map((line) => {
    if (line.startsWith("diff --git") || line === "Untracked files") return color("1", line);
    if (line.startsWith("@@")) return color("2", line);
    if (line.startsWith("+") && !line.startsWith("+++")) return color("32", line);
    if (line.startsWith("-") && !line.startsWith("---")) return color("31", line);
    return line;
  });
  stdout.write(output.join("\n") + "\n");
}

export function printText(text: string): void {
  stdout.write(plainTerminal(text));
}

export function openBrowser(url: string): Promise<boolean> {
  const command = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["explorer.exe", url]
    : ["xdg-open", url];
  const [bin, ...args] = command;
  if (!bin) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: "ignore",
      windowsHide: true,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|HOME|USERPROFILE|DISPLAY|WAYLAND_DISPLAY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|SYSTEMROOT|TMPDIR)$/i.test(key))),
    });
    const timer = setTimeout(() => { child.unref(); resolve(true); }, 650);
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode === 0); });
  });
}

export function terminalQuestion(prompt: string, options: { secret?: boolean; signal: AbortSignal }): Promise<string> {
  const hidden = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const output = options.secret ? hidden : stderr;
  const reader = createInterface({ input: stdin, output, terminal: true });
  if (options.secret) stderr.write(prompt);
  return new Promise((resolve, reject) => {
    function finish(error?: Error, answer?: string) {
      reader.removeListener("close", closed);
      options.signal.removeEventListener("abort", cancelled);
      reader.close();
      if (options.secret) stderr.write("\n");
      if (error) reject(error);
      else resolve(answer ?? "");
    }
    function closed() { finish(new Error("Input closed.")); }
    function cancelled() { finish(new Error("Cancelled.")); }
    reader.once("close", closed);
    reader.once("SIGINT", cancelled);
    options.signal.addEventListener("abort", cancelled, { once: true });
    if (options.signal.aborted) cancelled();
    else reader.question(options.secret ? "" : prompt, (answer) => finish(undefined, answer));
  });
}
