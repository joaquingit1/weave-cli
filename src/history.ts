import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { shortOutput } from "./workspace.js";

export interface Conversation {
  recent: MessageParam[][];
  earlier: string[];
}

const RECENT_BYTES = 192_000;
const RECENT_TURNS = 16;
const EARLIER_TURNS = 20;

export function emptyConversation(): Conversation {
  return { recent: [], earlier: [] };
}

function excerpt(message?: MessageParam): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

function recap(turn: MessageParam[]): string {
  const files = new Set<string>();
  for (const message of turn) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== "tool_use" || !["edit_file", "create_file"].includes(block.name)) continue;
      const input = block.input as { path?: unknown } | null;
      if (typeof input?.path === "string") files.add(shortOutput(input.path, 180));
    }
  }
  return [
    `Request: ${shortOutput(excerpt(turn[0]), 650)}`,
    `Result: ${shortOutput(excerpt(turn.at(-1)), 1000)}`,
    files.size ? `File edit targets: ${[...files].slice(0, 8).join(", ")}` : "",
  ].filter(Boolean).join("\n");
}

export function remember(history: Conversation, turn: MessageParam[]): Conversation {
  const recent = [...history.recent, turn];
  const earlier = [...history.earlier];
  const sizes = recent.map((entry) => Buffer.byteLength(JSON.stringify(entry)));
  let bytes = sizes.reduce((total, size) => total + size, 0);
  while (recent.length > RECENT_TURNS || bytes > RECENT_BYTES) {
    const oldest = recent.shift();
    if (!oldest) break;
    earlier.push(recap(oldest));
    bytes -= sizes.shift() ?? 0;
  }
  return { recent, earlier: earlier.slice(-EARLIER_TURNS) };
}
