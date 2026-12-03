import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, usePaste, useWindowSize } from "ink";
import wrapAnsi from "wrap-ansi";
import { basename } from "node:path";
import { homedir, release } from "node:os";
import { stdin, stdout } from "node:process";
import type { Event } from "./session.js";
import type { CatalogModel } from "./router.js";
import { approvalReview, type Approve, type PermissionMode } from "./permissions.js";
import type { Snapshot } from "./store.js";
import { plainTerminal } from "./ui.js";
import { ChoiceList, crop, dark, light, Transcript, transcriptLines, Welcome, Wordmark, type Choice, type Palette } from "./terminal-view.js";
import { isTheme, type Theme } from "./theme.js";
import { toolPhase, traceRow, type Entry, type Transcripts, type WorkerTranscript } from "./terminal-trace.js";
import { mouseOff, mouseOn, terminalInput, type PointerEvent } from "./terminal-input.js";
import { Activity } from "./terminal-activity.js";
import { copySelection, selectedText, type Position, type Selection } from "./terminal-selection.js";

interface TerminalOptions {
  root: string;
  endpoint: string;
  version: string;
  readOnly: boolean;
  unrestricted: boolean;
  setUnrestricted: (enabled: boolean) => void;
  permissions: PermissionMode;
  permissionChoices: readonly Choice[];
  setPermissions: (mode: PermissionMode) => void;
  models: (signal: AbortSignal) => Promise<CatalogModel[]>;
  selectModel: (model?: string) => void;
  theme?: Theme;
  saveTheme: (theme: Theme) => Promise<void>;
  initial: Transcripts;
  signal: AbortSignal;
  run: (prompt: string, signal: AbortSignal, notify: (event: Event) => void, approve: Approve) => Promise<string>;
  diff: (signal: AbortSignal) => Promise<string>;
  sessions: () => Promise<Snapshot[]>;
  resume: (snapshot: Snapshot) => Transcripts;
  reset: () => void;
}

const commands = [
  { label: "Choose a model", value: "/model", note: "Automatic routing or a specific model" },
  { label: "Change permissions", value: "/permissions", note: "Choose when to review edits and commands" },
  { label: "Execution scope", value: "/access", note: "Choose workspace or computer access" },
  { label: "New session", value: "/clear", note: "Keep the previous session on disk" },
  { label: "Git diff", value: "/diff", note: "Inspect workspace changes" },
  { label: "Recent sessions", value: "/sessions", note: "Resume work" },
  { label: "Subagents", value: "/subagents", note: "Open a subagent transcript" },
  { label: "Toggle trace details", value: "/trace", note: "Show or hide tool output" },
  { label: "Choose a theme", value: "/themes", note: "Dark or light" },
  { label: "Quit", value: "/exit", note: "Return to your shell" },
];
const commandsDuringTurn = new Set(["/diff", "/theme", "/themes", "/trace", "/help", "/subagents"]);
const themes = [
  { value: "light", label: "Light", note: "Soft peach" },
  { value: "dark", label: "Dark", note: "Charcoal" },
] as const;
type Menu = "palette" | "sessions" | "models" | "permissions" | "access" | "subagents" | "themes";
type Approval = ReturnType<typeof approvalReview> & { finish: (allowed: boolean) => void };
type SubagentLink = { id: string; label: string; worker?: WorkerTranscript };
const sidebarContextRows = 7;

