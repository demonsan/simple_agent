import path from "node:path";
import {
  CombinedAutocompleteProvider,
  Editor,
  Key,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  SelectList,
  truncateToWidth,
  TuiAltScreen,
  VStack,
  wrapTextWithAnsi,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Component,
  type EditorTheme,
  type OverlayHandle,
  type SelectItem,
  type SelectListTheme
} from "@earendil-works/pi-tui";
import type { AgentNode, OutboxMessage } from "../core/model.js";
import type { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { buildSlashCommands, executeSlashCommand } from "./commands.js";

// ANSI styling helpers matching Pi's clean dark terminal aesthetic
const ansi = {
  reset: "\x1b[0m",
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
  bgAccent: (s: string) => `\x1b[46m\x1b[30m\x1b[1m${s}\x1b[0m`,
  bgSubtle: (s: string) => `\x1b[48;5;236m\x1b[37m${s}\x1b[0m`
};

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

function statusIcon(status: AgentNode["status"]): string {
  switch (status) {
    case "running":
      return ansi.green("⟳");
    case "idle":
      return ansi.cyan("●");
    case "waiting_approval":
      return ansi.yellow("⚠");
    case "paused":
      return ansi.yellow("⏸");
    case "completed":
      return ansi.green("✓");
    case "failed":
      return ansi.red("✗");
    case "stopped":
      return ansi.dim("■");
    default:
      return ansi.dim("○");
  }
}

/**
 * Autocomplete provider combining Pi's CombinedAutocompleteProvider (slash commands + file paths)
 * with dynamic `@<agent_id>` completion for jumping instructions.
 */
class SuperAgentAutocompleteProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["/", "@"];
  private readonly base: CombinedAutocompleteProvider;

  constructor(private readonly orchestrator: SuperAgentOrchestrator, cwd: string) {
    this.base = new CombinedAutocompleteProvider(buildSlashCommands(orchestrator), cwd);
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean }
  ): Promise<AutocompleteSuggestions | null> {
    const line = lines[cursorLine] ?? "";
    const beforeCursor = line.slice(0, cursorCol);
    const atMatch = beforeCursor.match(/(?:^|\s)(@[a-zA-Z0-9_-]*)$/);
    if (atMatch) {
      const prefix = atMatch[1];
      const query = prefix.slice(1).toLowerCase();
      const agents = this.orchestrator
        .listAgents("human")
        .filter((a) => a.id.toLowerCase().includes(query) || a.name.toLowerCase().includes(query));
      if (agents.length > 0) {
        return {
          prefix,
          items: agents.map((a) => ({
            value: `@${a.id} `,
            label: `@${a.id}`,
            description: `${a.name} <${a.status}>`
          }))
        };
      }
    }
    return this.base.getSuggestions(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (prefix.startsWith("@")) {
      const line = lines[cursorLine] ?? "";
      const start = cursorCol - prefix.length;
      const nextLine = line.slice(0, start) + item.value + line.slice(cursorCol);
      const nextLines = [...lines];
      nextLines[cursorLine] = nextLine;
      return {
        lines: nextLines,
        cursorLine,
        cursorCol: start + item.value.length
      };
    }
    return this.base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }
}

export interface SuperAgentTuiController {
  onOutbox(msg: OutboxMessage): void;
  onAgentTextDelta(agentId: string, delta: string): void;
  onAgentToolActivity(agentId: string, toolName: string, phase: "start" | "end"): void;
  start(): Promise<void>;
}

/**
 * Pi-native fullscreen TUI for pi-superagent:
 * - Top Global Task Bar showing all live Agent windows + badges
 * - Instant window switching (Ctrl+P Global Task Panel overlay, Ctrl+N/B, Alt+1..9, /focus)
 * - Pi Editor with slash-command & @agent autocomplete + multi-line input
 * - Scrollable per-window output viewport with streaming deltas & tool activity
 */
