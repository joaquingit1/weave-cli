import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configDir } from "./auth.js";
import type { Conversation } from "./history.js";

export interface Snapshot {
  version: 1;
  id: string;
  title: string;
  root: string;
  endpoint: string;
  updated: string;
  history: Conversation;
}

const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_BYTES = 512 * 1024;

function privateMode(mode: number): boolean {
  return process.platform === "win32" || !(mode & 0o077);
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
function validHistory(value: unknown): value is Conversation {
  const history = value as Partial<Conversation> | null;
  return !!history && Array.isArray(history.earlier) && history.earlier.length <= 20
    && history.earlier.every((item) => typeof item === "string")
    && Array.isArray(history.recent) && history.recent.length <= 16
    && history.recent.every((turn) => Array.isArray(turn) && turn.length > 1
      && turn[0]?.role === "user" && turn.at(-1)?.role === "assistant"
      && turn.every((message) => message && ["user", "assistant"].includes(message.role)
        && (typeof message.content === "string" || Array.isArray(message.content))));
}

export class SessionStore {
  private readonly directory = join(configDir(), "sessions");

  private async privateDirectory(create: boolean): Promise<void> {
    for (const path of [configDir(), this.directory]) {
      if (create) await mkdir(path, { mode: 0o700, recursive: true });
      const attrs = await lstat(path);
      if (!attrs.isDirectory() || !privateMode(attrs.mode)) throw new Error("Session storage must be a private directory.");
    }
  }

  async save(record: Snapshot): Promise<void> {
    if (!ID.test(record.id)) throw new Error("Invalid session ID.");
    await this.privateDirectory(true);
    const content = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(content) > MAX_BYTES) throw new Error("Session is too large to save.");
    const temp = join(this.directory, `${randomUUID()}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, this.path(record.id));
    } finally {
      await rm(temp, { force: true });
    }
  }

  async load(id: string): Promise<Snapshot> {
    if (!ID.test(id)) throw new Error("Invalid session ID. Run weave-cli sessions to see saved IDs.");
    try {
      await this.privateDirectory(false);
      return await this.read(id);
    } catch (error) {
      if (missing(error)) throw new Error("Session not found. Run weave-cli sessions to see saved IDs.");
      throw error;
    }
  }

  async list(root: string, endpoint?: string): Promise<Snapshot[]> {
    try {
      await this.privateDirectory(false);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const files = (await readdir(this.directory)).filter((file) => file.endsWith(".json") && ID.test(file.slice(0, -5)));
    const entries: { name: string; updated: number }[] = [];
    for (const name of files) {
      const info = await lstat(join(this.directory, name)).catch(() => undefined);
      if (info?.isFile()) entries.push({ name, updated: info.mtimeMs });
    }
    entries.sort((a, b) => b.updated - a.updated);
    const records: Snapshot[] = [];
    for (const { name } of entries) {
      const record = await this.read(name.slice(0, -5)).catch(() => undefined);
      if (record?.root === root && (endpoint === undefined || record.endpoint === endpoint)) records.push(record);
      if (records.length === 15) break;
    }
    return records.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  private path(id: string): string { return join(this.directory, id + ".json"); }

  private async read(id: string): Promise<Snapshot> {
    const handle = await open(this.path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const attrs = await handle.stat();
      if (!attrs.isFile() || !privateMode(attrs.mode) || attrs.size > MAX_BYTES) {
        throw new Error("Session file permissions or size are invalid.");
      }
      const bytes = Buffer.alloc(attrs.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > attrs.size) throw new Error("Session file changed while reading.");
      let record: Partial<Snapshot> | undefined;
      try {
        record = JSON.parse(bytes.toString("utf8", 0, bytesRead)) as Partial<Snapshot>;
      } catch {
        throw new Error("Saved session is corrupt.");
      }
      if (record?.id !== id || record.version !== 1 || typeof record.title !== "string" ||
          typeof record.root !== "string" || typeof record.endpoint !== "string" ||
          typeof record.updated !== "string" || !Number.isFinite(Date.parse(record.updated)) || !validHistory(record.history)) {
        throw new Error("Saved session is corrupt or has an unsupported format.");
      }
      return record as Snapshot;
    } finally {
      await handle.close();
    }
  }
}
