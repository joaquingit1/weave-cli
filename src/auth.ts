import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

export const HOSTED_URL = "https://router.weaveos.com";
export const SETUP_URL = "https://app.weaveos.com/start";
const MAX_AUTH_BYTES = 4096;

export interface Connection {
  baseUrl: string;
  key: string;
}

export function configDir(): string {
  return resolve(process.env.WEAVE_CLI_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "weave-cli"));
}

export function routerUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Use a valid Router URL, including https://.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("Router URLs require HTTPS except on loopback.");
  }
  if (url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
    throw new Error("Router URLs cannot contain credentials, a query, or a fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

export function routerKey(value: string): string {
  const key = value.trim();
  if (!/^rk_[A-Za-z0-9_-]{1,500}$/.test(key)) {
    throw new Error("Use a Weave Router inference key beginning with rk_.");
  }
  return key;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function savedConnection(): Promise<Connection | undefined> {
  try {
    const directory = await lstat(configDir());
    if (!directory.isDirectory() || (process.platform !== "win32" && (directory.mode & 0o077))) {
      throw new Error("The Weave CLI config directory must be private and cannot be a symlink.");
    }
    const file = await open(join(configDir(), "auth.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_AUTH_BYTES || (process.platform !== "win32" && (info.mode & 0o077))) {
        throw new Error("The Weave CLI credentials file must be a private, regular file.");
      }
      const buffer = Buffer.alloc(MAX_AUTH_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_AUTH_BYTES) throw new Error("The Weave CLI credentials file is too large.");
      let value: Partial<Connection>;
      try {
        value = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as Partial<Connection>;
        if (!value || typeof value.baseUrl !== "string" || typeof value.key !== "string") throw new Error();
      } catch {
        throw new Error("The Weave CLI credentials file is invalid. Run weave-cli login to replace it.");
      }
      return { baseUrl: routerUrl(value.baseUrl), key: routerKey(value.key) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (missing(error)) return undefined;
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new Error("The Weave CLI credentials file cannot be a symlink.");
    }
    throw error;
  }
}

export async function connectionFor(baseOverride?: string): Promise<Connection | undefined> {
  const explicitBaseUrl = baseOverride || process.env.WEAVE_ROUTER_URL;
  if (process.env.WEAVE_ROUTER_KEY) {
    return { baseUrl: routerUrl(explicitBaseUrl || HOSTED_URL), key: routerKey(process.env.WEAVE_ROUTER_KEY) };
  }
  const saved = await savedConnection();
  if (saved && explicitBaseUrl && routerUrl(explicitBaseUrl) !== saved.baseUrl) return undefined;
  return saved;
}

export async function verifyConnection(connection: Connection, signal?: AbortSignal): Promise<void> {
  const runSignal = AbortSignal.any([AbortSignal.timeout(6500), ...(signal ? [signal] : [])]);
  async function check(path: string, headers?: HeadersInit) {
    try {
      const response = await fetch(connection.baseUrl + path, { headers, redirect: "error", signal: runSignal });
      await response.body?.cancel();
      return response.status;
    } catch {
      if (signal?.aborted) throw signal.reason;
      throw new Error("Could not reach the Router. Check the endpoint and your connection.");
    }
  }
  const health = await check("/health");
  if (health < 200 || health >= 300) throw new Error(`Router health check returned HTTP ${health}.`);
  const status = await check("/validate", { "X-Weave-Router-Key": connection.key });
  if (status === 401 || status === 403) throw new Error("Weave Router rejected the key. Get a new key and run weave-cli login.");
  if (status < 200 || status >= 300) throw new Error(`Router key validation returned HTTP ${status}.`);
}

export async function saveConnection(connection: Connection): Promise<void> {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw new Error("The Weave CLI config directory must be private and cannot be a symlink.");
  }
  const temp = join(dir, `auth-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(connection) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, "auth.json"));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function logout(): Promise<void> {
  try {
    const info = await lstat(configDir());
    if (!info.isDirectory()) throw new Error("The Weave CLI config directory cannot be a symlink.");
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  await rm(join(configDir(), "auth.json"), { force: true });
}
