import { marked, type Token, type Tokens } from "marked";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { stripVTControlCharacters } from "node:util";
import { plainTerminal } from "./ui.js";

type MarkdownRow = { text: string; continuationIndent?: number; surface?: boolean };
const styles = { strong: [1, 22], em: [3, 23], link: [4, 24], codespan: [7, 27], del: [9, 29] } as const;
type Style = keyof typeof styles;

function styled(text: string, style: Style): string {
  const [open, close] = styles[style];
  const start = `\x1b[${open}m`;
  const end = `\x1b[${close}m`;
  return start + text.replaceAll(end, end + start) + end;
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
function decoded(text: string): string {
  return plainTerminal(text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (entity, id: string) => {
    if (!id.startsWith("#")) return entities[id] ?? entity;
    const code = id[1]?.toLowerCase() === "x" ? Number.parseInt(id.slice(2), 16) : Number(id.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
  }));
}

function inline(tokens: Token[]): string {
  return tokens.map((token) => {
    switch (token.type) {
      case "strong":
      case "em":
      case "del":
        return styled(inline(token.tokens ?? []), token.type);
      case "codespan":
        return styled(token.text, "codespan");
      case "link": {
        const label = inline(token.tokens ?? []);
        return styled(label, "link") + (stripVTControlCharacters(label) === token.href ? "" : ` (${token.href})`);
      }
      case "image":
        return inline(token.tokens ?? []) || token.text;
      case "br":
        return "\n";
      case "checkbox":
        return token.checked ? "[x] " : "[ ] ";
      case "text":
        return token.tokens?.length ? inline(token.tokens) : token.escaped ? token.text : decoded(token.text);
      default:
        return "tokens" in token && token.tokens?.length ? inline(token.tokens) : String("text" in token ? token.text : token.raw);
    }
  }).join("");
}

function wrap(text: string, width: number): MarkdownRow[] {
  return text.split("\n").flatMap((line) =>
    wrapAnsi(line, Math.max(1, width), { hard: true, trim: false }).split("\n").map((part, index) => ({
      text: part,
      continuationIndent: index ? 0 : undefined,
    })));
}

function markdownTable(table: Tokens.Table, width: number): MarkdownRow[] {
  const labels = table.header.map((cell) => inline(cell.tokens));
  const rows = table.rows.map((row) => row.map((cell) => inline(cell.tokens)));
  const desired = labels.map((label, column) =>
    rows.reduce((max, row) => Math.max(max, stringWidth(row[column] ?? "")), Math.max(1, stringWidth(label))));
  const widths = desired.map((size) => Math.min(size, 6));
  const gap = " │ ";
  let remaining = width - (widths.length - 1) * gap.length - widths.reduce((sum, size) => sum + size, 0);
  if (remaining < 0) {
    return (rows.length ? rows : [[]]).flatMap((row, index) => [
      ...(index ? [{ text: "" }] : []),
      ...labels.flatMap((label, column) =>
        wrap(styled(label || `Column ${column + 1}`, "strong") + "  " + (row[column] ?? ""), width)),
    ]);
  }
  while (remaining > 0) {
    const column = desired.reduce((best, size, at) =>
      size - widths[at]! > desired[best]! - widths[best]! ? at : best, 0);
    if (widths[column] === desired[column]) break;
    widths[column]!++;
    remaining--;
  }
  function renderRow(row: string[], head = false): MarkdownRow[] {
    const cells = widths.map((size, column) => wrap(row[column] ?? "", size));
    const height = cells.reduce((max, cell) => Math.max(max, cell.length), 1);
    return Array.from({ length: height }, (_, line) => ({
      text: cells.map((cell, column) => {
        const value = cell[line]?.text ?? "";
        const padding = Math.max(0, widths[column]! - stringWidth(value));
        const alignment = table.align[column];
        const left = alignment === "right" ? padding : alignment === "center" ? Math.floor(padding / 2) : 0;
        return " ".repeat(left) + (head ? styled(value, "strong") : value) + " ".repeat(padding - left);
      }).join(gap),
    }));
  }
  return [
    ...renderRow(labels, true),
    { text: widths.map((size) => "─".repeat(size)).join("─┼─") },
    ...rows.flatMap((row) => renderRow(row)),
  ];
}

function prefix(rows: MarkdownRow[], first: string, rest: string): MarkdownRow[] {
  return rows.map((row, index) => {
    const text = index ? rest : first;
    return { ...row, text: text + row.text,
      continuationIndent: row.continuationIndent === undefined ? undefined : row.continuationIndent + text.length };
  });
}

function blocks(tokens: Token[], width: number): MarkdownRow[] {
  return tokens.flatMap((token) => {
    switch (token.type) {
      case "heading":
        return wrap(styled(inline(token.tokens ?? []), "strong"), width);
      case "code": {
        const language = (token.lang as string | undefined)?.trim().split(/\s+/, 1)[0];
        return [
          ...(language ? wrap(styled(language, "em"), width) : []),
          ...wrap(token.text.replaceAll("\t", "    "), width),
        ].map((row) => ({ ...row, surface: true }));
      }
      case "list":
        return (token.items as Tokens.ListItem[]).flatMap((item, index) => {
          const checkbox = item.tokens[0]?.type === "checkbox" ? item.tokens[0] : undefined;
          const marker = (token.ordered ? `${Number(token.start) + index}. ` : "• ") + (checkbox ? inline([checkbox]) : "");
          const indent = marker.length < width ? marker : "";
          return prefix(blocks(checkbox ? item.tokens.slice(1) : item.tokens, width - indent.length), indent, " ".repeat(indent.length));
        });
      case "blockquote": {
        const marker = width > 3 ? "│ " : "";
        return prefix(blocks(token.tokens ?? [], width - marker.length), marker, marker);
      }
      case "table":
        return markdownTable(token as Tokens.Table, width);
      case "hr":
        return [{ text: "─".repeat(width) }];
      case "space":
        return token.raw.includes("\n\n") ? [{ text: "" }] : [];
      case "def":
        return [];
      default:
        return wrap(inline([token]), width);
    }
  });
}

export function markdownRows(source: string, width: number): MarkdownRow[] {
  const clean = plainTerminal(stripVTControlCharacters(source)).replaceAll("\t", "    ");
  try {
    return blocks(marked.lexer(clean, { gfm: true }), width);
  } catch {
    return wrap(clean, width);
  }
}
