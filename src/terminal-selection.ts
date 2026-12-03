import { spawn } from "node:child_process";
import { stdout } from "node:process";
import stringWidth from "string-width";

export type Position = { line: number; column: number };
export type Selection = { anchor: Position; focus: Position };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function selectionBounds(selection: Selection) {
  const { anchor, focus } = selection;
  return anchor.line < focus.line || (anchor.line === focus.line && anchor.column <= focus.column)
    ? [anchor, focus] as const : [focus, anchor] as const;
}

export function selectedLine(text: string, index: number, selection: Selection) {
  const [start, end] = selectionBounds(selection);
  if (index < start.line || index > end.line) return { before: text, selected: "", after: "" };
  const left = index === start.line ? start.column : 0;
  const right = index === end.line ? end.column : Infinity;
  let before = "", selected = "", after = "", at = 0;
  for (const { segment } of graphemes.segment(text)) {
    const next = at + stringWidth(segment);
    if (next <= left) before += segment;
    else if (at < right && right > left) selected += segment;
    else after += segment;
    at = next;
  }
  return { before, selected, after };
}

export function selectedText(lines: readonly { text: string; continuationIndent?: number }[], selection: Selection): string {
  const [start, end] = selectionBounds(selection);
  return lines.slice(start.line, end.line + 1).map(({ text, continuationIndent }, index) => {
    const part = selectedLine(text, start.line + index, selection).selected;
    if (!index) return part;
    return continuationIndent === undefined ? "\n" + part : part.slice(continuationIndent);
  }).join("");
}

export async function copySelection(text: string): Promise<void> {
  if (!text) return;
  if (process.platform !== "darwin") {
    stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("The clipboard was unavailable.")));
    child.stdin.on("error", reject);
    child.stdin.end(text);
  });
}
