import { Box, Text } from "ink";
import wrapAnsi from "wrap-ansi";
import stringWidth from "string-width";
import { stripVTControlCharacters } from "node:util";
import { weaveArtwork } from "./terminal-art.js";
import { markdownRows } from "./terminal-markdown.js";
import { plainTerminal } from "./ui.js";
import type { Entry } from "./terminal-trace.js";
import { selectedLine, type Selection } from "./terminal-selection.js";

export interface Palette {
  bg: string; surface: string; ink: string; muted: string; line: string; accent: string; tool: string; good: string; bad: string; light: boolean;
}

export const dark: Palette = { bg: "#14161a", surface: "#1d2026", ink: "#eceaf0", muted: "#a3a8b2", line: "#434853", accent: "#f0a879", tool: "#9cb7ca", good: "#a0c7ad", bad: "#f49993", light: false };
export const light: Palette = { bg: "#fbf0e5", surface: "#f2e3d5", ink: "#212126", muted: "#66564c", line: "#a88b75", accent: "#9a431b", tool: "#3d5e76", good: "#37684a", bad: "#a12f32", light: true };

export type Choice = { value: string; label: string; note: string; active?: boolean; disabled?: boolean };
type Line = {
  text: string; tone: "ink" | "muted" | "accent" | "tool" | "bad" | "good"; styled?: string;
  bold?: boolean; surface?: boolean; bar?: boolean; patch?: "add" | "remove"; continuationIndent?: number;
};

export function crop(text: string, width: number): string {
  if (width <= 0) return "";
  const clean = plainTerminal(text).replace(/\s+/g, " ");
  if (stringWidth(clean) <= width) return clean;
  return (wrapAnsi(clean, Math.max(1, width - 1), { hard: true, trim: false }).split("\n")[0] ?? "").trimEnd() + "…";
}

export function ChoiceList({ items, selected, width, limit, palette, slash }: {
  items: readonly Choice[]; selected: number; width: number; limit: number; palette: Palette; slash?: boolean;
}) {
  const start = Math.max(0, Math.min(selected - limit + 1, items.length - limit));
  const commandList = items.some(({ value }) => value.startsWith("/"));
  const labelCap = slash ? 18 : commandList ? 23 : 35;
  const labelWidth = width < 42 ? width - 6 : Math.min(labelCap, Math.floor(width * 0.53));
  return <Box flexDirection="column" width={width} overflow="hidden">
    {items.slice(start, start + limit).map((item, index) => {
      const active = start + index === selected;
      const label = crop(slash ? item.value : item.label, labelWidth);
      const extra = width - labelWidth - 6;
      return <Box key={item.value} width={width} height={1} paddingX={1} backgroundColor={active ? palette.surface : palette.bg}>
        <Text color={palette.accent}>{active ? "› " : "  "}</Text>
        <Text bold={active} color={item.disabled ? palette.muted : palette.ink}>{label}</Text>
        {extra > 5 && <Text color={palette.muted}>{" ".repeat(Math.max(0, labelWidth - stringWidth(label)) + 1)}
          {crop(slash && !item.disabled ? item.label : item.value.startsWith("/") && !slash ? `${item.value}  ${item.note}` : item.note, extra)}</Text>}
        {item.active && <Text color={palette.accent}> ✓</Text>}
      </Box>;
    })}
  </Box>;
}

