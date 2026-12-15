import path from "node:path";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  Key,
  Markdown,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  SelectList,
  truncateToWidth,
  TuiAltScreen,
  VStack,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type MarkdownTheme,
  type OverlayHandle,
  type SelectItem,
  type SelectListTheme
} from "@earendil-works/pi-tui";
import type { AgentNode, OutboxMessage } from "../core/model.js";
import type { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { formatFooterSpend } from "../billing/billing.js";
import type { AgentToolActivityEvent, AgentTraceEvent } from "../runtime/session-adapter.js";
import { SuperAgentAutocompleteProvider } from "./autocomplete.js";
import { executeSlashCommand, type CommandContext } from "./commands.js";
import {
  buildReloadSnapshot,
  deserializeTranscriptEntry,
  restoreSessionSnapshot,
  type ToolTranscriptEntry,
  type TranscriptEntry,
  type TuiReloadSnapshot
} from "./reload-state.js";
import {
  formatStatusBadge,
  formatTabStatusDot,
  formatTaskPanelHeader,
  pruneWindowState,
  selectTabAgents,
  sortAgentsByPriority
} from "./window-state.js";
import type { ModelService } from "./model-service.js";

export type { ToolTranscriptEntry, TranscriptEntry };

// ANSI styling helpers matching Pi's clean dark terminal aesthetic
const ansi = {
  reset: "\x1b[0m",
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  italic: (s: string) => `\x1b[3m${s}\x1b[0m`,
  underline: (s: string) => `\x1b[4m${s}\x1b[0m`,
  strikethrough: (s: string) => `\x1b[9m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
  blue: (s: string) => `\x1b[34m${s}\x1b[0m`,
  bgAccent: (s: string) => `\x1b[46m\x1b[30m\x1b[1m${s}\x1b[0m`,
  bgSubtle: (s: string) => `\x1b[48;5;236m\x1b[37m${s}\x1b[0m`
};

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const SELECT_THEME: SelectListTheme = {
  selectedPrefix: (t) => ansi.cyan(ansi.bold(t)),
  selectedText: (t) => ansi.cyan(ansi.bold(t)),
  description: (t) => ansi.dim(t),
  scrollInfo: (t) => ansi.dim(t),
  noMatch: (t) => ansi.dim(t)
};

const EDITOR_THEME: EditorTheme = {
  borderColor: (s) => ansi.dim(s),
  selectList: SELECT_THEME
};

const FALLBACK_MARKDOWN_THEME: MarkdownTheme = {
  heading: (t) => ansi.bold(ansi.cyan(t)),
  link: (t) => ansi.underline(ansi.blue(t)),
  linkUrl: (t) => ansi.dim(t),
  code: (t) => ansi.yellow(t),
  codeBlock: (t) => ansi.green(t),
  codeBlockBorder: (t) => ansi.dim(t),
  quote: (t) => ansi.italic(ansi.dim(t)),
  quoteBorder: (t) => ansi.dim(t),
  hr: (t) => ansi.dim(t),
  listBullet: (t) => ansi.cyan(t),
  bold: (t) => ansi.bold(t),
  italic: (t) => ansi.italic(t),
  strikethrough: (t) => ansi.strikethrough(t),
  underline: (t) => ansi.underline(t)
};

function resolveMarkdownTheme(): MarkdownTheme {
  try {
    initTheme(undefined, false);
    return getMarkdownTheme();
  } catch {
    return FALLBACK_MARKDOWN_THEME;
  }
}

interface ActiveToolCall {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  startedAt: number;
}

export function formatDurationCompact(durationMs?: number): string {
  if (durationMs === undefined || Number.isNaN(durationMs)) return "";
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function pushBorderedLines(
  out: string[],
  rawLines: string[],
  width: number,
  border: string,
  styleFn: (s: string) => string
): void {
  const safeWidth = Math.max(16, width - 6);
  for (const rawLine of rawLines) {
    const clean = rawLine.replace(/\t/g, "  ");
    if (!clean) {
      out.push(truncateToWidth(`    ${border}`, width));
      continue;
    }
    for (const wrapped of wrapTextWithAnsi(clean, safeWidth)) {
      out.push(truncateToWidth(`    ${border} ${styleFn(wrapped)}`, width));
    }
  }
}

function pushTruncatedOutputBlock(
  out: string[],
  text: string,
  width: number,
  border: string,
  styleFn: (s: string) => string,
  options: { maxLines: number; expanded: boolean; keep?: "head" | "tail" }
): void {
  const normalized = text.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) return;
  const allLines = normalized.split("\n");
  if (options.expanded || allLines.length <= options.maxLines) {
    pushBorderedLines(out, allLines, width, border, styleFn);
    return;
  }
  const hidden = allLines.length - options.maxLines;
  if (options.keep === "tail") {
    out.push(
      truncateToWidth(
        `    ${border} ${ansi.dim(`… (${hidden} earlier line${hidden === 1 ? "" : "s"}, Ctrl+O to expand)`)}`,
        width
      )
    );
    pushBorderedLines(out, allLines.slice(-options.maxLines), width, border, styleFn);
  } else {
    pushBorderedLines(out, allLines.slice(0, options.maxLines), width, border, styleFn);
    out.push(
      truncateToWidth(
        `    ${border} ${ansi.dim(`… (+${hidden} more line${hidden === 1 ? "" : "s"}, Ctrl+O to expand)`)}`,
        width
      )
    );
  }
}

function renderEditDiffLines(
  argsObj: Record<string, unknown> | undefined,
  detailsObj: Record<string, unknown> | undefined
): string[] {
  // 1. Prefer Pi's actual diff string from tool result details when available
  if (typeof detailsObj?.diff === "string" && detailsObj.diff.trim().length > 0) {
    const out: string[] = [];
    for (const line of detailsObj.diff.replace(/\r\n/g, "\n").split("\n")) {
      if (line.startsWith("-")) {
        out.push(ansi.red(line));
      } else if (line.startsWith("+")) {
        out.push(ansi.green(line));
      } else {
        out.push(ansi.dim(line));
      }
    }
    return out;
  }

  // 2. Otherwise build colored diff hunks directly from args.edits or args.oldText/newText
  const hunks: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(argsObj?.edits)) {
    for (const item of argsObj.edits) {
      const e = asObj(item);
      if (e && typeof e.oldText === "string" && typeof e.newText === "string") {
        hunks.push({ oldText: e.oldText, newText: e.newText });
      }
    }
  } else if (typeof argsObj?.oldText === "string" && typeof argsObj?.newText === "string") {
    hunks.push({ oldText: argsObj.oldText, newText: argsObj.newText });
  }

  if (hunks.length === 0) return [];

  const out: string[] = [];
  hunks.forEach((hunk, idx) => {
    if (idx > 0) {
      out.push(ansi.dim("···"));
    }
    for (const oldLine of hunk.oldText.replace(/\r\n/g, "\n").split("\n")) {
      out.push(ansi.red(`- ${oldLine}`));
    }
    for (const newLine of hunk.newText.replace(/\r\n/g, "\n").split("\n")) {
      out.push(ansi.green(`+ ${newLine}`));
    }
  });
  return out;
}

/**
 * Renders a thinking/reasoning block in muted italic style (compact preview or full when expanded).
 */
export function formatThinkingLines(
  text: string,
  width: number,
  options?: { expanded?: boolean; streaming?: boolean }
): string[] {
  const trimmed = text.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];
  const allLines = trimmed.split("\n");
  const expanded = Boolean(options?.expanded);
  const label = options?.streaming
    ? ansi.dim(ansi.italic(`  💭 thinking… (${allLines.length} line${allLines.length === 1 ? "" : "s"})`))
    : expanded
      ? ansi.dim(ansi.italic(`  💭 thinking (${allLines.length} line${allLines.length === 1 ? "" : "s"})`))
      : ansi.dim(ansi.italic(`  💭 thinking (${allLines.length} line${allLines.length === 1 ? "" : "s"} · Ctrl+O to expand)`));
  const out: string[] = [truncateToWidth(label, width)];
  const maxLines = expanded ? allLines.length : 2;
  const visible = options?.streaming && !expanded ? allLines.slice(-maxLines) : allLines.slice(0, maxLines);
  pushBorderedLines(out, visible, width, ansi.dim("│"), (s) => ansi.dim(ansi.italic(s)));
  if (!expanded && allLines.length > maxLines) {
    out.push(
      truncateToWidth(
        `    ${ansi.dim("│")} ${ansi.dim(ansi.italic(`… (+${allLines.length - maxLines} more lines)`))}`,
        width
      )
    );
  }
  return out;
}

/**
 * Renders an assistant/turn error clearly in red.
 */
export function formatErrorLines(message: string, width: number): string[] {
  const trimmed = message.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return [];
  const allLines = trimmed.split("\n");
  const out: string[] = [truncateToWidth(`  ${ansi.red("✗")} ${ansi.bold(ansi.red("Error"))}`, width)];
  pushBorderedLines(out, allLines, width, ansi.red("│"), ansi.red);
  return out;
}

/**
 * Renders a Pi CLI-style tool execution block (bash commands & stdout/stderr, colored edit diffs,
 * write/read/grep/find/ls details, codemode/sa_* parameters & outputs, compact vs Ctrl+O expanded).
 */
export function formatToolEntryLines(
  entry: ToolTranscriptEntry,
  width: number,
  options?: { showAgentPrefix?: boolean; expanded?: boolean }
): string[] {
  const expanded = Boolean(options?.expanded);
  const safeWidth = Math.max(16, width - 6);
  const agentPrefix = options?.showAgentPrefix ? `${ansi.dim(`[${entry.agentId}]`)} ` : "";
  const dur = formatDurationCompact(entry.durationMs);
  const durPart = dur ? ` ${ansi.dim(`(${dur})`)}` : "";
  const runningPart = entry.status === "running" ? ` ${ansi.dim("(running)")}` : "";

  const icon =
    entry.status === "running"
      ? ansi.cyan("▶")
      : entry.status === "error"
        ? ansi.red("✗")
        : ansi.green("✓");
  const nameStyled =
    entry.status === "running"
      ? ansi.bold(ansi.cyan(entry.toolName))
      : entry.status === "error"
        ? ansi.bold(ansi.red(entry.toolName))
        : ansi.bold(entry.toolName);
  const border =
    entry.status === "error"
      ? ansi.red("│")
      : entry.status === "running"
        ? ansi.cyan("│")
        : ansi.dim("│");
  const outputStyle = entry.status === "error" ? ansi.red : (s: string) => s;

  const argsObj = asObj(entry.args);
  const detailsObj = asObj(entry.details);
  const outputText = entry.status === "running" ? entry.partialOutput : entry.outputPreview;
  const lines: string[] = [];

  // ---- 1. BASH ----
  if (entry.toolName === "bash") {
    const cmd = typeof argsObj?.command === "string" ? argsObj.command.replace(/\r\n/g, "\n").trimEnd() : "";
    const timeoutSuffix =
      typeof argsObj?.timeout === "number" ? ` ${ansi.dim(`(timeout ${argsObj.timeout}s)`)}` : "";

    if (cmd) {
      lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${durPart}${timeoutSuffix}${runningPart}`, width));
      const cmdLines = cmd.split("\n");
      const maxCmdLines = expanded ? cmdLines.length : 8;
      const shownCmd = cmdLines.slice(0, maxCmdLines);
      shownCmd.forEach((cl, idx) => {
        const clean = cl.replace(/\t/g, "  ");
        const wrapped = wrapTextWithAnsi(clean || " ", safeWidth);
        wrapped.forEach((w, wIdx) => {
          const prefix = idx === 0 && wIdx === 0 ? `    ${ansi.cyan("$")} ` : "      ";
          lines.push(truncateToWidth(`${prefix}${ansi.bold(w)}`, width));
        });
      });
      if (cmdLines.length > maxCmdLines) {
        const hidden = cmdLines.length - maxCmdLines;
        lines.push(
          truncateToWidth(
            `      ${ansi.dim(`… (+${hidden} more command line${hidden === 1 ? "" : "s"}, Ctrl+O to expand)`)}`,
            width
          )
        );
      }
    } else {
      const argsPart = entry.argsSummary ? `: ${entry.argsSummary}` : "";
      lines.push(
        truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${durPart}${argsPart}${runningPart}`, width)
      );
    }

    if (outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, border, outputStyle, {
        maxLines: 14,
        expanded,
        keep: "tail"
      });
    }
    if (typeof detailsObj?.fullOutputPath === "string") {
      lines.push(
        truncateToWidth(`    ${border} ${ansi.yellow(`[Full output: ${detailsObj.fullOutputPath}]`)}`, width)
      );
    }
    return lines;
  }

  // ---- 2. EDIT ----
  if (entry.toolName === "edit") {
    const filePath =
      typeof argsObj?.path === "string"
        ? argsObj.path
        : typeof argsObj?.file_path === "string"
          ? argsObj.file_path
          : "";
    const editCount = Array.isArray(argsObj?.edits)
      ? ` ${ansi.dim(`(${argsObj.edits.length} edit${argsObj.edits.length === 1 ? "" : "s"})`)}`
      : "";
    const targetPart = filePath ? ` ${ansi.cyan(filePath)}${editCount}` : entry.argsSummary ? `: ${entry.argsSummary}` : "";
    lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${targetPart}${durPart}${runningPart}`, width));

    const diffLines = renderEditDiffLines(argsObj, detailsObj);
    if (diffLines.length > 0) {
      const maxDiff = expanded ? diffLines.length : 20;
      const shownDiff = diffLines.slice(0, maxDiff);
      for (const dl of shownDiff) {
        for (const wrapped of wrapTextWithAnsi(dl, safeWidth)) {
          lines.push(truncateToWidth(`    ${border} ${wrapped}`, width));
        }
      }
      if (diffLines.length > maxDiff) {
        const hidden = diffLines.length - maxDiff;
        lines.push(
          truncateToWidth(
            `    ${border} ${ansi.dim(`… (+${hidden} more diff line${hidden === 1 ? "" : "s"}, Ctrl+O to expand)`)}`,
            width
          )
        );
      }
    }

    if (entry.status === "error" && outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, ansi.red("│"), ansi.red, {
        maxLines: 10,
        expanded,
        keep: "head"
      });
    } else if (diffLines.length === 0 && outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, border, ansi.dim, {
        maxLines: 8,
        expanded,
        keep: "head"
      });
    }
    return lines;
  }

  // ---- 3. WRITE ----
  if (entry.toolName === "write") {
    const filePath =
      typeof argsObj?.path === "string"
        ? argsObj.path
        : typeof argsObj?.file_path === "string"
          ? argsObj.file_path
          : "";
    const content = typeof argsObj?.content === "string" ? argsObj.content : undefined;
    const lineCount = content !== undefined ? content.replace(/\r\n/g, "\n").split("\n").length : undefined;
    const countPart = lineCount !== undefined ? ` ${ansi.dim(`(${lineCount} line${lineCount === 1 ? "" : "s"})`)}` : "";
    const targetPart = filePath ? ` ${ansi.cyan(filePath)}${countPart}` : entry.argsSummary ? `: ${entry.argsSummary}` : "";
    lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${targetPart}${durPart}${runningPart}`, width));

    if (content && content.trim()) {
      pushTruncatedOutputBlock(lines, content, width, border, ansi.dim, {
        maxLines: 10,
        expanded,
        keep: "head"
      });
    }
    if (entry.status === "error" && outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, ansi.red("│"), ansi.red, {
        maxLines: 10,
        expanded,
        keep: "head"
      });
    }
    return lines;
  }

  // ---- 4. READ ----
  if (entry.toolName === "read") {
    const filePath =
      typeof argsObj?.path === "string"
        ? argsObj.path
        : typeof argsObj?.file_path === "string"
          ? argsObj.file_path
          : "";
    const offset = typeof argsObj?.offset === "number" ? argsObj.offset : undefined;
    const limit = typeof argsObj?.limit === "number" ? argsObj.limit : undefined;
    const rangeStr =
      offset !== undefined && limit !== undefined
        ? `:${offset}-${offset + limit - 1}`
        : offset !== undefined
          ? `:${offset}+`
          : limit !== undefined
            ? `:1-${limit}`
            : "";
    const targetPart = filePath
      ? ` ${ansi.cyan(filePath)}${rangeStr ? ansi.yellow(rangeStr) : ""}`
      : entry.argsSummary
        ? `: ${entry.argsSummary}`
        : "";
    lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${targetPart}${durPart}${runningPart}`, width));

    if (entry.status === "error" && outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, ansi.red("│"), ansi.red, {
        maxLines: 10,
        expanded,
        keep: "head"
      });
    } else if (outputText && outputText.trim()) {
      if (expanded) {
        pushTruncatedOutputBlock(lines, outputText, width, border, ansi.dim, {
          maxLines: 60,
          expanded: true,
          keep: "head"
        });
      } else {
        const lineCount = outputText.replace(/\r\n/g, "\n").split("\n").length;
        lines.push(
          truncateToWidth(
            `    ${border} ${ansi.dim(`(${lineCount} line${lineCount === 1 ? "" : "s"} read · Ctrl+O to expand)`)}`,
            width
          )
        );
      }
    }
    return lines;
  }

  // ---- 5. GREP / FIND / LS ----
  if (entry.toolName === "grep" || entry.toolName === "find" || entry.toolName === "ls") {
    let targetPart = entry.argsSummary ? `: ${entry.argsSummary}` : "";
    if (argsObj) {
      if (entry.toolName === "grep") {
        const pat = typeof argsObj.pattern === "string" ? ansi.cyan(`/${argsObj.pattern}/`) : "";
        const p = typeof argsObj.path === "string" ? ` in ${argsObj.path}` : "";
        const g = typeof argsObj.glob === "string" ? ` ${ansi.dim(`(${argsObj.glob})`)}` : "";
        if (pat || p) targetPart = ` ${pat}${p}${g}`;
      } else if (entry.toolName === "find") {
        const pat = typeof argsObj.pattern === "string" ? ansi.cyan(argsObj.pattern) : "";
        const p = typeof argsObj.path === "string" ? ` in ${argsObj.path}` : "";
        if (pat || p) targetPart = ` ${pat}${p}`;
      } else {
        const p = typeof argsObj.path === "string" ? argsObj.path : ".";
        targetPart = ` ${ansi.cyan(p)}`;
      }
    }
    lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${targetPart}${durPart}${runningPart}`, width));

    if (outputText && outputText.trim()) {
      pushTruncatedOutputBlock(lines, outputText, width, border, entry.status === "error" ? ansi.red : ansi.dim, {
        maxLines: 12,
        expanded,
        keep: "head"
      });
    }
    return lines;
  }

  // ---- 6. CODEMODE / SA_* / MCP / GENERIC TOOLS ----
  const argsPart = entry.argsSummary
    ? entry.status === "done"
      ? ansi.dim(`: ${entry.argsSummary}`)
      : `: ${entry.argsSummary}`
    : "";
  lines.push(truncateToWidth(`  ${icon} ${agentPrefix}${nameStyled}${durPart}${argsPart}${runningPart}`, width));

  if (entry.toolName === "codemode") {
    const code =
      typeof argsObj?.code === "string"
        ? argsObj.code
        : typeof argsObj?.script === "string"
          ? argsObj.script
          : "";
    if (code.trim()) {
      pushTruncatedOutputBlock(lines, code, width, ansi.cyan("│"), ansi.yellow, {
        maxLines: 10,
        expanded,
        keep: "head"
      });
    }
  } else if (entry.toolName === "sa_docker_sim" && typeof argsObj?.command === "string") {
    const img = typeof argsObj.image === "string" ? ` [${argsObj.image}]` : "";
    lines.push(truncateToWidth(`    ${ansi.cyan("$")} ${ansi.bold(argsObj.command)}${ansi.dim(img)}`, width));
  } else if (entry.toolName === "sa_spawn_agent" && argsObj) {
    const meta: string[] = [];
    if (typeof argsObj.name === "string") meta.push(`name=${argsObj.name}`);
    if (typeof argsObj.workspaceMode === "string") meta.push(`mode=${argsObj.workspaceMode}`);
    if (Array.isArray(argsObj.scopePatterns) && argsObj.scopePatterns.length > 0) {
      meta.push(`scopes=${argsObj.scopePatterns.join(",")}`);
    }
    if (meta.length > 0) {
      lines.push(truncateToWidth(`    ${border} ${ansi.dim(meta.join(" · "))}`, width));
    }
    if (typeof argsObj.task === "string" && argsObj.task.trim()) {
      pushTruncatedOutputBlock(lines, `task: ${argsObj.task}`, width, border, ansi.dim, {
        maxLines: 4,
        expanded,
        keep: "head"
      });
    }
  } else if (expanded && argsObj && Object.keys(argsObj).length > 0) {
    try {
      const formattedArgs = JSON.stringify(argsObj, null, 2);
      pushTruncatedOutputBlock(lines, formattedArgs, width, ansi.dim("│"), ansi.dim, {
        maxLines: 30,
        expanded: true,
        keep: "head"
      });
    } catch {
      // ignore unserializable args
    }
  }

  if (outputText && outputText.trim()) {
    pushTruncatedOutputBlock(lines, outputText, width, border, entry.status === "error" ? ansi.red : ansi.dim, {
      maxLines: 10,
      expanded,
      keep: "head"
    });
  }
  return lines;
}

export interface SuperAgentTuiController {
  onOutbox(msg: OutboxMessage): void;
  onAgentTextDelta(agentId: string, delta: string): void;
  onAgentThinkingDelta(agentId: string, delta: string): void;
  onAgentAssistantMessage(agentId: string, text: string): void;
  onAgentToolActivity(event: AgentToolActivityEvent): void;
  onAgentTraceEvent(event: AgentTraceEvent): void;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  snapshot(): TuiReloadSnapshot;
}

/**
 * Pi Runtime-style interactive fullscreen TUI for pi-superagent:
 * - Clean Pi-style header with live model badge, active agent tabs, and unread indicators
 * - Markdown-rendered conversation & activity stream with live streaming deltas
 * - Animated live tool execution / agent activity spinner bar
 * - Pi Editor with slash-command, argument, and dynamic @agent_id autocomplete
 * - Interactive Global Task Panel (Ctrl+P) & Pi Runtime Model Selector (/model) overlays
 * - Working /reload hot-update, /clear, and rich status footer
 */
export function createSuperAgentTui(
  orchestrator: SuperAgentOrchestrator,
  options: {
    stateDir: string;
    blueprintsDir: string;
    modelService?: ModelService;
    sessions: NonNullable<CommandContext["sessions"]>;
    snapshotPath: string;
    prepareRelaunch: (target?: string) => () => never;
    onShutdown: (relaunch?: () => never) => Promise<void>;
  }
): SuperAgentTuiController {
  const mdTheme = resolveMarkdownTheme();
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, true, undefined, { mouse: true, copyOnSelect: true });

  const commandCtx: CommandContext = {
    stateDir: options.stateDir,
    blueprintsDir: options.blueprintsDir,
    modelService: options.modelService,
    sessions: options.sessions
  };

  // Window state: "global" or any AgentNode.id
  let activeWindow = "global";
  let toolsExpanded = false;
  const windowEntries = new Map<string, TranscriptEntry[]>();
  const toolEntryIndex = new Map<string, Map<string, ToolTranscriptEntry>>();
  const hydratedWindows = new Set<string>(["global"]);
  const streamingState = new Map<string, { text: string; markdown: Markdown }>();
  const streamingThinking = new Map<string, string>();
  const activeTools = new Map<string, ActiveToolCall[]>();
  const unreadCounts = new Map<string, number>();
  const inputHistory: string[] = [];
  const snapshot = () => buildReloadSnapshot({
    activeWindow, toolsExpanded, unreadCounts, windowEntries, inputHistory, maxEntriesPerWindow: 500
  });

  let activeOverlay: OverlayHandle | null = null;
  let activeOverlayKind: "panel" | "model" | "subagent" | null = null;
  let lastCtrlCAt = 0;
  let spinnerIdx = 0;
  let refreshTimer: NodeJS.Timeout | undefined;
  let spinnerTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  // Lightly cached footer spend string so rendering stays fast
  let cachedSpendText = "";
  let cachedSpendAt = 0;
  const getTodaySpendLabel = (): string => {
    const now = Date.now();
    if (now - cachedSpendAt >= 2500 || !cachedSpendText) {
      try {
        cachedSpendText = formatFooterSpend(orchestrator.billing.getTodaySummary());
      } catch {
        cachedSpendText = "Today: $0.00";
      }
      cachedSpendAt = now;
    }
    return cachedSpendText;
  };

  const ensureEntries = (winId: string): TranscriptEntry[] => {
    let list = windowEntries.get(winId);
    if (!list) {
      list = [];
      windowEntries.set(winId, list);
    }
    return list;
  };

  const pushEntry = (winId: string, entry: TranscriptEntry) => {
    const list = ensureEntries(winId);
    list.push(entry);
    if (list.length > 500) {
      list.splice(0, list.length - 500);
    }
    if (winId !== activeWindow) {
      unreadCounts.set(winId, (unreadCounts.get(winId) ?? 0) + 1);
    }
    transcriptView.invalidate();
    headerBar.invalidate();
    footerBar.invalidate();
    tui.requestRender();
  };

  const clearStreamingFor = (winId: string) => {
    streamingState.delete(winId);
    streamingThinking.delete(winId);
  };

  /** Agents occupying tab slots: live agents (+ root and the focused window), never expired ones. */
  const getTabAgents = () =>
    sortAgentsByPriority(
      selectTabAgents(orchestrator.listAgents("human"), activeWindow, orchestrator.rootAgentId),
      orchestrator.rootAgentId
    );

  const getWindowIds = (): string[] => ["global", ...getTabAgents().map((a) => a.id)];

  const isKnownWindow = (id: string): boolean => id === "global" || Boolean(orchestrator.store.getAgent(id));

  /** Drop per-window state of agents that were pruned from the orchestrator. */
  const syncPrunedWindows = (): boolean => {
    const liveIds = new Set(orchestrator.listAgents("human").map((a) => a.id));
    const res = pruneWindowState(
      { windowEntries, toolEntryIndex, hydratedWindows, streamingState, streamingThinking, activeTools, unreadCounts },
      liveIds,
      activeWindow
    );
    const changed = res.removed.length > 0 || res.activeWindow !== activeWindow;
    activeWindow = res.activeWindow;
    if (changed) {
      transcriptView.invalidate();
      headerBar.invalidate();
      footerBar.invalidate();
    }
    return changed;
  };

  const closeOverlay = () => {
    if (activeOverlay) {
      activeOverlay.hide();
      activeOverlay = null;
      activeOverlayKind = null;
    }
    tui.setFocus(editor);
    tui.requestRender();
  };

  const ensureToolIndex = (winId: string): Map<string, ToolTranscriptEntry> => {
    let idx = toolEntryIndex.get(winId);
    if (!idx) {
      idx = new Map<string, ToolTranscriptEntry>();
      toolEntryIndex.set(winId, idx);
    }
    return idx;
  };

  const upsertToolEntry = (
    winId: string,
    key: string,
    event: AgentToolActivityEvent,
    markUnread: boolean
  ) => {
    const idx = ensureToolIndex(winId);
    const existing = idx.get(key);
    if (event.phase === "start") {
      if (existing) {
        if (event.args !== undefined) existing.args = event.args;
        existing.argsSummary = event.argsSummary ?? existing.argsSummary;
        existing.status = "running";
      } else {
        const entry: ToolTranscriptEntry = {
          kind: "tool",
          agentId: event.agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          argsSummary: event.argsSummary ?? "",
          status: "running"
        };
        idx.set(key, entry);
        const list = ensureEntries(winId);
        list.push(entry);
        if (list.length > 500) {
          list.splice(0, list.length - 500);
        }
        if (markUnread && winId !== activeWindow) {
          unreadCounts.set(winId, (unreadCounts.get(winId) ?? 0) + 1);
        }
      }
    } else if (event.phase === "update") {
      if (existing) {
        if (event.args !== undefined && existing.args === undefined) existing.args = event.args;
        if (event.details !== undefined) existing.details = event.details;
        existing.partialOutput = event.partialOutput;
      } else {
        const entry: ToolTranscriptEntry = {
          kind: "tool",
          agentId: event.agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          argsSummary: event.argsSummary ?? "",
          status: "running",
          partialOutput: event.partialOutput,
          details: event.details
        };
        idx.set(key, entry);
        ensureEntries(winId).push(entry);
      }
    } else {
      if (existing) {
        if (event.args !== undefined && existing.args === undefined) existing.args = event.args;
        if (event.details !== undefined) existing.details = event.details;
        existing.status = event.isError ? "error" : "done";
        existing.durationMs = event.durationMs;
        existing.outputPreview = event.outputPreview;
        existing.partialOutput = undefined;
      } else {
        const entry: ToolTranscriptEntry = {
          kind: "tool",
          agentId: event.agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          argsSummary: event.argsSummary ?? "",
          status: event.isError ? "error" : "done",
          durationMs: event.durationMs,
          outputPreview: event.outputPreview,
          details: event.details
        };
        idx.set(key, entry);
        ensureEntries(winId).push(entry);
      }
    }
  };

  const hydrateWindowFromTrace = (agentId: string) => {
    if (hydratedWindows.has(agentId)) return;
    hydratedWindows.add(agentId);
    const existing = ensureEntries(agentId);
    if (existing.length > 0) return;

    const trace = orchestrator.getAgentTrace(agentId);
    if (trace.length === 0) return;

    for (const ev of trace) {
      if (ev.kind === "prompt") {
        existing.push({
          kind: "prompt",
          agentId: ev.agentId,
          source: ev.source,
          text: ev.text
        });
      } else if (ev.kind === "thinking") {
        existing.push({
          kind: "thinking",
          agentId: ev.agentId,
          text: ev.text
        });
      } else if (ev.kind === "assistant_text") {
        existing.push({
          kind: "assistant",
          agentId: ev.agentId,
          text: ev.text,
          markdown: new Markdown(ev.text, 0, 0, mdTheme)
        });
      } else if (ev.kind === "error") {
        existing.push({
          kind: "error",
          agentId: ev.agentId,
          message: ev.message
        });
      } else if (ev.kind === "tool_start") {
        upsertToolEntry(
          agentId,
          ev.toolCallId,
          {
            agentId: ev.agentId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            phase: "start",
            args: ev.args,
            argsSummary: ev.argsSummary,
            timestamp: ev.timestamp
          },
          false
        );
      } else if (ev.kind === "tool_update") {
        upsertToolEntry(
          agentId,
          ev.toolCallId,
          {
            agentId: ev.agentId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            phase: "update",
            partialOutput: ev.partialOutput,
            timestamp: ev.timestamp
          },
          false
        );
      } else if (ev.kind === "tool_end") {
        upsertToolEntry(
          agentId,
          ev.toolCallId,
          {
            agentId: ev.agentId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            phase: "end",
            isError: ev.isError,
            durationMs: ev.durationMs,
            outputPreview: ev.outputPreview,
            details: ev.details,
            timestamp: ev.timestamp
          },
          false
        );
      }
    }
  };

  const switchWindow = (rawTargetId: string) => {
    const targetId = rawTargetId.toLowerCase() === "all" ? "global" : rawTargetId;
    if (!isKnownWindow(targetId)) {
      tui.flash(`Window '${rawTargetId}' not found`, 2000);
      return;
    }
    if (targetId !== "global") {
      hydrateWindowFromTrace(targetId);
    }
    activeWindow = targetId;
    unreadCounts.delete(targetId);
    transcriptView.invalidate();
    headerBar.invalidate();
    footerBar.invalidate();
    scrollView.scrollToEnd();
    tui.requestRender();
  };

  const cycleWindow = (delta: 1 | -1) => {
    const ids = getWindowIds();
    const idx = ids.indexOf(activeWindow);
    const nextIdx = (idx + delta + ids.length) % ids.length;
    switchWindow(ids[nextIdx]);
  };

  const getActiveModelLabel = (): string => {
    if (options.modelService) {
      return options.modelService.getActiveModel().spec;
    }
    return orchestrator.store.getKv<string>("defaultModel") ?? "(pi default)";
  };

  const hasLiveActivity = (): boolean => {
    for (const list of activeTools.values()) {
      if (list.length > 0) return true;
    }
    return orchestrator.listAgents("human").some((a) => a.status === "running");
  };

  const ensureSpinnerRunning = () => {
    if (spinnerTimer) return;
    spinnerTimer = setInterval(() => {
      if (!hasLiveActivity()) {
        if (spinnerTimer) {
          clearInterval(spinnerTimer);
          spinnerTimer = undefined;
        }
        activityBar.invalidate();
        tui.requestRender();
        return;
      }
      spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
      activityBar.invalidate();
      tui.requestRender();
    }, 100);
    spinnerTimer.unref();
  };

  // ---- Component 1: Pi-style Header & Global Task Bar ----
  const headerBar: Component = {
    invalidate() {},
    render(width: number): string[] {
      const agents = orchestrator.listAgents("human");
      const runningCount = agents.filter((a) => a.status === "running").length;
      const pendingApprovals = orchestrator.store.listApprovals("pending").length;
      const leasesCount = orchestrator.store.listActiveScopeLeases().length;
      const sim = orchestrator.getDefaultSimImage();
      const modelLabel = getActiveModelLabel();

      const title = ansi.bold(ansi.cyan(" pi-superagent "));
      const badges = [
        ansi.cyan(`[session:${options.sessions.sessionId}]`),
        ansi.dim(`model:${modelLabel}`),
        runningCount > 0 ? ansi.green(`⟳ ${runningCount} running`) : ansi.dim(`${agents.length} agent(s)`),
        pendingApprovals > 0 ? ansi.yellow(`⚠ ${pendingApprovals} approval(s)`) : "",
        leasesCount > 0 ? ansi.dim(`leases:${leasesCount}`) : "",
        sim ? ansi.dim(`sim:${sim}`) : ""
      ]
        .filter(Boolean)
        .join("  ");

      const topLine = truncateToWidth(`${title} ${badges}`, width);

      // Window tabs: [0:Global] [1:root ○] [2:super-xxx ●] ...
      const tabs: string[] = [];
      const tabAgents = sortAgentsByPriority(
        selectTabAgents(agents, activeWindow, orchestrator.rootAgentId),
        orchestrator.rootAgentId
      );
      const hiddenCount = agents.length - tabAgents.length;
      const winList: Array<{ id: string; label: string }> = [
        { id: "global", label: "0:Global" },
        ...tabAgents.map((a, i) => ({
          id: a.id,
          label: `${i + 1}:${a.id}${a.id === "root" ? "" : `(${a.name.slice(0, 12)})`} ${formatTabStatusDot(a.status, { color: a.id !== activeWindow })}`
        }))
      ];

      for (const w of winList) {
        const unread = unreadCounts.get(w.id) ?? 0;
        const badge = unread > 0 ? ansi.magenta(`*${unread}`) : "";
        const raw = ` ${w.label}${badge} `;
        tabs.push(w.id === activeWindow ? ansi.bgAccent(raw) : ansi.bgSubtle(raw));
      }

      if (hiddenCount > 0) tabs.push(ansi.dim(`+${hiddenCount} done (/prune)`));
      const tabLine = truncateToWidth(tabs.join(" "), width);

      let ctxLine: string;
      if (activeWindow === "global") {
        ctxLine = ansi.dim(
          `Window: Global Feed (routes to Root SuperAgent) · stateDir=${options.stateDir}`
        );
      } else {
        const node = orchestrator.store.getAgent(activeWindow);
        if (node) {
          const wt = node.workspace
            ? `wt=${node.workspace.branch ?? path.basename(node.workspace.workingDir)}`
            : "no-worktree";
          const scopes = node.scopePatterns.length ? `scopes=${node.scopePatterns.join(",")}` : "scopes=none";
          ctxLine = ansi.dim(
            `Window: ${node.id} (${node.name}) <${node.status}|${node.lifecycle}> · ${wt} · ${scopes}`
          );
        } else {
          ctxLine = ansi.dim(`Window: ${activeWindow}`);
        }
      }

      return [
        topLine,
        tabLine,
        truncateToWidth(ctxLine, width),
        ansi.dim("─".repeat(Math.max(1, width)))
      ];
    }
  };

  // ---- Component 2: Active Window Transcript with Markdown Rendering ----
  const transcriptView: Component = {
    invalidate() {},
    render(width: number): string[] {
      const safeWidth = Math.max(16, width - 2);
      const entries = ensureEntries(activeWindow);
      const stream = streamingState.get(activeWindow);
      const thinkStream = streamingThinking.get(activeWindow);

      if (entries.length === 0 && !stream && !thinkStream) {
        return [
          "",
          ansi.dim(
            activeWindow === "global"
              ? "  Ready. Type a task below, press / for commands, @ for agents, or Ctrl+P for Global Task Panel."
              : `  Focused on ${activeWindow}. Messages typed below steer this agent directly.`
          )
        ];
      }

      const out: string[] = [];

      for (const entry of entries) {
        if (entry.kind === "user") {
          const header = `${ansi.cyan("┃")} ${ansi.bold(ansi.green("you"))} ${ansi.dim(`→ [${entry.target}]`)}`;
          out.push(truncateToWidth(header, width));
          for (const line of wrapTextWithAnsi(entry.text, Math.max(10, safeWidth - 2))) {
            out.push(`${ansi.cyan("┃")} ${line}`);
          }
          out.push("");
        } else if (entry.kind === "prompt") {
          const header = `${ansi.blue("┃")} ${ansi.bold(ansi.blue(`prompt (${entry.source})`))} ${ansi.dim(`→ [${entry.agentId}]`)}`;
          out.push(truncateToWidth(header, width));
          for (const line of wrapTextWithAnsi(entry.text, Math.max(10, safeWidth - 2))) {
            out.push(`${ansi.blue("┃")} ${line}`);
          }
          out.push("");
        } else if (entry.kind === "thinking") {
          const thinkLines = formatThinkingLines(entry.text, width, { expanded: toolsExpanded });
          for (const tl of thinkLines) {
            out.push(tl);
          }
        } else if (entry.kind === "assistant") {
          const header = `${ansi.cyan("●")} ${ansi.bold(ansi.cyan(entry.agentId))}`;
          out.push(truncateToWidth(header, width));
          const mdLines = entry.markdown.render(safeWidth);
          for (const l of mdLines) {
            out.push(`  ${l}`);
          }
          out.push("");
        } else if (entry.kind === "error") {
          const errLines = formatErrorLines(entry.message, width);
          for (const el of errLines) {
            out.push(el);
          }
          out.push("");
        } else if (entry.kind === "outbox") {
          const color =
            entry.level === "error"
              ? ansi.red
              : entry.level === "attention"
                ? ansi.yellow
                : entry.level === "ready" || entry.level === "milestone"
                  ? ansi.green
                  : ansi.cyan;
          const badge = `${color(ansi.bold(`[${entry.level.toUpperCase()}] ${entry.title}`))} ${ansi.dim(`(${entry.agentId})`)}`;
          out.push(truncateToWidth(badge, width));
          const mdLines = entry.markdown.render(safeWidth);
          for (const l of mdLines) {
            out.push(`  ${l}`);
          }
          out.push("");
        } else if (entry.kind === "tool") {
          const toolLines = formatToolEntryLines(entry, width, {
            showAgentPrefix: activeWindow === "global",
            expanded: toolsExpanded
          });
          for (const tl of toolLines) {
            out.push(tl);
          }
        } else if (entry.kind === "command") {
          out.push(truncateToWidth(ansi.dim(`> ${entry.command}`), width));
          for (const rawLine of entry.output.split(/\r?\n/)) {
            if (!rawLine) {
              out.push("");
            } else {
              for (const w of wrapTextWithAnsi(rawLine, safeWidth)) {
                out.push(`  ${w}`);
              }
            }
          }
          out.push("");
        } else if (entry.kind === "system") {
          for (const rawLine of entry.text.split(/\r?\n/)) {
            if (!rawLine) {
              out.push("");
            } else {
              for (const w of wrapTextWithAnsi(rawLine, safeWidth)) {
                out.push(w);
              }
            }
          }
          out.push("");
        }
      }

      // Live streaming thinking preview
      if (thinkStream && thinkStream.trim().length > 0) {
        for (const tl of formatThinkingLines(thinkStream, width, {
          expanded: toolsExpanded,
          streaming: true
        })) {
          out.push(tl);
        }
      }

      // Live streaming assistant text rendered with Markdown
      if (stream && stream.text.trim().length > 0) {
        const streamLabel = activeWindow === "global" ? "root" : activeWindow;
        out.push(
          truncateToWidth(
            `${ansi.green(SPINNER_FRAMES[spinnerIdx])} ${ansi.bold(ansi.cyan(streamLabel))} ${ansi.dim("(streaming)")}`,
            width
          )
        );
        const mdLines = stream.markdown.render(safeWidth);
        for (const l of mdLines) {
          out.push(`  ${l}`);
        }
      }

      return out;
    }
  };

  const scrollView = new ScrollView(transcriptView, {
    primary: true,
    follow: "end",
    scrollbar: "auto"
  });

  // ---- Component 3: Live Activity / Tool Execution Spinner Strip ----
  const activityBar: Component = {
    invalidate() {},
    render(width: number): string[] {
      const toolParts: string[] = [];
      const now = Date.now();
      for (const [agentId, calls] of activeTools.entries()) {
        for (const c of calls) {
          const elapsed = ((now - c.startedAt) / 1000).toFixed(1);
          const argPreview = c.argsSummary ? `: ${c.argsSummary.slice(0, 48)}` : "";
          toolParts.push(`[${agentId}] ${c.toolName}${argPreview} (${elapsed}s)`);
        }
      }
      const runningAgents = orchestrator
        .listAgents("human")
        .filter((a) => a.status === "running");

      if (toolParts.length === 0 && runningAgents.length === 0) {
        return [];
      }

      const frame = ansi.cyan(SPINNER_FRAMES[spinnerIdx]);
      const summary =
        toolParts.length > 0
          ? `${ansi.bold("Running:")} ${toolParts.join(" · ")}`
          : `${runningAgents.length} agent(s) thinking: ${runningAgents.map((a) => a.id).join(", ")}`;
      return [truncateToWidth(` ${frame} ${summary}`, width)];
    }
  };

  // ---- Component 4: Pi Native Editor with Command & @Agent Autocomplete ----
  const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1, autocompleteMaxVisible: 8 });
  editor.setAutocompleteProvider(
    new SuperAgentAutocompleteProvider(orchestrator, process.cwd(), options.modelService, () => activeWindow, options.sessions)
  );

  // ---- Component 5: Pi-style Bottom Status Footer ----
  const footerBar: Component = {
    invalidate() {},
    render(width: number): string[] {
      const agents = orchestrator.listAgents("human");
      const running = agents.filter((a) => a.status === "running").length;
      const pendingApprovals = orchestrator.store.listApprovals("pending").length;
      const targetHint =
        activeWindow === "global" ? "Target: root (Global)" : `Target: ${activeWindow} (direct steer)`;

      const statusBits = [
        ansi.cyan(targetHint),
        ansi.dim(`model: ${getActiveModelLabel()}`),
        ansi.dim(getTodaySpendLabel()),
        running > 0 ? ansi.green(`agents: ${running}/${agents.length} running`) : ansi.dim(`agents: ${agents.length}`),
        toolsExpanded ? ansi.yellow("view: expanded") : "",
        pendingApprovals > 0 ? ansi.yellow(`⚠ ${pendingApprovals} pending approval(s)`) : ""
      ].filter(Boolean);

      const hints = ansi.dim(
        "Ctrl+P Panel · Ctrl+N/B Switch · Alt+0..9 Jump · Ctrl+O Expand · / Cmds · @ Agent · /billing · /model · Ctrl+C Exit"
      );

      return [
        truncateToWidth(statusBits.join("  │  "), width),
        truncateToWidth(hints, width)
      ];
    }
  };

  // ---- Overlay Helper: Bordered SelectList ----
  const showSelectOverlay = (
    kind: "panel" | "model" | "subagent",
    titleText: string,
    items: SelectItem[],
    initialIndex: number,
    onSelect: (item: SelectItem) => void,
    subtitleText?: string
  ) => {
    if (activeOverlay) {
      const sameKind = activeOverlayKind === kind;
      closeOverlay();
      if (sameKind) return;
    }

    const list = new SelectList(
      items,
      12,
      SELECT_THEME,
      kind === "panel" || kind === "subagent"
        ? { minPrimaryColumnWidth: 32, maxPrimaryColumnWidth: 56 }
        : undefined
    );
    if (initialIndex >= 0 && initialIndex < items.length) {
      list.setSelectedIndex(initialIndex);
    }

    list.onSelect = (item) => {
      closeOverlay();
      onSelect(item);
    };
    list.onCancel = () => {
      closeOverlay();
    };

    const panelBox: Component = {
      invalidate() {
        list.invalidate();
      },
      handleInput(data: string) {
        if ((kind === "panel" && matchesKey(data, Key.ctrl("p"))) || matchesKey(data, Key.escape)) {
          closeOverlay();
          return;
        }
        list.handleInput(data);
        tui.requestRender();
      },
      render(width: number): string[] {
        const innerWidth = Math.max(20, width - 4);
        const title = ansi.bold(ansi.cyan(` ${titleText} `));
        const borderTop = ansi.cyan(`┌${"─".repeat(Math.max(1, width - 2))}┐`);
        const borderBot = ansi.cyan(`└${"─".repeat(Math.max(1, width - 2))}┘`);
        const headerRows = [
          borderTop,
          `${ansi.cyan("│")} ${truncateToWidth(title, innerWidth)} ${ansi.cyan("│")}`
        ];
        if (subtitleText) {
          headerRows.push(
            `${ansi.cyan("│")} ${truncateToWidth(ansi.dim(` ${subtitleText}`), innerWidth)} ${ansi.cyan("│")}`
          );
        }
        const rows = [
          ...headerRows,
          `${ansi.cyan("│")}${ansi.dim("─".repeat(Math.max(1, width - 2)))}${ansi.cyan("│")}`,
          ...list.render(innerWidth).map((l) => `${ansi.cyan("│")} ${truncateToWidth(l, innerWidth)} ${ansi.cyan("│")}`),
          borderBot
        ];
        return rows.map((r) => truncateToWidth(r, width));
      }
    };

    activeOverlayKind = kind;
    activeOverlay = tui.showOverlay(panelBox, {
      anchor: "center",
      width: "82%",
      maxHeight: "75%"
    });
    tui.setFocus(panelBox);
    tui.requestRender();
  };

  // ---- Global Task Panel Overlay (Ctrl+P / /panel) ----
  const openTaskPanel = () => {
    const allAgents = orchestrator.listAgents("human");
    const agents = sortAgentsByPriority(
      selectTabAgents(allAgents, activeWindow, orchestrator.rootAgentId),
      orchestrator.rootAgentId
    );
    const headerSummary = formatTaskPanelHeader(allAgents, agents);
    const items: SelectItem[] = [
      {
        value: "global",
        label: "0 · Global Feed (Root SuperAgent)",
        description: "Unified Outbox, approvals & cross-team events"
      },
      ...agents.map((a, idx) => {
        const wt = a.workspace?.branch ? ` [${a.workspace.branch}]` : "";
        const unread = unreadCounts.get(a.id) ? ` *${unreadCounts.get(a.id)} new` : "";
        const calls = activeTools.get(a.id);
        const activeToolName = calls && calls.length > 0 ? calls[calls.length - 1].toolName : undefined;
        const badge = formatStatusBadge(a.status, { activeToolName, color: true });
        return {
          value: a.id,
          label: `${idx + 1} · ${badge} ${a.id}${a.id === orchestrator.rootAgentId ? "" : ` (${a.name.slice(0, 18)})`}${unread}`,
          description: `${a.taskSummary.slice(0, 60)}${wt}`
        };
      })
    ];
    const activeIdx = items.findIndex((i) => i.value === activeWindow);
    showSelectOverlay(
      "panel",
      "Global Task Panel — Switch Window (Enter select · Esc close)",
      items,
      activeIdx,
      (item) => switchWindow(item.value),
      headerSummary
    );
  };

  // ---- Subagent Selector Overlay (/subagent) ----
  const openSubagentSelector = (scopeId: string, agentIds: string[]) => {
    const scopedIds = new Set(orchestrator.listDescendants(scopeId).map((a) => a.id));
    const items: SelectItem[] = [];
    agentIds.forEach((id, idx) => {
      const a = orchestrator.store.getAgent(id);
      if (!a) return;
      const unread = unreadCounts.get(a.id) ? ` *${unreadCounts.get(a.id)} new` : "";
      const rel = scopedIds.has(a.id) ? "" : " (other)";
      items.push({
        value: a.id,
        label: `${idx + 1} · ${a.id} (${a.name}) <${a.status}>${rel}${unread}`,
        description: `parent=${a.parentId ?? "-"} · ${a.taskSummary.replace(/\s+/g, " ").slice(0, 60)}`
      });
    });
    if (items.length === 0) return;
    const activeIdx = items.findIndex((i) => i.value === activeWindow);
    showSelectOverlay(
      "subagent",
      `Subagents of ${scopeId === "root" ? "root (Global)" : scopeId} — Enter switch & chat · Esc close`,
      items,
      activeIdx,
      (item) => switchWindow(item.value)
    );
  };

  // ---- Pi Runtime Model Selector Overlay (/model) ----
  const openModelSelector = () => {
    if (!options.modelService) {
      tui.flash("Pi Runtime model registry unavailable", 2000);
      return;
    }
    const models = options.modelService.listAvailableModels();
    if (models.length === 0) {
      pushEntry(activeWindow, {
        kind: "command",
        command: "/model",
        output: "No available models found in Pi Runtime registry."
      });
      return;
    }
    const activeSpec = options.modelService.getActiveModel().spec.toLowerCase();
    const items: SelectItem[] = models.map((m) => {
      const isActive = m.spec.toLowerCase() === activeSpec;
      return {
        value: m.spec,
        label: `${isActive ? "● " : "  "}${m.spec}`,
        description: `${m.name}${isActive ? " (active)" : ""}`
      };
    });
    const activeIdx = Math.max(
      0,
      models.findIndex((m) => m.spec.toLowerCase() === activeSpec)
    );
    showSelectOverlay(
      "model",
      "Select Pi Runtime Model (Enter select · Esc close)",
      items,
      activeIdx,
      (item) => {
        void (async () => {
          const res = await options.modelService!.selectModel(item.value);
          if (res.ok) {
            pushEntry(activeWindow, {
              kind: "command",
              command: `/model ${res.model.spec}`,
              output: `Active model set to ${res.model.spec} (${res.model.name}). New agent sessions (or /reload) will use this model.`
            });
            tui.flash(`Model → ${res.model.spec}`, 2000);
          } else {
            pushEntry(activeWindow, {
              kind: "command",
              command: `/model ${item.value}`,
              output: `Error: ${res.error}`
            });
          }
          headerBar.invalidate();
          footerBar.invalidate();
          tui.requestRender();
        })();
      }
    );
  };

  // ---- Shutdown / Reload Helper ----
  const shutdown = async (relaunch?: () => never) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
    tui.stop();
    await options.onShutdown(relaunch);
  };

  // ---- Submit Handler ----
  editor.onSubmit = async (rawText: string) => {
    const line = rawText.trim();
    if (!line || shuttingDown) return;
    editor.addToHistory(line);
    if (inputHistory.at(-1) !== line) inputHistory.push(line);
    if (inputHistory.length > 100) inputHistory.shift();

    if (line.startsWith("/")) {
      commandCtx.activeWindow = activeWindow;
      const res = await executeSlashCommand(orchestrator, line, commandCtx);
      if (res.action === "open_model_selector") {
        openModelSelector();
        return;
      }
      if (res.output) {
        pushEntry(activeWindow, { kind: "command", command: line, output: res.output });
      }
      if (res.action === "exit") {
        await shutdown();
      } else if (res.action === "reload" || (typeof res.action === "object" && res.action.type === "resume")) {
        try {
          const target = typeof res.action === "object" ? res.action.sessionId : undefined;
          await shutdown(options.prepareRelaunch(target));
        } catch (error) {
          pushEntry(activeWindow, { kind: "command", command: line, output: (error as Error).message });
        }
      } else if (res.action === "open_panel") {
        openTaskPanel();
      } else if (res.action === "clear") {
        windowEntries.set(activeWindow, []);
        toolEntryIndex.delete(activeWindow);
        clearStreamingFor(activeWindow);
        transcriptView.invalidate();
        tui.requestRender();
      } else if (res.action === "pruned") {
        syncPrunedWindows();
      } else if (res.action && typeof res.action === "object" && res.action.type === "focus") {
        switchWindow(res.action.target);
      } else if (res.action && typeof res.action === "object" && res.action.type === "open_subagent_selector") {
        openSubagentSelector(res.action.scopeId, res.action.agentIds);
      } else if (res.action && typeof res.action === "object" && res.action.type === "sent") {
        if (res.action.target !== activeWindow) {
          pushEntry(res.action.target, { kind: "user", target: res.action.target, text: res.action.text });
        }
        ensureSpinnerRunning();
      }
      headerBar.invalidate();
      footerBar.invalidate();
      tui.requestRender();
      return;
    }

    // Bare @agent_id (without a message) switches focus to that agent's execution trace
    const bareMention = line.match(/^@([a-zA-Z0-9_-]+)$/);
    if (bareMention && isKnownWindow(bareMention[1])) {
      switchWindow(bareMention[1]);
      return;
    }

    // Normal message or @agent_id jumping instruction.
    // In a focused agent window, plain text goes directly to that agent (reviving finished subagents).
    let routed: { routedTo: string };
    if (activeWindow !== "global" && !line.startsWith("@")) {
      const direct = await orchestrator.sendHumanMessage(activeWindow, line);
      if (!direct.ok) {
        pushEntry(activeWindow, { kind: "command", command: line, output: `Error: ${direct.error}` });
        return;
      }
      routed = { routedTo: direct.routedTo ?? activeWindow };
    } else {
      routed = await orchestrator.handleHumanInput(line);
    }
    const userEntry: TranscriptEntry = { kind: "user", target: routed.routedTo, text: line };
    pushEntry(activeWindow, userEntry);
    if (activeWindow !== routed.routedTo && routed.routedTo !== "root") {
      pushEntry(routed.routedTo, userEntry);
    }
    ensureSpinnerRunning();
    headerBar.invalidate();
    footerBar.invalidate();
    tui.requestRender();
  };

  // ---- Global Keyboard Shortcuts ----
  tui.addInputListener((data: string) => {
    if (matchesKey(data, Key.ctrl("p"))) {
      openTaskPanel();
      return { consume: true };
    }
    if (!activeOverlay && matchesKey(data, Key.ctrl("n"))) {
      cycleWindow(1);
      return { consume: true };
    }
    if (!activeOverlay && matchesKey(data, Key.ctrl("b"))) {
      cycleWindow(-1);
      return { consume: true };
    }
    if (!activeOverlay && matchesKey(data, Key.ctrl("o"))) {
      toolsExpanded = !toolsExpanded;
      transcriptView.invalidate();
      footerBar.invalidate();
      tui.flash(
        toolsExpanded ? "Tool outputs & thinking: expanded (Ctrl+O)" : "Tool outputs & thinking: compact (Ctrl+O)",
        1500
      );
      tui.requestRender();
      return { consume: true };
    }
    if (!activeOverlay) {
      for (let digit = 0; digit <= 9; digit++) {
        if (matchesKey(data, Key.alt(String(digit) as "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"))) {
          const ids = getWindowIds();
          if (digit < ids.length) {
            switchWindow(ids[digit]);
            return { consume: true };
          }
        }
      }
    }
    if (matchesKey(data, Key.ctrl("c"))) {
      const now = Date.now();
      if (now - lastCtrlCAt < 1500) {
        void shutdown();
      } else {
        lastCtrlCAt = now;
        tui.flash("Press Ctrl+C again to exit (or type /exit)", 1500);
      }
      return { consume: true };
    }
    return undefined;
  });

  // ---- Assemble Pi Layout ----
  const rootLayout = new VStack([
    headerBar,
    { component: scrollView, grow: 1, basis: 0, shrink: 1 },
    activityBar,
    editor,
    footerBar
  ]);
  tui.setLayoutRoot(rootLayout);
  tui.setFocus(editor);

  return {
    onOutbox(msg: OutboxMessage) {
      // Clear any live streaming preview for this agent (and global if root) to avoid duplication
      if (msg.agentId) {
        clearStreamingFor(msg.agentId);
        if (msg.agentId === "root") {
          clearStreamingFor("global");
        }
      }
      const entry: TranscriptEntry = {
        kind: "outbox",
        level: msg.level,
        title: msg.title,
        agentId: msg.agentId,
        body: msg.body,
        markdown: new Markdown(msg.body, 0, 0, mdTheme)
      };
      pushEntry("global", entry);
      if (msg.agentId && msg.agentId !== "global") {
        const agentList = ensureEntries(msg.agentId);
        const last = agentList[agentList.length - 1];
        const isDuplicateRootAssistant =
          last?.kind === "assistant" && last.text.trim() === msg.body.trim();
        if (!isDuplicateRootAssistant) {
          pushEntry(msg.agentId, {
            ...entry,
            markdown: new Markdown(msg.body, 0, 0, mdTheme)
          });
        }
      }
    },

    onAgentTextDelta(agentId: string, delta: string) {
      const appendDelta = (winId: string) => {
        const existing = streamingState.get(winId);
        if (existing) {
          existing.text += delta;
          existing.markdown.setText(existing.text);
        } else {
          streamingState.set(winId, {
            text: delta,
            markdown: new Markdown(delta, 0, 0, mdTheme)
          });
        }
      };

      appendDelta(agentId);
      if (agentId === "root") {
        appendDelta("global");
      }
      ensureSpinnerRunning();
      if (activeWindow === agentId || (activeWindow === "global" && agentId === "root")) {
        transcriptView.invalidate();
        tui.requestRender();
      }
    },

    onAgentThinkingDelta(agentId: string, delta: string) {
      const prev = streamingThinking.get(agentId) ?? "";
      streamingThinking.set(agentId, prev + delta);
      ensureSpinnerRunning();
      if (activeWindow === agentId) {
        transcriptView.invalidate();
        tui.requestRender();
      }
    },

    onAgentAssistantMessage(agentId: string, text: string) {
      clearStreamingFor(agentId);
      if (agentId === "root") {
        clearStreamingFor("global");
      }
      if (!text.trim()) return;
      hydratedWindows.add(agentId);
      pushEntry(agentId, {
        kind: "assistant",
        agentId,
        text,
        markdown: new Markdown(text, 0, 0, mdTheme)
      });
    },

    onAgentToolActivity(event: AgentToolActivityEvent) {
      const { agentId, toolCallId, toolName, phase } = event;
      hydratedWindows.add(agentId);

      if (phase === "start") {
        const list = activeTools.get(agentId) ?? [];
        list.push({
          toolCallId,
          toolName,
          argsSummary: event.argsSummary ?? "",
          startedAt: Date.now()
        });
        activeTools.set(agentId, list);
        ensureSpinnerRunning();
        upsertToolEntry("global", `${agentId}:${toolCallId}`, event, true);
        if (agentId !== "global") {
          upsertToolEntry(agentId, toolCallId, event, true);
        }
      } else if (phase === "update") {
        upsertToolEntry("global", `${agentId}:${toolCallId}`, event, false);
        if (agentId !== "global") {
          upsertToolEntry(agentId, toolCallId, event, false);
        }
      } else {
        const list = activeTools.get(agentId);
        if (list) {
          let idx = list.findIndex((c) => c.toolCallId === toolCallId);
          if (idx < 0) idx = list.findIndex((c) => c.toolName === toolName);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) activeTools.delete(agentId);
        }
        upsertToolEntry("global", `${agentId}:${toolCallId}`, event, false);
        if (agentId !== "global") {
          upsertToolEntry(agentId, toolCallId, event, false);
        }
      }

      transcriptView.invalidate();
      activityBar.invalidate();
      headerBar.invalidate();
      footerBar.invalidate();
      tui.requestRender();
    },

    onAgentTraceEvent(event: AgentTraceEvent) {
      if (event.kind === "prompt") {
        hydratedWindows.add(event.agentId);
        const list = ensureEntries(event.agentId);
        const last = list[list.length - 1];
        // Avoid duplicating a user message just submitted directly in this window
        if (last && (last.kind === "user" || last.kind === "prompt") && last.text.trim() === event.text.trim()) {
          return;
        }
        pushEntry(event.agentId, {
          kind: "prompt",
          agentId: event.agentId,
          source: event.source,
          text: event.text
        });
      } else if (event.kind === "thinking") {
        hydratedWindows.add(event.agentId);
        streamingThinking.delete(event.agentId);
        if (event.text.trim()) {
          pushEntry(event.agentId, {
            kind: "thinking",
            agentId: event.agentId,
            text: event.text
          });
        }
      } else if (event.kind === "error") {
        hydratedWindows.add(event.agentId);
        clearStreamingFor(event.agentId);
        pushEntry(event.agentId, {
          kind: "error",
          agentId: event.agentId,
          message: event.message
        });
        if (event.agentId === "root") {
          clearStreamingFor("global");
          pushEntry("global", {
            kind: "error",
            agentId: event.agentId,
            message: event.message
          });
        }
      }
    },

    snapshot,
    shutdown,
    async start() {
      const snapshot = restoreSessionSnapshot(orchestrator.store, options.snapshotPath);
      if (snapshot) {
        toolsExpanded = snapshot.toolsExpanded;
        for (const line of snapshot.inputHistory ?? []) {
          editor.addToHistory(line);
          inputHistory.push(line);
        }
        for (const [winId, rawEntries] of Object.entries(snapshot.windows)) {
          if (!isKnownWindow(winId) || !Array.isArray(rawEntries)) continue;
          const entries = rawEntries.map((e) => deserializeTranscriptEntry(e, mdTheme));
          windowEntries.set(winId, entries);
          hydratedWindows.add(winId);

          const idx = ensureToolIndex(winId);
          for (const entry of entries) {
            if (entry.kind === "tool") {
              const key = winId === "global" ? `${entry.agentId}:${entry.toolCallId}` : entry.toolCallId;
              idx.set(key, entry);
            }
          }
        }

        for (const [winId, count] of Object.entries(snapshot.unreadCounts)) {
          if (typeof count === "number" && count > 0 && isKnownWindow(winId)) {
            unreadCounts.set(winId, count);
          }
        }

        activeWindow = isKnownWindow(snapshot.activeWindow) ? snapshot.activeWindow : "global";
        unreadCounts.delete(activeWindow);

        if (activeWindow !== "global") hydrateWindowFromTrace(activeWindow);
        scrollView.scrollToEnd();
      } else {
        hydrateWindowFromTrace(orchestrator.rootAgentId);
        if (ensureEntries(orchestrator.rootAgentId).length > 0) switchWindow(orchestrator.rootAgentId);
        pushEntry("global", {
          kind: "system",
          text:
            `${ansi.bold(ansi.cyan("pi-superagent"))} ready ${ansi.dim(`(model=${getActiveModelLabel()}, stateDir=${options.stateDir})`)}\n` +
            ansi.dim("Type any task, / for command autocomplete, @ for agent steering, /billing for costs, /model to switch model, /reload to hot-reload.")
        });
      }
      tui.start();
      refreshTimer = setInterval(() => {
        syncPrunedWindows();
        headerBar.invalidate();
        footerBar.invalidate();
        if (hasLiveActivity()) ensureSpinnerRunning();
        tui.requestRender();
      }, 1000);
      refreshTimer.unref();
    }
  };
}