export function createSuperAgentTui(
  orchestrator: SuperAgentOrchestrator,
  options: { stateDir: string; blueprintsDir: string; onShutdown: () => Promise<void> }
): SuperAgentTuiController {
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, true, undefined, { mouse: true, copyOnSelect: true });

  // Window state: "global" or any AgentNode.id
  let activeWindow = "global";
  const windowBuffers = new Map<string, string[]>();
  const streamingLine = new Map<string, string>();
  const unreadCounts = new Map<string, number>();
  let panelOverlay: OverlayHandle | null = null;
  let lastCtrlCAt = 0;

  const ensureBuffer = (winId: string): string[] => {
    let buf = windowBuffers.get(winId);
    if (!buf) {
      buf = [];
      windowBuffers.set(winId, buf);
    }
    return buf;
  };

  const appendLines = (winId: string, text: string) => {
    const buf = ensureBuffer(winId);
    const split = text.split(/\r?\n/);
    for (const l of split) buf.push(l);
    if (buf.length > 2000) {
      buf.splice(0, buf.length - 2000);
    }
    if (winId !== activeWindow) {
      unreadCounts.set(winId, (unreadCounts.get(winId) ?? 0) + 1);
    }
    transcriptView.invalidate();
    headerBar.invalidate();
    tui.requestRender();
  };

  const getWindowIds = (): string[] => {
    const agents = orchestrator.listAgents("human");
    return ["global", ...agents.map((a) => a.id)];
  };

  const switchWindow = (targetId: string) => {
    const valid = getWindowIds();
    if (!valid.includes(targetId)) {
      tui.flash(`Window '${targetId}' not found`, 2000);
      return;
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

  // ---- Component 1: Global Task Bar (Top Header) ----
  const headerBar: Component = {
    invalidate() {},
    render(width: number): string[] {
      const agents = orchestrator.listAgents("human");
      const pendingApprovals = orchestrator.store.listApprovals("pending").length;
      const leasesCount = orchestrator.store.listActiveScopeLeases().length;
      const sim = orchestrator.getDefaultSimImage();

      const title = ansi.bold(ansi.cyan(" pi-superagent "));
      const badges = [
        pendingApprovals > 0 ? ansi.yellow(`⚠ ${pendingApprovals} approval(s)`) : "",
        leasesCount > 0 ? ansi.dim(`leases:${leasesCount}`) : "",
        sim ? ansi.dim(`sim:${sim}`) : ""
      ]
        .filter(Boolean)
        .join("  ");

      const topLine = truncateToWidth(`${title} ${badges}`, width);

      // Build clickable-looking window tabs: [0:Global] [1:root ●] [2:super-xxx ⟳] ...
      const tabs: string[] = [];
      const winList: Array<{ id: string; label: string }> = [
        { id: "global", label: "0:Global" },
        ...agents.map((a, i) => ({
          id: a.id,
          label: `${i + 1}:${a.id}${a.id === "root" ? "" : `(${a.name.slice(0, 12)})`} ${statusIcon(a.status)}`
        }))
      ];

      for (const w of winList) {
        const unread = unreadCounts.get(w.id) ?? 0;
        const badge = unread > 0 ? ansi.magenta(`*${unread}`) : "";
        const raw = ` ${w.label}${badge} `;
        tabs.push(w.id === activeWindow ? ansi.bgAccent(raw) : ansi.bgSubtle(raw));
      }

      const tabLine = truncateToWidth(tabs.join(" "), width);

      // Focused window context sub-bar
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

  // ---- Component 2: Active Window Transcript ----
  const transcriptView: Component = {
    invalidate() {},
    render(width: number): string[] {
      const safeWidth = Math.max(10, width - 1);
      const buf = ensureBuffer(activeWindow);
      const live = streamingLine.get(activeWindow);
      const all = live ? [...buf, live] : buf;

      if (all.length === 0) {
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
      for (const line of all) {
        if (line === "") {
          out.push("");
        } else {
          const wrapped = wrapTextWithAnsi(line, safeWidth);
          for (const w of wrapped) out.push(w);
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

  // ---- Component 3: Pi Native Editor with Command & @Agent Autocomplete ----
  const editor = new Editor(tui, EDITOR_THEME, { paddingX: 1, autocompleteMaxVisible: 8 });
  editor.setAutocompleteProvider(new SuperAgentAutocompleteProvider(orchestrator, process.cwd()));

  // ---- Component 4: Footer Hint Bar ----
  const footerBar: Component = {
    invalidate() {},
    render(width: number): string[] {
      const targetHint =
        activeWindow === "global" ? "Target: root (Global)" : `Target: ${activeWindow} (direct steer)`;
      const keys = "Ctrl+P Task Panel · Ctrl+N/B Switch · Alt+1..9 Jump · / Cmds · @ Agent · PgUp/Dn Scroll · Ctrl+C Exit";
      return [truncateToWidth(`${ansi.cyan(targetHint)}  ${ansi.dim(keys)}`, width)];
    }
  };

  // ---- Global Task Panel Overlay (Ctrl+P / /panel) ----
  const openTaskPanel = () => {
    if (panelOverlay) {
      panelOverlay.hide();
      panelOverlay = null;
      tui.setFocus(editor);
      tui.requestRender();
      return;
    }

    const agents = orchestrator.listAgents("human");
    const items: SelectItem[] = [
      {
        value: "global",
        label: "0 · Global Feed (Root SuperAgent)",
        description: "Unified Outbox, approvals & cross-team events"
      },
      ...agents.map((a, idx) => {
        const wt = a.workspace?.branch ? ` [${a.workspace.branch}]` : "";
        const unread = unreadCounts.get(a.id) ? ` *${unreadCounts.get(a.id)} new` : "";
        return {
          value: a.id,
          label: `${idx + 1} · ${a.id} (${a.name}) <${a.status}>${unread}`,
          description: `${a.taskSummary.slice(0, 60)}${wt}`
        };
      })
    ];

    const list = new SelectList(items, 12, SELECT_THEME);
    const activeIdx = items.findIndex((i) => i.value === activeWindow);
    if (activeIdx >= 0) list.setSelectedIndex(activeIdx);

    const closePanel = () => {
      if (panelOverlay) {
        panelOverlay.hide();
        panelOverlay = null;
      }
      tui.setFocus(editor);
      tui.requestRender();
    };

    list.onSelect = (item) => {
      closePanel();
      switchWindow(item.value);
    };
    list.onCancel = () => {
      closePanel();
    };

    const panelBox: Component = {
      invalidate() {
        list.invalidate();
      },
      handleInput(data: string) {
        if (matchesKey(data, Key.ctrl("p")) || matchesKey(data, Key.escape)) {
          closePanel();
          return;
        }
        list.handleInput(data);
        tui.requestRender();
      },
      render(width: number): string[] {
        const innerWidth = Math.max(20, width - 4);
        const title = ansi.bold(ansi.cyan(" Global Task Panel — Switch Window (Enter select · Esc close) "));
        const borderTop = ansi.cyan(`┌${"─".repeat(Math.max(1, width - 2))}┐`);
        const borderBot = ansi.cyan(`└${"─".repeat(Math.max(1, width - 2))}┘`);
        const rows = [
          borderTop,
          `${ansi.cyan("│")} ${truncateToWidth(title, innerWidth).padEnd(innerWidth)} ${ansi.cyan("│")}`,
          `${ansi.cyan("│")}${ansi.dim("─".repeat(Math.max(1, width - 2)))}${ansi.cyan("│")}`,
          ...list.render(innerWidth).map((l) => `${ansi.cyan("│")} ${truncateToWidth(l, innerWidth)} ${ansi.cyan("│")}`),
          borderBot
        ];
        return rows.map((r) => truncateToWidth(r, width));
      }
    };

    panelOverlay = tui.showOverlay(panelBox, {
      anchor: "center",
      width: "82%",
      maxHeight: "75%"
    });
    tui.setFocus(panelBox);
    tui.requestRender();
  };

  // ---- Submit Handler ----
  editor.onSubmit = async (rawText: string) => {
    const line = rawText.trim();
    if (!line) return;
    editor.addToHistory(line);

    if (line.startsWith("/")) {
      const res = await executeSlashCommand(orchestrator, line);
      if (res.output) {
        appendLines(activeWindow, `${ansi.dim(`> ${line}`)}\n${res.output}`);
      }
      if (res.action === "exit") {
        await shutdown();
      } else if (res.action === "open_panel") {
        openTaskPanel();
      } else if (res.action === "clear") {
        windowBuffers.set(activeWindow, []);
        streamingLine.delete(activeWindow);
        transcriptView.invalidate();
        tui.requestRender();
      } else if (res.action && typeof res.action === "object" && res.action.type === "focus") {
        switchWindow(res.action.target);
      }
      return;
    }

    // Normal message or @agent_id jumping instruction
    const effectiveInput =
      activeWindow !== "global" && !line.startsWith("@") ? `@${activeWindow} ${line}` : line;
    const routed = await orchestrator.handleHumanInput(effectiveInput);
    const userMsg = `${ansi.bold(ansi.green("you"))} ${ansi.dim(`→ [${routed.routedTo}]`)}: ${line}`;
    appendLines(activeWindow, userMsg);
    if (activeWindow !== routed.routedTo && routed.routedTo !== "root") {
      appendLines(routed.routedTo, userMsg);
    }
    headerBar.invalidate();
    tui.requestRender();
  };

  const shutdown = async () => {
    tui.stop();
    await options.onShutdown();
    process.exit(0);
  };

  // ---- Global Keyboard Shortcuts ----
  tui.addInputListener((data: string) => {
    if (matchesKey(data, Key.ctrl("p"))) {
      openTaskPanel();
      return { consume: true };
    }
    if (!panelOverlay && matchesKey(data, Key.ctrl("n"))) {
      cycleWindow(1);
      return { consume: true };
    }
    if (!panelOverlay && matchesKey(data, Key.ctrl("b"))) {
      cycleWindow(-1);
      return { consume: true };
    }
    if (!panelOverlay) {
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
    editor,
    footerBar
  ]);
  tui.setLayoutRoot(rootLayout);
  tui.setFocus(editor);

  return {
    onOutbox(msg: OutboxMessage) {
      const color =
        msg.level === "error"
          ? ansi.red
          : msg.level === "attention"
            ? ansi.yellow
            : msg.level === "ready" || msg.level === "milestone"
              ? ansi.green
              : ansi.cyan;
      const formatted = `${color(`[${msg.level.toUpperCase()}] ${msg.title}`)} ${ansi.dim(`(${msg.agentId})`)}\n${msg.body}`;
      appendLines("global", formatted);
      if (msg.agentId && msg.agentId !== "global") {
        // Flush any streaming buffer for this agent before appending final outbox message
        const pending = streamingLine.get(msg.agentId);
        if (pending) {
          streamingLine.delete(msg.agentId);
          appendLines(msg.agentId, pending);
        }
        appendLines(msg.agentId, formatted);
      }
    },

    onAgentTextDelta(agentId: string, delta: string) {
      const prev = streamingLine.get(agentId) ?? "";
      const combined = prev + delta;
      const parts = combined.split(/\r?\n/);
      if (parts.length > 1) {
        const completed = parts.slice(0, -1).join("\n");
        appendLines(agentId, completed);
        streamingLine.set(agentId, parts[parts.length - 1]);
      } else {
        streamingLine.set(agentId, combined);
      }
      if (activeWindow === agentId) {
        transcriptView.invalidate();
        tui.requestRender();
      }
    },

    onAgentToolActivity(agentId: string, toolName: string, phase: "start" | "end") {
      if (phase === "start") {
        const line = ansi.dim(`  · [${agentId}] tool: ${toolName}`);
        appendLines("global", line);
        appendLines(agentId, line);
      }
    },

    async start() {
      appendLines(
        "global",
        `${ansi.bold(ansi.cyan("pi-superagent"))} ready (stateDir=${options.stateDir})\n` +
          ansi.dim("Type any task, / for command autocomplete, @ for agent steering, Ctrl+P for Global Task Panel.")
      );
      tui.start();
      // Periodic header refresh so agent status badges stay fresh
      const refresh = setInterval(() => {
        headerBar.invalidate();
        footerBar.invalidate();
        tui.requestRender();
      }, 1000);
      refresh.unref();
    }
  };
}
