import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { configDir } from "./auth.js";

export type Theme = "dark" | "light";

export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light";
}

export async function savedTheme(): Promise<Theme | undefined> {
  try {
    const file = await open(join(configDir(), "theme"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 8) return undefined;
      const buffer = Buffer.alloc(8);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const value = buffer.toString("utf8", 0, bytesRead).trim();
      return isTheme(value) ? value : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export async function saveTheme(theme: Theme): Promise<void> {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("The Weave CLI config directory must be a directory.");
  const temp = join(dir, `theme-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(theme + "\n");
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, "theme"));
  } finally {
    await rm(temp, { force: true });
  }
}
