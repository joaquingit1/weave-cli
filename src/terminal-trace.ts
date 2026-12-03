import type { Event } from "./session.js";
import type { Snapshot } from "./store.js";
import { object, toolsFor } from "./tools.js";
import { shortOutput } from "./workspace.js";
import { stripVTControlCharacters } from "node:util";

export type Entry = {
  kind: "prompt" | "answer" | "local" | "error" | "trace" | "meta";
  text: string;
  heading?: string;
  target?: string;
  id?: string;
  failed?: boolean;
  expanded?: string;
  summary?: string;
};

export type WorkerTranscript = Omit<Extract<Event, { type: "worker" }>, "type"> & { entries: Entry[] };
export type Transcripts = { entries: Entry[]; workers: WorkerTranscript[] };

const verbs: Record<string, [string, string, string]> = {
  read_file: ["Reading", "Read", "Read failed"],
  list_files: ["Listing", "Listed", "List failed"],
  search_files: ["Searching", "Searched", "Search failed"],
  edit_file: ["Editing", "Edited", "Edit failed"],
  create_file: ["Creating", "Created", "Create failed"],
  run_command: ["Running", "Ran", "Command failed"],
  delegate: ["Delegating", "Delegated", "Delegation failed"],
  inspect_disk: ["Scanning storage", "Scanned storage", "Storage scan failed"],
};

export function toolPhase(name: string) {
  if (["list_files", "read_file", "search_files"].includes(name)) return "Exploring";
  return verbs[name]?.[0] ?? "Working";
}

function commandTarget(bin: string, args: unknown): string {
  if (!Array.isArray(args)) return bin;
  const printable = [bin, ...args.slice(0, 80)].flatMap((arg) => typeof arg !== "string" ? [] :
    /^[\w./:@%+=,-]+$/.test(arg) ? [arg] : [JSON.stringify(arg)]);
  return shortOutput(printable.join(" "), 360);
}

export function traceRow(
  start: Extract<Event, { type: "trace_start" }>,
  end?: { output: string; error: boolean },
  liveOutput = "",
): Entry {
  const { name, args } = start;
  const [doing, done, failure] = verbs[name] ?? ["Calling", "Called", "Call failed"];
  const bin = typeof args?.command === "string" ? args.command : start.target;
  let target = name === "run_command" ? commandTarget(bin, args?.args) : start.target;
  if (name === "search_files" && typeof args?.query === "string") {
    target = `${JSON.stringify(shortOutput(args.query, 100))} in ${target}`;
  }
  const row: Entry = {
    kind: "trace", id: start.id, heading: end?.error ? failure : end ? done : doing,
    target: target || (Object.hasOwn(verbs, name) ? "" : name), failed: end?.error, text: "",
  };
  if (name === "run_command") {
    const output = stripVTControlCharacters(end?.output ?? liveOutput).replace(/\r\n?/g, "\n").trimEnd();
    const lines = output ? output.split("\n") : [];
    const status = end ? lines.shift() : undefined;
    const preview = lines.slice(-3).map((line) => shortOutput(line, 220).split("\n")[0]);
    if (status && /^Command cancelled|^Cancelled$/.test(status)) {
      row.heading = "Command cancelled";
      row.failed = false;
      row.summary = "";
    } else if (end?.error && status === "Command was not approved.") {
      row.heading = "Command declined";
      row.failed = false;
      row.summary = "";
    } else if (end?.error) {
      row.summary = status || "";
    }
    row.text = [
      status && shortOutput(status, 220).split("\n")[0],
      ...preview,
      ...(lines.length > preview.length || lines.some((line) => line.length > 220) ? ["… Ctrl+O for full output"] : []),
    ].filter((line) => line !== undefined).join("\n");
    const argv = Array.isArray(args?.args) ? JSON.stringify([bin, ...args.args]) : "";
    row.expanded = [argv, output].filter(Boolean).join("\n");
    return row;
  }
  if (!end) return row;
  if (end.error) {
    const output = stripVTControlCharacters(end.output).replace(/\r\n?/g, "\n").trim();
    row.summary = output.split("\n", 1)[0] ?? "";
    row.expanded = output;
    if (output === "Edit was not approved." || output === "File creation was not approved.") {
      row.heading = name === "edit_file" ? "Edit declined" : "Creation declined";
      row.failed = false;
      row.summary = "";
    }
  } else if (name === "edit_file" || name === "create_file") {
    const before = name === "edit_file" && typeof args?.old_text === "string" ? args.old_text : "";
    const replacement = name === "edit_file" ? args?.new_text : args?.content;
    if (typeof replacement === "string") {
      const patch = changePreview(before, replacement);
      row.target += ` (+${patch.added} -${patch.removed})`;
      row.text = patch.text;
      row.expanded = patch.expanded;
    }
  } else {
    const output = stripVTControlCharacters(end.output).replace(/\r\n?/g, "\n").trimEnd();
    const lines = output.split("\n");
    const preview = name === "inspect_disk" ? 5 : 3;
    row.text = lines.slice(0, preview).map((line) => shortOutput(line, 180).split("\n")[0]).join("\n");
    if (lines.length > preview || lines.some((line) => line.length > 180)) row.text += "\n… Ctrl+O for full output";
    row.expanded = output || undefined;
  }
  return row;
}

