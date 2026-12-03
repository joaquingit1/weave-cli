import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";

const MAX_ENTRIES = 20_000;
const MAX_MILLISECONDS = 4_000;
const MiB = 1024 * 1024;
const DAYS = 86_400_000;
const directoryOrder = ["Downloads", "Desktop", "Movies", "Documents", "Music", "Pictures"];

export async function diskUsage(
  root: string, age: number, minimumMiB: number, limit: number, signal: AbortSignal,
  excluded: (path: string) => boolean,
): Promise<string> {
  const started = performance.now();
  const now = Date.now();
  const cutoff = now - age * DAYS;
  const candidates: { path: string; bytes: number; age: number }[] = [];
  const folders = [root];
  let visited = 0;
  let directories = 0;
  let unreadable = 0;

  function withinBudget() {
    signal.throwIfAborted();
    return visited < MAX_ENTRIES && performance.now() - started < MAX_MILLISECONDS;
  }

  for (let at = 0; at < folders.length && withinBudget(); at++) {
    const folder = folders[at]!;
    const children: string[] = [];
    try {
      if (await realpath(folder) !== folder) continue;
      const entries = await opendir(folder, { bufferSize: 128 });
      directories++;
      for await (const entry of entries) {
        if (!withinBudget()) break;
        visited++;
        const path = join(folder, entry.name);
        if (excluded(path)) continue;
        if (entry.isDirectory()) {
          children.push(path);
        } else if (entry.isFile()) {
          const info = await lstat(path).catch(() => undefined);
          if (!info?.isFile() || info.mtimeMs > cutoff || info.blocks * 512 < minimumMiB * MiB) continue;
          candidates.push({ path: relative(root, path), bytes: info.blocks * 512, age: Math.floor((now - info.mtimeMs) / DAYS) });
          candidates.sort((a, b) => b.bytes - a.bytes || b.age - a.age || a.path.localeCompare(b.path));
          if (candidates.length > limit) candidates.pop();
        }
      }
    } catch {
      signal.throwIfAborted();
      unreadable++;
    }
    if (at === 0) {
      const rank = (path: string) => {
        const index = directoryOrder.indexOf(basename(path));
        return index < 0 ? directoryOrder.length : index;
      };
      children.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    }
    folders.push(...children);
  }

  const status = withinBudget() ? "Scan complete" : "Partial scan (time or entry budget reached)";
  return [
    `${status} · ${visited.toLocaleString("en-US")} entries · ${directories} directories · ${((performance.now() - started) / 1000).toFixed(1)}s`,
    `Filters · ${age}+ days old · ${minimumMiB}+ MiB allocated`,
    ...(unreadable ? [`${unreadable} unreadable directories skipped.`] : []),
    ...candidates.map((file) => `${(file.bytes / MiB).toFixed(1)} MiB allocated · ${file.age} days old · ${JSON.stringify(file.path)}`),
    ...(candidates.length ? [] : [`No sampled regular files matched ${age}+ days and ${minimumMiB}+ MiB allocated.`]),
  ].join("\n");
}