function linesFor(entry: Entry, width: number, expanded: boolean): Line[] {
  const prompt = entry.kind === "prompt";
  const trace = entry.kind === "trace";
  const meta = entry.kind === "meta";
  const hasTitle = entry.heading !== undefined;
  const indent = width >= 8 ? 2 : 0;
  if (entry.kind === "answer") {
    const prefix = " ".repeat(indent);
    const rows = markdownRows(entry.text, width - indent).slice(-450);
    return [...rows.map((row): Line => ({
      text: prefix + stripVTControlCharacters(row.text), styled: prefix + row.text, tone: "ink", surface: row.surface,
      continuationIndent: row.continuationIndent === undefined ? undefined : indent + row.continuationIndent,
    })), { text: "", tone: "ink" }];
  }
  if (!expanded && trace && (entry.failed || entry.summary !== undefined)) {
    return [{
      text: crop("◇ " + [entry.heading, entry.summary, entry.target].filter(Boolean).join(" · "), width),
      tone: "muted",
    }];
  }
  const tone = entry.kind === "error" || entry.failed ? "bad" : meta || trace ? "muted" : "ink";
  const lines: Line[] = [];
  if (hasTitle) lines.push({
    text: crop(`${trace ? "◇" : "•"} ${entry.heading}${entry.target ? " " + entry.target : ""}`, width),
    tone: entry.failed || entry.kind === "error" ? "bad" : trace ? "tool" : "accent",
    bold: true,
  });
  const detail = (expanded && entry.expanded !== undefined ? entry.expanded : entry.text);
  const rows = detail ? plainTerminal(stripVTControlCharacters(detail)).replaceAll("\t", "    ").split("\n") : [];
  for (const body of expanded && trace ? rows : rows.slice(-450)) {
    const isDiff = entry.heading === "Edited" || entry.heading === "Created" || entry.heading === "Git diff";
    const patch = isDiff && /^\+(?!\+)/.test(body) ? "add" : isDiff && /^-(?!-)/.test(body) ? "remove" : undefined;
    for (const [index, wrapped] of wrapAnsi(body, Math.max(1, width - indent), { hard: true, trim: false }).split("\n").entries()) {
      const prefix = !indent ? "" : lines.length === 0 ? prompt ? "› " : meta ? "  " : "• "
        : trace && lines.length === 1 && !patch ? "└ " : "  ";
      lines.push({
        text: prefix + wrapped, tone: patch === "add" ? "good" : patch === "remove" ? "bad" : tone,
        surface: prompt, bar: prompt, patch, continuationIndent: index ? prefix.length : undefined,
      });
    }
  }
  return trace ? lines : [...lines, { text: "", tone: "ink" }];
}

const cachedLines = new WeakMap<Entry, { width: number; expanded: boolean; lines: Line[] }>();

export function transcriptLines(entries: Entry[], width: number, expanded: boolean): Line[] {
  const rows: Line[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (!expanded && entry.kind === "trace" && entry.failed) {
      let last = index;
      while (entries[last + 1]?.kind === "trace" && entries[last + 1]?.failed) last++;
      if (last > index) {
        const latest = entries[last]!;
        rows.push({
          text: crop(`◇ ${last - index + 1} tool failures · ` + [latest.heading, latest.summary].filter(Boolean).join(" · "), width),
          tone: "muted",
        });
        index = last;
        continue;
      }
    }
    const cached = cachedLines.get(entry);
    if (cached?.width === width && cached.expanded === expanded) {
      rows.push(...cached.lines);
    } else {
      const lines = linesFor(entry, width, expanded);
      cachedLines.set(entry, { width, expanded, lines });
      rows.push(...lines);
    }
  }
  return rows;
}

export function Transcript({ lines, width, height, offset, palette, fromTop, selection }: {
  lines: Line[]; width: number; height: number; offset: number; palette: Palette; fromTop?: boolean; selection?: Selection;
}) {
  const afterEnd = Math.max(0, lines.length - height);
  const start = fromTop ? Math.min(afterEnd, offset) : Math.max(0, afterEnd - offset);
  return <Box height={height} flexDirection="column" overflow="hidden">
    {lines.slice(start, start + height).map((line, index) => {
      const background = line.patch === "add" ? palette.light ? "#e1ece2" : "#22372c"
        : line.patch === "remove" ? palette.light ? "#f4dddd" : "#412826"
          : line.surface ? palette.surface : undefined;
      const text = line.text || " ";
      const padding = background ? " ".repeat(Math.max(0, width - stringWidth(text))) : "";
      const highlight = selection && selectedLine(text, start + index, selection);
      return <Text key={start + index} color={palette[line.tone]} bold={line.bold} backgroundColor={background}>
        {highlight?.selected ? <>{highlight.before}<Text inverse>{highlight.selected}</Text>{highlight.after}</>
          : line.bar && text.startsWith("› ") ? <><Text color={palette.accent}>› </Text>{text.slice(2)}</> : line.styled || text}{padding}
      </Text>;
    })}
  </Box>;
}

export function Wordmark({ width, height, palette, monochrome }: {
  width: number; height: number; palette: Palette; monochrome: boolean;
}) {
  const art = weaveArtwork(width - 4, height, monochrome);
  return art ? <Box marginBottom={2}><Text color={monochrome ? undefined : palette.accent}>{art}</Text></Box> : null;
}

export function Welcome({ width, height, palette, monochrome }: {
  width: number; height: number; palette: Palette; monochrome: boolean;
}) {
  if (height < 5) return <Text color={palette.accent} bold>Weave</Text>;
  return <Box height={height} alignItems="center" justifyContent="center" flexDirection="column" overflow="hidden">
    <Wordmark width={width} height={height - 4} palette={palette} monochrome={monochrome} />
    <Text bold color={palette.ink}>Start a session</Text>
    <Text color={palette.muted}>{width < 46 ? "Enter a task · Ctrl+P commands" : "Enter a task or open the command palette."}</Text>
  </Box>;
}