function searchChoices(items: readonly Choice[], query: string): Choice[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    const haystack = `${item.label} ${item.value} ${item.note}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function subagentStatus(state: WorkerTranscript["state"]): string {
  return state === "started" ? "Working" : state === "finished" ? "Done" : "Failed";
}
const MAX_DRAFT = 64 * 1024;
const MAX_QUEUE = 8;
const MARKER = "\ue000";
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function draftText(value: string) {
  return plainTerminal(value.replaceAll("\r\n", "\n").replaceAll("\r", "\n"))
    .replaceAll("\t", "  ").replaceAll(MARKER, "");
}

function SubagentLinks({ items, focus, active, palette, width }: {
  items: SubagentLink[]; focus?: string; active?: string; palette: Palette; width: number;
}) {
  return items.map(({ id, label, worker }) => {
    const state = worker ? subagentStatus(worker.state) : "";
    const detail = state ? "  " + state : "";
    return <Text key={id} bold={id === active || id === focus} color={worker || id === "main" ? palette.tool : palette.muted}>
      {crop(`${id === focus ? "› " : worker ? "• " : id === "main" ? "‹ " : "  "}${label}`, width - detail.length)}
      <Text color={worker?.state === "failed" ? palette.bad : palette.muted}>{detail}</Text>
    </Text>;
  });
}

function prevIndex(text: string, at: number): number {
  return at > 0 ? segmenter.segment(text).containing(at - 1)?.index ?? 0 : 0;
}
function nextIndex(text: string, at: number): number {
  const point = segmenter.segment(text).containing(at);
  return point ? point.index + point.segment.length : text.length;
}

function Composer({ text, cursor, width, rows, palette, placeholder, locked }: {
  text: string; cursor: number; width: number; rows: number; palette: Palette; placeholder: string; locked?: boolean;
}) {
  const marked = text.slice(0, cursor) + MARKER + text.slice(cursor);
  const lines = wrapAnsi(marked, Math.max(1, width - 4), { hard: true, trim: false }).split("\n");
  const active = Math.max(0, lines.findIndex((line) => line.includes(MARKER)));
  const start = Math.max(0, Math.min(active, lines.length - rows));
  return <Box paddingX={1} flexDirection="column" height={rows} backgroundColor={palette.surface} overflow="hidden">
    {lines.slice(start, start + rows).map((line, index) => {
      const [before, after] = line.split(MARKER);
      const caret = after ? segmenter.segment(after).containing(0)?.segment ?? " " : " ";
      return <Text key={start + index} color={palette.ink} backgroundColor={palette.surface}>
        <Text bold color={palette.accent}>{start + index === 0 ? "› " : "  "}</Text>
        {before}{after !== undefined && (locked ? after : <><Text inverse>{caret}</Text>{after.slice(caret.length)}</>)}
        {!text && <Text color={palette.muted}>{locked ? "" : " "}{placeholder}</Text>}
      </Text>;
    })}
  </Box>;
}

function Rule({ width, color }: { width: number; color: string }) {
  return <Text color={color}>{"─".repeat(Math.max(1, width))}</Text>;
}

function Terminal(options: TerminalOptions & {
  wheel: (handle: ((delta: number) => void) | undefined) => void;
  pointer: (handle: ((event: PointerEvent) => void) | undefined) => void;
  background: (color: string) => void;
}) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [theme, setTheme] = useState<Theme>(options.theme ?? themes[0].value);
  const noColor = Object.hasOwn(process.env, "NO_COLOR") || process.env.TERM === "dumb";
  const [entries, setEntries] = useState(options.initial.entries);
  const [model, setModel] = useState("");
  const [pinnedModel, setPinnedModel] = useState("");
  const [permissions, setPermissions] = useState(options.permissions);
  const [unrestricted, setUnrestricted] = useState(options.unrestricted);
  const [activity, setActivity] = useState("");
  const [workers, setWorkers] = useState(options.initial.workers);
  const [workerView, setWorkerView] = useState<string>();
  const currentWorker = useRef<string | undefined>(undefined);
  const viewedWorker = workers.find((worker) => worker.id === workerView);
  const mainOffset = useRef(0);
  const pressedWorker = useRef<string | undefined>(undefined);
  const [workerFocus, setWorkerFocus] = useState<string>();
  const workerFocusRef = useRef<string | undefined>(undefined);
  function focusWorkerLink(id?: string) {
    workerFocusRef.current = id;
    setWorkerFocus(id);
  }
  const [running, setRunning] = useState(false);
  const [stats, setStats] = useState("");
  const [offset, writeOffset] = useState(0);
  const offsetRef = useRef(0);
  const [selectionRange, writeSelectionRange] = useState<Selection>();
  const selectionRef = useRef<Selection | undefined>(undefined);
  const drag = useRef<{ anchor: Position; pointer: PointerEvent } | undefined>(undefined);
  function setOffset(value: number) {
    offsetRef.current = value;
    writeOffset(value);
  }
  function setSelectionRange(value: Selection | undefined) {
    selectionRef.current = value;
    writeSelectionRange(value);
  }
  function clearSelection() {
    drag.current = undefined;
    setSelectionRange(undefined);
  }
  const [expanded, setExpanded] = useState(false);
  const draft = useRef({ text: "", cursor: 0 });
  const [editing, setEditing] = useState(draft.current);
  const [approval, setApproval] = useState<Approval>();
  const [approvalOffset, setApprovalOffset] = useState(0);
  const waitingApproval = useRef<Approval | undefined>(undefined);
  const displayedApproval = useRef<typeof approval>(undefined);
  const [menu, setMenu] = useState<Menu | undefined>(options.theme ? undefined : "themes");
  const themeIndex = themes.findIndex(({ value }) => value === theme);
  const [selection, setSelection] = useState(menu === "themes" ? themeIndex : 0);
  const selectedIndex = useRef(selection);
  const preview = menu === "themes" ? themes[selection]?.value ?? theme : theme;
  const palette = preview === "light" ? light : dark;
  useEffect(() => { if (!noColor) options.background(palette.bg); }, [noColor, options.background, palette.bg]);
  const search = useRef("");
  const [query, setQuery] = useState("");
  const [dismissedSlash, setDismissedSlash] = useState("");
  const [saved, setSaved] = useState<Snapshot[]>([]);
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [catalogStatus, setCatalogStatus] = useState("");
  const catalogRequest = useRef<AbortController | undefined>(undefined);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const history = useRef<string[]>([]);
  const active = useRef<AbortController | undefined>(undefined);
  const queue = useRef<string[]>([]);
  const [queued, setQueued] = useState<string[]>([]);
  const finalizing = useRef(false);
  const pendingText = useRef("");
  const textTimer = useRef<NodeJS.Timeout | undefined>(undefined);
  const wroteText = useRef(false);
  const flushedText = useRef(false);
  const traces = useRef(new Map<string, Extract<Event, { type: "trace_start" }>>());
  const commandLog = useRef<{ id: string; output: string; timer?: NodeJS.Timeout } | undefined>(undefined);

  useEffect(() => {
    function stop() {
      active.current?.abort(options.signal.reason);
      if (!active.current) exit();
      else finalizing.current = true;
    }
    options.signal.addEventListener("abort", stop, { once: true });
    if (options.signal.aborted) stop();
    return () => {
      options.signal.removeEventListener("abort", stop);
      active.current?.abort(new Error("Terminal closed."));
      waitingApproval.current?.finish(false);
      catalogRequest.current?.abort();
      if (textTimer.current) clearTimeout(textTimer.current);
      if (commandLog.current?.timer) clearTimeout(commandLog.current.timer);
    };
  }, [exit, options.signal]);

  function append(entry: Entry) {
    setEntries((all) => [...all, entry].slice(-200));
  }

  function updateWorkerEntries(id: string, change: (entries: Entry[]) => Entry[]) {
    setWorkers((all) => all.map((worker) => worker.id === id ? { ...worker, entries: change(worker.entries) } : worker));
  }

  function updateTrace(entry: Entry, worker?: string) {
    const change = (all: Entry[]) => all.some((item) => item.id === entry.id)
      ? all.map((item) => item.id === entry.id ? entry : item)
      : [...all, entry].slice(-200);
    if (worker) updateWorkerEntries(worker, change);
    else setEntries(change);
  }

  function flushText() {
    if (textTimer.current) clearTimeout(textTimer.current);
    textTimer.current = undefined;
    const value = pendingText.current;
    pendingText.current = "";
    if (!value) return;
    const continuing = flushedText.current;
    flushedText.current = true;
    setEntries((all) => {
      const last = all.at(-1);
      if (continuing && last?.kind === "answer") return [...all.slice(0, -1), { ...last, text: last.text + value }];
      return [...all, { kind: "answer", text: value } satisfies Entry].slice(-200);
    });
  }

  function event(event: Event) {
    if (event.type === "text") {
      wroteText.current = true;
      setActivity("");
      pendingText.current += event.text;
      textTimer.current ??= setTimeout(flushText, 34);
    }
    if (event.type === "notice") { flushText(); append({ kind: "local", text: event.message }); }
    if (event.type === "thinking") setActivity("Thinking");
    if (event.type === "model") setModel(event.model);
    if (event.type === "trace_start") {
      traces.current.set(event.id, event);
      if (event.worker) updateTrace(traceRow(event), event.worker);
      else {
        flushText();
        flushedText.current = false;
        setActivity(toolPhase(event.name));
        if (event.name !== "delegate") append(traceRow(event));
      }
    }
    if (event.type === "trace_end") {
      if (commandLog.current?.id === event.id) {
        clearTimeout(commandLog.current.timer);
        commandLog.current = undefined;
      }
      const start = traces.current.get(event.id);
      if (start && (start.name !== "delegate" || event.error)) updateTrace(traceRow(start, event), start.worker);
      traces.current.delete(event.id);
    }
    if (event.type === "trace_output") {
      const start = traces.current.get(event.id);
      if (!start) return;
      const log = commandLog.current?.id === event.id ? commandLog.current : { id: event.id, output: "" };
      commandLog.current = log;
      log.output += event.chunk;
      log.timer ??= setTimeout(() => {
        log.timer = undefined;
        if (commandLog.current === log) updateTrace(traceRow(start, undefined, log.output));
      }, 80);
    }
    if (event.type === "worker") {
      setWorkers((all) => all.some((item) => item.id === event.id)
        ? all.map((item) => item.id === event.id ? { ...item, state: event.state, model: event.model } : item)
        : [...all, { id: event.id, name: event.name, state: event.state, model: event.model, entries: [] }]);
    }
    if (event.type === "worker_text") {
      updateWorkerEntries(event.worker, (all) => {
        const last = all.at(-1);
        if (event.kind === "answer" && last?.kind === "answer") {
          return [...all.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...all, { kind: event.kind, text: event.text }].slice(-200);
      });
    }
    if (event.type === "usage") {
      flushText();
      const elapsed = event.elapsed < 1000 ? "<1s" : `${(event.elapsed / 1000).toFixed(1)}s`;
      setStats(`${(event.elapsed / 1000).toFixed(1)}s · ${event.requests} request${event.requests === 1 ? "" : "s"}`);
      append({ kind: "meta", text: `Worked for ${elapsed}` });
    }
  }

  const approve: Approve = (action, signal) => new Promise((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    const request = { ...approvalReview(action), finish };
    function finish(allowed: boolean) {
      signal.removeEventListener("abort", abort);
      if (waitingApproval.current === request) {
        waitingApproval.current = undefined;
        setApproval(undefined);
        setApprovalOffset(0);
      }
      resolve(allowed);
    }
    function abort() { finish(false); }
    waitingApproval.current = request;
    closeMenu();
    setApproval(request);
    setApprovalOffset(0);
    signal.addEventListener("abort", abort, { once: true });
  });

  async function run(prompt: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    wroteText.current = false;
    flushedText.current = false;
    setRunning(true);
    setStats("");
    setActivity("Thinking");
    if (currentWorker.current) mainOffset.current = 0;
    else setOffset(0);
    setSelectionRange(undefined);
    append({ kind: "prompt", text: prompt });
    let completed = false;
    try {
      const answer = await options.run(prompt, controller.signal, event, approve);
      const streamed = wroteText.current;
      flushText();
      if (!streamed && answer) append({ kind: "answer", text: answer });
      completed = !controller.signal.aborted;
    } catch (error) {
      flushText();
      append({ kind: controller.signal.aborted ? "local" : "error",
        text: controller.signal.aborted ? "Turn cancelled. Completed changes are kept."
          : error instanceof Error ? error.message : "The turn failed." });
    } finally {
      clearTimeout(commandLog.current?.timer);
      commandLog.current = undefined;
      traces.current.clear();
      active.current = undefined;
      setActivity("");
      setRunning(false);
      if (finalizing.current) exit();
      else if (completed || controller.signal.aborted) runNext();
    }
  }

  function updateQueue(next: string[]) {
    queue.current = next;
    setQueued(next);
  }

  function runNext() {
    const [next, ...remaining] = queue.current;
    if (active.current || !next) return;
    updateQueue(remaining);
    void run(next);
  }

  async function action(value: string) {
    if (active.current && !commandsDuringTurn.has(value)) return;
    closeMenu();
    if (value === "/exit" || value === "/quit") { exit(); return; }
    if (value === "/theme" || value === "/themes") { openMenu("themes"); return; }
    if (value === "/trace") { setExpanded((enabled) => !enabled); return; }
    try {
      if (value === "/clear") {
        options.reset();
        updateQueue([]);
        clearSelection();
        setEntries([]);
        setModel("");
        setWorkers([]);
        setStats("");
      } else if (value === "/diff") {
        append({ kind: "local", heading: "Git diff", text: await options.diff(options.signal) });
      } else if (value === "/sessions") {
        setSaved(await options.sessions());
        openMenu("sessions");
      } else if (value === "/subagents") {
        openMenu("subagents");
      } else if (value === "/model") {
        const request = new AbortController();
        catalogRequest.current = request;
        setCatalog([]);
        setCatalogStatus("Loading Router catalog…");
        openMenu("models");
        try {
          const models = await options.models(AbortSignal.any([request.signal, options.signal]));
          if (!request.signal.aborted) {
            setCatalog(models);
            setCatalogStatus(models.length ? "" : "The Router catalog is empty");
          }
        } catch (error) {
          if (!request.signal.aborted) setCatalogStatus(error instanceof Error ? error.message : "Model catalog unavailable");
        }
      } else if (value === "/permissions") {
        if (options.permissionChoices.length) openMenu("permissions");
        else append({ kind: "local", text: "Read-only mode is set for this run." });
      } else if (value === "/access") {
        if (options.readOnly) append({ kind: "local", text: "Read-only mode is set for this run." });
        else openMenu("access");
      } else if (value === "/help") openMenu("palette");
      else append({ kind: "error", text: "Unknown command. Press Ctrl+P for available commands." });
    } catch (error) {
      append({ kind: "error", text: error instanceof Error ? error.message : "Action failed." });
    }
  }

  function insert(input: string) {
    const value = draftText(input);
    const { text, cursor } = draft.current;
    if (Buffer.byteLength(text) + Buffer.byteLength(value) > MAX_DRAFT) {
      append({ kind: "local", text: "The prompt is limited to 64 KiB." });
      return;
    }
    updateDraft(text.slice(0, cursor) + value + text.slice(cursor), cursor + value.length);
  }
  function choose(index: number) { selectedIndex.current = index; setSelection(index); }
  function updateDraft(text: string, cursor = text.length) {
    if (draft.current.text !== text) { setDismissedSlash(""); choose(0); }
    draft.current = { text, cursor };
    setEditing(draft.current);
  }
  function changeQuery(value: string) {
    search.current = value.replaceAll("\n", " ").slice(0, 160);
    setQuery(search.current);
    choose(0);
  }
  function openMenu(next: Menu) {
    focusWorkerLink();
    changeQuery("");
    if (next === "themes") choose(themeIndex);
    setMenu(next);
  }
  function closeMenu() { catalogRequest.current?.abort(); setMenu(undefined); choose(0); }
  function openWorker(id: string) {
    if (!workerView) mainOffset.current = offsetRef.current;
    clearSelection();
    currentWorker.current = id;
    setWorkerView(id);
    setOffset(0);
  }
  function closeWorker() {
    clearSelection();
    focusWorkerLink();
    currentWorker.current = undefined;
    setWorkerView(undefined);
    setOffset(mainOffset.current);
  }
  function activateWorkerLink(id: string) {
    focusWorkerLink();
    if (id === "/subagents") openMenu("subagents");
    else if (id === "main") closeWorker();
    else openWorker(id);
  }
  const availableCommands = commands
    .filter(({ value }) => !options.readOnly || (value !== "/permissions" && value !== "/access"))
    .map((item) => running && !commandsDuringTurn.has(item.value)
      ? { ...item, note: "Available after this turn", disabled: true } : item);
  function slashMatches(text: string) {
    return /^\/[a-z-]*$/i.test(text) ? availableCommands.filter(({ value }) => value.startsWith(text.toLowerCase())) : [];
  }
  const slashItems = !menu && !approval && !viewedWorker && editing.text !== dismissedSlash ? slashMatches(editing.text) : [];
  const menuOptions: readonly Choice[] = menu === "themes"
    ? themes.map((item) => ({ ...item, active: item.value === theme })) : menu === "models" ? [
    { value: "", label: "Automatic", note: "Router chooses per request", active: !pinnedModel },
    ...catalog.map(({ id, provider }) => ({ value: id, label: id, note: provider, active: pinnedModel === id })),
  ] : menu === "access" ? [
    { value: "workspace", label: "Workspace sandbox", note: "Keep file tools and commands scoped to the workspace", active: !unrestricted },
    { value: "computer", label: "Computer access", note: permissions === "edits"
      ? "Switch to Approve commands or Full permissions to enable"
      : "Use file tools and commands outside the workspace", active: unrestricted, disabled: permissions === "edits" },
  ] : menu === "permissions" ? options.permissionChoices.map((item) => ({
    ...item, active: item.value === permissions,
    ...(item.value === "edits" && unrestricted ? { disabled: true, note: "Available with Workspace sandbox" } : {}),
  }))
    : menu === "sessions" ? saved.map((item) => ({ value: item.id, label: item.title, note: item.updated.slice(0, 10) }))
      : menu === "subagents" ? workers.slice().reverse().map((worker) => ({
        value: worker.id, label: worker.name,
        note: [subagentStatus(worker.state), worker.model].filter(Boolean).join(" · "),
        active: workerView === worker.id,
      })) : availableCommands;
  const menuItems = searchChoices(menuOptions, query);

  function selectMenu() {
    const item = searchChoices(menuOptions, search.current)[selectedIndex.current];
    if (!item || item.disabled) return;
    if (menu === "palette") { void action(item.value); return; }
    closeMenu();
    if (menu === "themes" && isTheme(item.value)) {
      setTheme(item.value);
      void options.saveTheme(item.value).catch(() => append({ kind: "error", text: "Could not save the theme preference." }));
    } else if (menu === "models") {
      options.selectModel(item.value || undefined);
      setPinnedModel(item.value);
      setModel("");
      append({ kind: "meta", text: item.value ? `Model selected · ${item.value}` : "Automatic routing selected" });
    } else if (menu === "permissions") {
      const mode = item.value as PermissionMode;
      options.setPermissions(mode);
      setPermissions(mode);
    } else if (menu === "access") {
      const enabled = item.value === "computer";
      options.setUnrestricted(enabled);
      setUnrestricted(enabled);
      append({ kind: "meta", text: enabled ? "Computer access enabled for file tools and commands" : "Workspace sandbox enabled" });
    } else if (menu === "subagents") {
      openWorker(item.value);
    } else if (menu === "sessions") {
      const snapshot = saved.find((candidate) => candidate.id === item.value);
      if (!snapshot) return;
      try {
        const resumed = options.resume(snapshot);
        setEntries(resumed.entries);
        updateQueue([]);
        setOffset(0);
        setModel("");
        setWorkers(resumed.workers);
        setStats("");
      } catch (error) {
        append({ kind: "error", text: error instanceof Error ? error.message : "Could not continue the session." });
      }
    }
  }

  usePaste((text) => {
    if (waitingApproval.current || menu === "themes") return;
    if (menu) changeQuery(search.current + draftText(text));
    else if (!viewedWorker && !workerFocusRef.current) insert(text);
  });
  useInput((input, key) => {
    if (key.ctrl && (input === "y" || (key.shift && input.toLowerCase() === "c")) && selectionRange && !waitingApproval.current) {
      void copySelection(selectedText(lines, selectionRange)).then(
        () => { if (selectionRef.current === selectionRange) clearSelection(); },
        () => append({ kind: "error", text: "Could not copy the selection." }),
      );
      return;
    }
    if (key.ctrl && input === "c") {
      if (active.current) active.current.abort(new Error("Cancelled."));
      else exit();
      return;
    }
    if (waitingApproval.current) {
      if (key.pageUp) scroll(Math.max(1, rows - 10));
      else if (key.pageDown) scroll(-Math.max(1, rows - 10));
      else if (input.toLowerCase() === "y" && approvalVisible && stdout.columns === columns && stdout.rows === rows
        && waitingApproval.current === displayedApproval.current) waitingApproval.current.finish(true);
      else if (key.escape || ((input.toLowerCase() === "n" || key.return)
        && waitingApproval.current === displayedApproval.current)) waitingApproval.current.finish(false);
      return;
    }
    if (key.ctrl && input === "d" && !draft.current.text && !active.current) { exit(); return; }
    if (key.ctrl && input === "g") {
      if (menu === "subagents" || workerFocusRef.current) {
        if (menu) closeMenu();
        focusWorkerLink();
      } else {
        const preferred = workerLinks.find((link) => link.id === workerView) ?? workerLinks.find((link) => link.worker);
        if (!menu && preferred) focusWorkerLink(preferred.id);
        else openMenu("subagents");
      }
      return;
    }
    if (key.ctrl && input === "p") {
      const target = viewedWorker ? "subagents" : "palette";
      if (menu === target) closeMenu();
      else { closeMenu(); openMenu(target); }
      return;
    }
    if (key.ctrl && input === "o" && !menu) { setExpanded((value) => !value); return; }
    if (key.escape) {
      if (menu) closeMenu();
      else if (selectionRange) clearSelection();
      else if (viewedWorker) closeWorker();
      else if (workerFocusRef.current) focusWorkerLink();
      else if (slashItems.length) setDismissedSlash(draft.current.text);
      else if (active.current) active.current.abort(new Error("Cancelled."));
      else setOffset(0);
      return;
    }
    if (menu) {
      const count = searchChoices(menuOptions, search.current).length;
      if (key.upArrow) choose(Math.max(0, selectedIndex.current - 1));
      else if (key.downArrow) choose(Math.min(Math.max(0, count - 1), selectedIndex.current + 1));
      else if (key.return) selectMenu();
      else if (menu === "themes") return;
      else if (key.backspace || key.delete) changeQuery(search.current.slice(0, prevIndex(search.current, search.current.length)));
      else if (key.ctrl && input === "u") changeQuery("");
      else if (input && !key.ctrl && !key.meta && !key.tab) changeQuery(search.current + draftText(input));
      return;
    }
    if (key.pageUp) { scroll(Math.max(1, rows - 10)); return; }
    if (key.pageDown) { scroll(-Math.max(1, rows - 10)); return; }
    if (workerFocusRef.current) {
      const index = Math.max(0, workerLinks.findIndex((link) => link.id === workerFocusRef.current));
      if (key.upArrow) focusWorkerLink(workerLinks[Math.max(0, index - 1)]?.id);
      else if (key.downArrow) focusWorkerLink(workerLinks[Math.min(workerLinks.length - 1, index + 1)]?.id);
      else if (key.return && workerLinks[index]) activateWorkerLink(workerLinks[index]!.id);
      return;
    }
    if (viewedWorker) return;
    if ((key.ctrl && input === "j") || (key.return && (key.meta || key.shift))) { insert("\n"); return; }
    const { text, cursor } = draft.current;
    const completions = text !== dismissedSlash ? slashMatches(text) : [];
    const completion = completions[selectedIndex.current];
    if (key.return) {
      const prompt = text.trim();
      if (!prompt) { runNext(); return; }
      if (completion) {
        if (active.current && !commandsDuringTurn.has(completion.value)) return;
        updateDraft("");
        void action(completion.value);
        return;
      }
      if (prompt === "/") { openMenu("palette"); return; }
      const isCommand = /^\/[a-z][a-z-]*(?:\s|$)/i.test(prompt);
      if (active.current && isCommand && !commandsDuringTurn.has(prompt)) return;
      if ((active.current || queue.current.length) && !isCommand && queue.current.length >= MAX_QUEUE) {
        append({ kind: "local", text: "The queue is full. Press Up on an empty draft to edit the latest queued message." });
        return;
      }
      history.current = [prompt, ...history.current.filter((item) => item !== prompt)].slice(0, 80);
      updateDraft("");
      setHistoryIndex(-1);
      if (isCommand) void action(prompt);
      else if (active.current || queue.current.length) {
        updateQueue([...queue.current, prompt]);
        runNext();
      }
      else void run(prompt);
      return;
    }
    if (key.tab) {
      if (completion) {
        updateDraft(completion.value);
        setDismissedSlash(completion.value);
      } else if (active.current && text.trim() && !text.startsWith("/") && queue.current.length < MAX_QUEUE) {
        updateQueue([...queue.current, text.trim()]);
        updateDraft("");
      } else if (!text) openMenu("palette");
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (completions.length) {
        choose((selectedIndex.current + (key.downArrow ? 1 : completions.length - 1)) % completions.length);
        return;
      }
      if (key.upArrow && !text && queue.current.length) {
        const last = queue.current.at(-1)!;
        updateQueue(queue.current.slice(0, -1));
        updateDraft(last);
        return;
      }
      const next = key.upArrow ? Math.min(history.current.length - 1, historyIndex + 1) : Math.max(-1, historyIndex - 1);
      setHistoryIndex(next);
      updateDraft(history.current[next] ?? "");
      return;
    }
    if (key.leftArrow || key.rightArrow || key.home || key.end || (key.ctrl && (input === "a" || input === "e"))) {
      updateDraft(text, key.home || input === "a" ? 0 : key.end || input === "e" ? text.length
        : key.leftArrow ? prevIndex(text, cursor) : nextIndex(text, cursor));
      return;
    }
    if (key.backspace || key.delete) {
      const from = key.delete ? cursor : prevIndex(text, cursor);
      const to = key.delete ? nextIndex(text, cursor) : cursor;
      updateDraft(text.slice(0, from) + text.slice(to), from);
      return;
    }
    if (key.ctrl && input === "u") { updateDraft(""); return; }
    if (input && !key.ctrl && !key.meta) insert(input);
  });

  const full = Math.max(1, columns);
  const height = Math.max(1, rows);
  const padding = full > 52 ? 2 : 1;
  const width = Math.max(1, full - padding * 2);
  const showSidebar = width >= 100 && height >= 19 && !menu && entries.length > 0;
  const rail = showSidebar ? 28 : 0;
  const bodyWidth = Math.max(1, width - (rail ? rail + 3 : 0));
  const composerRows = viewedWorker ? Number(!showSidebar) : height < 10 ? 1 : Math.min(4, Math.max(1,
    wrapAnsi(editing.text || " ", Math.max(1, width - 4), { hard: true }).split("\n").length));
  const footer = height >= 10 ? 2 : 1;
  const available = Math.max(0, height - 2 - (menu ? 0 : composerRows) - footer);
  const reviewWidth = Math.min(width, 92);
  const reviewLines = useMemo(() => approval
    ? wrapAnsi(approval.detail, Math.max(1, reviewWidth - 4), { hard: true, trim: false }).split("\n")
    : [], [approval, reviewWidth]);
  const approvalRows = approval && available >= 6
    ? Math.min(reviewLines.length + 3, 12, Math.max(4, Math.floor(available * 0.42))) : 0;
  const slashRows = Math.min(slashItems.length, Math.max(0, available - 4));
  const queueRows = !approval && !menu && !viewedWorker && queued.length && available - slashRows > 5 ? 1 : 0;
  const phase = activity && !approval && !menu && !viewedWorker && available > 1 ? activity : "";
  const phaseGap = !!phase && available - approvalRows - slashRows - queueRows >= 5;
  const phaseRows = Number(!!phase) + Number(phaseGap);
  const bodyAvailable = available - approvalRows - slashRows - queueRows - phaseRows;
  const sidebarWorkerStart = 2 + sidebarContextRows + 2;
  const workerRoom = menu || approval ? 0 : showSidebar
    ? Math.max(0, bodyAvailable + phaseRows - sidebarContextRows - 2)
    : viewedWorker ? 0 : Math.max(0, bodyAvailable - 5);
  const mainLink = !!viewedWorker && showSidebar && workerRoom > 0;
  const visibleCount = Math.min(3, workerRoom - Number(mainLink));
  const visibleWorkers = visibleCount ? workers.slice(-visibleCount) : [];
  const remainingWorkers = workers.length - visibleWorkers.length;
  const moreWorkers = remainingWorkers > 0 && workerRoom > visibleWorkers.length + Number(mainLink);
  const workerLinks: SubagentLink[] = [
    ...(mainLink ? [{ id: "main", label: "Main chat" }] : []),
    ...visibleWorkers.map((worker) => ({ id: worker.id, label: worker.name, worker })),
    ...(moreWorkers ? [{ id: "/subagents", label: `${remainingWorkers} more · /subagents` }] : []),
  ];
  const workerRows = showSidebar ? 0 : workerLinks.length;
  const bodyHeight = Math.max(0, bodyAvailable - workerRows);
  const threadEntries = viewedWorker?.entries ?? entries;
  const lines = useMemo(() => transcriptLines(threadEntries, bodyWidth, expanded), [threadEntries, bodyWidth, expanded]);
  const scrollMax = Math.max(0, lines.length - bodyHeight);
  const reviewBody = Math.max(0, approvalRows - 3);
  const reviewMax = Math.max(0, reviewLines.length - reviewBody);
  const reviewStart = Math.min(approvalOffset, reviewMax);
  const approvalVisible = approvalRows > 0 && width >= 18;
  useEffect(() => {
    displayedApproval.current = approvalVisible ? approval : undefined;
    return () => { displayedApproval.current = undefined; };
  }, [approvalVisible, approval]);
  function transcriptPoint({ x, y }: PointerEvent, fromEnd: number): Position {
    const first = Math.max(0, scrollMax - fromEnd);
    const last = Math.min(lines.length - 1, first + bodyHeight - 1);
    return {
      line: Math.max(first, Math.min(last, first + y - 2)),
      column: Math.max(0, Math.min(bodyWidth, x - padding)),
    };
  }
  function extendSelection(fromEnd: number) {
    const current = drag.current;
    if (!current) return;
    const { anchor, pointer } = current;
    const focus = transcriptPoint(pointer, fromEnd);
    setSelectionRange(anchor.line === focus.line && anchor.column === focus.column ? undefined : { anchor, focus });
  }
  function scroll(up: number) {
    if (approval) setApprovalOffset((value) => Math.max(0, Math.min(reviewMax, value - up)));
    else if (menu) {
      if (menuItems.length) choose(Math.max(0, Math.min(menuItems.length - 1, selectedIndex.current - up)));
    } else {
      const next = Math.max(0, Math.min(scrollMax, offsetRef.current + up));
      if (next === offsetRef.current) return;
      setOffset(next);
      extendSelection(next);
    }
  }
  const previousBounds = useRef({ scrollMax, approval, workerView });
  useEffect(() => {
    const previous = previousBounds.current;
    previousBounds.current = { scrollMax, approval, workerView };
    const value = offsetRef.current;
    const anchored = value > 0 && !approval && !previous.approval && workerView === previous.workerView
      ? value + scrollMax - previous.scrollMax : value;
    setOffset(Math.max(0, Math.min(anchored, scrollMax)));
  }, [approval, scrollMax, workerView]);
  useEffect(() => {
    options.wheel((delta) => scroll(delta * 3));
    return () => options.wheel(undefined);
  }, [scrollMax, reviewMax, menu, menuItems.length, approval, options.wheel, bodyHeight, bodyWidth, padding, lines.length]);
  useEffect(() => {
    clearSelection();
  }, [bodyWidth, rows, menu, approval, expanded, workerView]);
  const workerStart = 2 + bodyHeight + phaseRows;
  const workerLinksKey = workerLinks.map((link) => link.id).join(",");
  useEffect(() => {
    if (workerFocusRef.current && !workerLinks.some((link) => link.id === workerFocusRef.current)) focusWorkerLink();
  }, [workerLinksKey]);
  useEffect(() => {
    if (menu || approval) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    function stopEdgeScroll() {
      clearInterval(timer);
      timer = undefined;
    }
    function edgeDirection(y: number) {
      if (bodyHeight < 2) return 0;
      return y <= 2 ? 1 : y >= bodyHeight + 1 ? -1 : 0;
    }
    function keepEdgeScroll() {
      const current = drag.current;
      if (!current || current.pointer.kind !== "drag" || !edgeDirection(current.pointer.y)) {
        stopEdgeScroll();
      } else if (!timer) {
        timer = setInterval(() => {
          const pointer = drag.current?.pointer;
          if (pointer) scroll(edgeDirection(pointer.y));
          else stopEdgeScroll();
        }, 65);
      }
    }
    options.pointer((event) => {
      const { kind, x, y } = event;
      let link: string | undefined;
      if (x >= padding && x < padding + width) {
        if (!showSidebar) link = workerLinks[y - workerStart]?.id ?? (viewedWorker && y === workerStart ? "main" : undefined);
        else if (x >= padding + bodyWidth) link = workerLinks[y - sidebarWorkerStart]?.id;
      }
      if (kind === "press" && link) {
        clearSelection();
        stopEdgeScroll();
        pressedWorker.current = link;
        return;
      }
      const pressed = pressedWorker.current;
      pressedWorker.current = undefined;
      if (kind === "release" && pressed && pressed === link) {
        activateWorkerLink(link);
        return;
      }
      if (!bodyHeight || !lines.length) return;
      if (kind === "press" && (x < padding || x >= padding + bodyWidth || y < 2 || y >= 2 + bodyHeight)) {
        clearSelection();
        stopEdgeScroll();
        return;
      }
      if (kind === "press") {
        const anchor = (event.extend ? selectionRef.current?.anchor : undefined) ?? transcriptPoint(event, offsetRef.current);
        drag.current = { anchor, pointer: event };
      } else {
        if (!drag.current) return;
        drag.current.pointer = event;
      }
      extendSelection(offsetRef.current);
      if (kind === "release") drag.current = undefined;
      keepEdgeScroll();
    });
    keepEdgeScroll();
    return () => { stopEdgeScroll(); options.pointer(undefined); };
  }, [approval, bodyHeight, bodyWidth, lines.length, menu, options.pointer, padding, scrollMax, width, workerView, workerLinksKey, workerStart, showSidebar]);
  const workspace = basename(options.root) || options.root;
  const directory = options.root.startsWith(homedir() + "/") || options.root === homedir()
    ? "~" + options.root.slice(homedir().length) : options.root;
  const menuTitle = menu === "themes" ? "Choose a theme" : menu === "models" ? "Model" : menu === "permissions" ? "Permissions" : menu === "access" ? "Execution scope"
    : menu === "sessions" ? "Recent sessions" : menu === "subagents" ? "Subagents" : "Command palette";
  const menuPlaceholder = menu === "models" ? "Search models" : menu === "permissions" ? "Search permission modes" : menu === "access" ? "Search access modes"
    : menu === "sessions" ? "Search sessions" : menu === "subagents" ? "Search subagents" : "Search commands";
  const permissionLabel = options.permissionChoices.find((item) => item.value === permissions)?.label ?? "Read only";
  const accessLabel = options.readOnly ? "Read only" : unrestricted ? "Computer access" : "Workspace sandbox";
  const status = viewedWorker ? [subagentStatus(viewedWorker.state), viewedWorker.model].filter(Boolean).join(" · ")
    : unrestricted ? `${accessLabel} · ${permissionLabel}` : permissionLabel;
  const headerStatus = width >= 44 ? crop(status, Math.floor(width / 2)) : "";
  const pathWidth = width - 10 - (headerStatus ? Math.floor(width / 2) : 0);
  if (width < 18 || height < 6) return <Box height={height} overflow="hidden">
    <Text color={palette.accent}>{crop("Resize terminal", width)}</Text>
  </Box>;

  return <Box width={full} height={height} paddingX={padding} flexDirection="column" backgroundColor={palette.bg} overflow="hidden">
    <Box width={width} justifyContent="space-between">
      <Text bold color={palette.ink}><Text color={viewedWorker ? palette.tool : palette.accent}>{viewedWorker ? "Subagent" : "WEAVE"}</Text>
        {width >= 29 ? `  /  ${crop(viewedWorker?.name ?? workspace, pathWidth - (viewedWorker ? 3 : 0))}` : ""}</Text>
      {headerStatus && <Text color={palette.muted}>{headerStatus}</Text>}
    </Box>
    <Rule width={width} color={palette.line} />
    <Box flexDirection="row" height={bodyHeight + phaseRows} overflow="hidden">
      <Box width={bodyWidth} flexDirection="column" overflow="hidden">
        {menu === "themes" ? <Box alignItems="center" justifyContent="center" height={bodyHeight} flexDirection="column" overflow="hidden">
          {!options.theme && !entries.length && <Wordmark width={bodyWidth} height={bodyHeight - 6} palette={palette} monochrome={noColor} />}
          <Text bold color={palette.ink}>{menuTitle}</Text>
          <Box marginTop={bodyHeight >= 4 ? 1 : 0}>
            <ChoiceList items={menuItems} selected={selection} width={Math.min(46, width)} limit={2} palette={palette} />
          </Box>
        </Box> : menu ? <Box alignItems="center" paddingTop={Math.max(0, Math.floor((bodyHeight - 12) / 3))}
          height={bodyHeight} flexDirection="column" overflow="hidden">
          <Box width={Math.min(86, width)} flexDirection="column" overflow="hidden">
            <Text bold color={palette.accent}>{menuTitle}</Text>
            <Composer text={query} cursor={query.length} width={Math.min(86, width)} rows={1} palette={palette} placeholder={menuPlaceholder} />
            <ChoiceList items={menuItems} selected={selection} width={Math.min(86, width)} limit={Math.min(9, Math.max(0, bodyHeight - 3))} palette={palette} />
            <Text color={palette.muted}>{crop(menu === "models" && catalogStatus ? catalogStatus
              : menuItems.length ? `${menuItems.length} ${menuItems.length === 1 ? "result" : "results"}`
                : menu === "subagents" && !workers.length ? "No subagents in this session" : "No matches", width)}</Text>
          </Box>
        </Box> : viewedWorker || entries.length
          ? <Transcript lines={lines} width={bodyWidth} height={bodyHeight} offset={offset} palette={palette} selection={selectionRange} />
          : <Welcome width={bodyWidth} height={bodyHeight} palette={palette} monochrome={noColor} />}
        {phase && <Activity key={phase} phase={phase} width={bodyWidth} color={palette.accent} />}
        {phaseGap && <Box height={1} flexShrink={0} />}
      </Box>
      {showSidebar && <Box width={rail + 3} paddingLeft={2} flexDirection="column" backgroundColor={palette.surface} overflow="hidden">
        <Box height={sidebarContextRows} flexShrink={0} flexDirection="column" overflow="hidden">
          <Text bold color={palette.ink}>Workspace</Text>
          <Text color={palette.muted}>{crop(directory, rail - 1)}</Text>
          <Text color={palette.muted}>{crop(accessLabel, rail - 1)}</Text>
          <Text> </Text>
          <Text bold color={palette.ink}>Routing</Text>
          <Text color={palette.accent}>{crop(viewedWorker ? viewedWorker.model ?? "Automatic" : model || pinnedModel || "Automatic", rail - 1)}</Text>
          <Text color={palette.muted}>{crop(options.endpoint, rail - 1)}</Text>
        </Box>
        {workerLinks.length > 0 && <>
          <Text> </Text>
          <Text bold color={palette.ink}>Subagents <Text color={palette.muted}>Ctrl+G</Text></Text>
          <SubagentLinks items={workerLinks} focus={workerFocus} active={workerView} palette={palette} width={rail - 1} />
        </>}
      </Box>}
    </Box>
    {!showSidebar && <SubagentLinks items={workerLinks} focus={workerFocus} active={workerView} palette={palette} width={width} />}
    {approval && approvalVisible && <Box width={reviewWidth} height={approvalRows} paddingX={2} flexDirection="column"
      backgroundColor={palette.light ? "#f2e7d9" : "#29211e"} overflow="hidden">
      <Rule width={reviewWidth - 4} color={palette.accent} />
      <Text bold color={palette.accent}>{crop(
        unrestricted && approval.title.startsWith("Approve command") ? `${approval.title} · Computer access` : approval.title, reviewWidth - 4,
      )}</Text>
      <Box height={reviewBody} flexDirection="column" overflow="hidden">
        {reviewLines.slice(reviewStart, reviewStart + reviewBody).map((line, index) =>
          <Text color={palette.ink} key={reviewStart + index}>{line || " "}</Text>)}
      </Box>
      <Text color={palette.muted}>{crop(
        `Y approve · N decline${reviewMax ? `    ${reviewStart + 1}–${Math.min(reviewLines.length, reviewStart + reviewBody)} of ${reviewLines.length} · scroll` : ""}`, reviewWidth - 4,
      )}</Text>
    </Box>}
    {slashRows > 0 && <ChoiceList items={slashItems} selected={selection} width={Math.min(width, 86)} limit={slashRows} palette={palette} slash />}
    {queueRows > 0 && <Text color={palette.muted}>{crop(`${running ? "Queued" : "Queue paused"} ${queued.length} · ↑ edit latest · ${queued[0]}`, width)}</Text>}
    {!menu && (viewedWorker
      ? !showSidebar && <Text color={palette.tool}>{crop("‹ Main chat", width)}</Text>
      : <Composer text={editing.text} cursor={editing.cursor} width={width} rows={composerRows} palette={palette}
        placeholder={approval ? "Waiting for approval" : "Describe a task"} locked={!!approval || !!workerFocus} />)}
    {footer === 2 && <Rule width={width} color={palette.line} />}
    <Box justifyContent="space-between">
      <Text color={palette.muted}>{crop(approval ? approvalRows ? "Scroll to review · Esc decline" : "Resize to review · Esc decline"
        : selectionRange ? "Ctrl+Y copy · Esc clear selection"
        : menu ? "↑↓ select · Enter choose · Esc close" : workerFocus ? "↑↓ subagents · Enter open · Esc back"
        : viewedWorker ? "Esc back · Ctrl+G subagents · Ctrl+O details"
        : slashRows ? "↑↓ select · Tab complete · Enter open" : running ? "Enter queue · Ctrl+O output · Esc cancel"
        : width < 56 ? "Enter send · Ctrl+P commands" : `Enter send · Ctrl+P commands · Ctrl+O ${expanded ? "hide details" : "trace details"}`, width >= 83 ? width - 37 : width)}</Text>
      {width >= 83 && <Text color={palette.muted}>{crop(offset > 0 ? "PgDn · Jump toward latest"
        : menu && running ? activity || "Turn in progress" : stats || `v${options.version} · PgUp/PgDn scroll`, 35)}</Text>}
    </Box>
  </Box>;
}

export async function openTerminal(options: TerminalOptions): Promise<void> {
  let onWheel: ((delta: number) => void) | undefined;
  let onPointer: ((event: PointerEvent) => void) | undefined;
  let originalBackground: string | undefined;
  let currentBackground: string | undefined;
  let profileBackgroundSupported = false;
  let backgroundTimer: NodeJS.Timeout | undefined;
  let tinted = false;
  function setBackground(color: string) {
    currentBackground = color;
    if (!originalBackground && !profileBackgroundSupported) return;
    stdout.write(`\x1b]11;${color}\x07`);
    tinted = true;
  }
  const { input, close } = terminalInput(stdin, (delta) => onWheel?.(delta), (event) => onPointer?.(event), (color) => {
    if (originalBackground) return;
    originalBackground = color;
    if (currentBackground) setBackground(currentBackground);
  });
  let instance: ReturnType<typeof render> | undefined;
  function restoreTerminal() {
    clearTimeout(backgroundTimer);
    if (tinted) stdout.write(originalBackground ? `\x1b]11;${originalBackground}\x07` : "\x1b]111\x07");
    stdout.write(mouseOff);
  }
  try {
    instance = render(<Terminal {...options} wheel={(handle) => { onWheel = handle; }}
      pointer={(handle) => { onPointer = handle; }} background={setBackground} />, {
      stdin: input, alternateScreen: true, exitOnCtrlC: false, interactive: true, patchConsole: false, incrementalRendering: true, maxFps: 24,
    });
    stdout.write(mouseOn);
    if (!Object.hasOwn(process.env, "NO_COLOR") && process.env.TERM !== "dumb") {
      stdout.write("\x1b]11;?\x07");
      // Recent Terminal.app versions can set the window background. Some
      // versions apply the setting but leave the query unanswered.
      if (process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal" &&
          Number(release().split(".")[0]) >= 25) {
        backgroundTimer = setTimeout(() => {
          profileBackgroundSupported = true;
          if (!originalBackground && currentBackground) setBackground(currentBackground);
        }, 180);
      }
    }
    process.once("exit", restoreTerminal);
    await instance.waitUntilExit();
  } finally {
    process.off("exit", restoreTerminal);
    if (instance) restoreTerminal();
    instance?.unmount();
    close();
  }
}