function savedWorkers(output: string, tasks: unknown, indexInHistory: number): WorkerTranscript[] {
  try {
    const list: unknown = JSON.parse(output);
    if (!Array.isArray(list)) return [];
    return list.flatMap((value, index) => {
      const item = object(value);
      if (typeof item.name !== "string" || (item.status !== "finished" && item.status !== "failed")) return [];
      const prompt: unknown = Array.isArray(tasks) ? tasks[index]?.prompt : undefined;
      const report = typeof item.report === "string" ? item.report : "";
      const entries: Entry[] = [];
      if (typeof prompt === "string") entries.push({ kind: "prompt", text: prompt });
      if (report) entries.push({ kind: item.status === "failed" ? "error" : "answer", text: report });
      return [{
        id: `saved-worker-${indexInHistory}-${index}`, name: item.name, state: item.status,
        model: typeof item.model === "string" ? item.model : undefined,
        entries,
      }];
    });
  } catch {
    return [];
  }
}

function changePreview(before: string, after: string) {
  const lines = (text: string) => text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const removed = lines(before);
  const added = lines(after);
  let left = 0;
  let right = 0;
  while (left < Math.min(removed.length, added.length) && removed[left] === added[left]) left++;
  while (right < Math.min(removed.length, added.length) - left && removed[removed.length - right - 1] === added[added.length - right - 1]) right++;
  const removedCount = removed.length - left - right;
  const addedCount = added.length - left - right;
  // The input is an exact replacement hunk. These previews show that hunk, not a repository-wide diff.
  const preview = (limit: number) => [
    ...removed.slice(left, left + Math.min(limit, removedCount)).map((line) => "- " + shortOutput(line, 220)),
    ...added.slice(left, left + Math.min(limit, addedCount)).map((line) => "+ " + shortOutput(line, 220)),
    ...(removedCount > limit || addedCount > limit ? ["…"] : []),
  ].join("\n");
  return {
    removed: removedCount,
    added: addedCount,
    text: preview(3) || "Line ending changed",
    expanded: removedCount > 3 || addedCount > 3 ? preview(18) : undefined,
  };
}

export function recentTranscripts(snapshot?: Snapshot): Transcripts {
  if (!snapshot) return { entries: [], workers: [] };
  const entries: (Entry | undefined)[] = [];
  const workers: WorkerTranscript[] = [];
  const definitions = toolsFor(false, false);
  for (const turn of snapshot.history.recent) {
    const calls = new Map<string, { at: number; start: Extract<Event, { type: "trace_start" }> }>();
    for (const [index, message] of turn.entries()) {
      if (typeof message.content === "string") {
        entries.push({ kind: message.role === "assistant" ? "answer" : "prompt", text: message.content });
        continue;
      }
      for (const block of message.content) {
        if (block.type === "text") {
          entries.push({ kind: index === 0 ? "prompt" : "answer", text: block.text });
        } else if (block.type === "tool_use") {
          let args: Record<string, unknown> = {};
          try { args = object(block.input); } catch { /* Tool errors are shown by the recorded result. */ }
          const start = {
            type: "trace_start" as const, id: block.id, name: block.name,
            target: definitions.get(block.name)?.label(args) ?? "", args,
          };
          calls.set(block.id, { at: entries.length, start });
          entries.push(block.name === "delegate" ? undefined : traceRow(start));
        } else if (block.type === "tool_result") {
          const call = calls.get(block.tool_use_id);
          if (!call) continue;
          const output = typeof block.content === "string" ? block.content : block.content?.flatMap(
            (part) => part.type === "text" ? [part.text] : [],
          ).join("\n") ?? "";
          if (call.start.name === "delegate" && !block.is_error) {
            workers.push(...savedWorkers(output, call.start.args?.tasks, call.at));
          } else {
            entries[call.at] = traceRow(call.start, { output, error: !!block.is_error });
          }
          calls.delete(block.tool_use_id);
        }
      }
    }
  }
  const main = entries.filter((entry) => entry !== undefined).slice(-200);
  return { entries: main.length ? main : [{ kind: "local", heading: "Session resumed", text: snapshot.title }], workers };
}
