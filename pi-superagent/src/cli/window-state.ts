import { isAgentActive, type AgentNode, type AgentStatus } from "../core/model.js";

const ansiColor = {
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  boldGreen: (s: string) => `\x1b[1m\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  boldYellow: (s: string) => `\x1b[1m\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  boldRed: (s: string) => `\x1b[1m\x1b[31m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`
};

const STATUS_PRIORITY: Record<AgentStatus, number> = {
  running: 0,
  waiting_approval: 1,
  queued: 2,
  idle: 3,
  paused: 4,
  completed: 5,
  failed: 6,
  stopped: 7
};

/**
 * Returns the display priority rank for an agent status (lower = higher priority).
 * Order: running -> waiting_approval -> queued -> idle -> paused -> completed -> failed -> stopped.
 */
export function getStatusPriority(status: AgentStatus): number {
  return STATUS_PRIORITY[status] ?? 99;
}

/**
 * Sorts agents for the Ctrl+P Global Task Panel & tab bar:
 * pins `rootId` at top, then sorts by status priority:
 * running -> waiting_approval -> queued -> idle -> paused -> completed -> failed -> stopped.
 */
export function sortAgentsByPriority(agents: readonly AgentNode[], rootId = "root"): AgentNode[] {
  return [...agents].sort((a, b) => {
    if (a.id === rootId && b.id !== rootId) return -1;
    if (b.id === rootId && a.id !== rootId) return 1;
    return getStatusPriority(a.status) - getStatusPriority(b.status);
  });
}

/**
 * Formats a clear color-coded status badge for the Ctrl+P Global Task Panel.
 * Includes the active tool name when running a tool (e.g. `● RUNNING(bash)`).
 */
export function formatStatusBadge(
  status: AgentStatus,
  options?: { activeToolName?: string; color?: boolean }
): string {
  const color = options?.color ?? true;
  const toolSuffix = options?.activeToolName ? `(${options.activeToolName})` : "";
  switch (status) {
    case "running": {
      const text = `● RUNNING${toolSuffix}`;
      return color ? ansiColor.boldGreen(text) : text;
    }
    case "waiting_approval": {
      const text = "▲ WAITING";
      return color ? ansiColor.boldYellow(text) : text;
    }
    case "idle": {
      const text = "○ IDLE";
      return color ? ansiColor.cyan(text) : text;
    }
    case "queued": {
      const text = "○ QUEUED";
      return color ? ansiColor.cyan(text) : text;
    }
    case "paused": {
      const text = "⏸ PAUSED";
      return color ? ansiColor.yellow(text) : text;
    }
    case "completed": {
      const text = "✓ READY";
      return color ? ansiColor.green(text) : text;
    }
    case "failed": {
      const text = "✗ FAILED";
      return color ? ansiColor.boldRed(text) : text;
    }
    case "stopped": {
      const text = "■ STOPPED";
      return color ? ansiColor.dim(text) : text;
    }
  }
}

/**
 * Formats a compact status dot for top tabs.
 */
export function formatTabStatusDot(status: AgentStatus, options?: { color?: boolean }): string {
  const color = options?.color ?? true;
  switch (status) {
    case "running":
      return color ? ansiColor.green("●") : "●";
    case "waiting_approval":
      return color ? ansiColor.yellow("▲") : "▲";
    case "idle":
      return color ? ansiColor.cyan("○") : "○";
    case "queued":
      return color ? ansiColor.dim("○") : "○";
    case "paused":
      return color ? ansiColor.yellow("⏸") : "⏸";
    case "completed":
      return color ? ansiColor.green("✓") : "✓";
    case "failed":
      return color ? ansiColor.red("✗") : "✗";
    case "stopped":
      return color ? ansiColor.dim("■") : "■";
  }
}

export interface TaskPanelSummary {
  running: number;
  idle: number;
  waiting: number;
  paused: number;
  done: number;
  total: number;
}

/**
 * Computes summary counts for the Ctrl+P Global Task Panel header.
 */
export function summarizeTaskCounts(
  allAgents: readonly AgentNode[],
  visibleAgents?: readonly AgentNode[]
): TaskPanelSummary {
  let running = 0;
  let idle = 0;
  let waiting = 0;
  let paused = 0;
  let terminal = 0;

  for (const a of allAgents) {
    switch (a.status) {
      case "running":
        running++;
        break;
      case "waiting_approval":
        waiting++;
        break;
      case "idle":
      case "queued":
        idle++;
        break;
      case "paused":
        paused++;
        break;
      case "completed":
      case "failed":
      case "stopped":
        terminal++;
        break;
    }
  }

  const done = visibleAgents ? Math.max(0, allAgents.length - visibleAgents.length) : terminal;
  return {
    running,
    idle,
    waiting,
    paused,
    done,
    total: allAgents.length
  };
}

/**
 * Formats the Ctrl+P Global Task Panel summary header line, e.g.:
 * `Tasks: 2 running · 1 idle · 0 waiting · (+3 done, /prune)`
 */
export function formatTaskPanelHeader(
  allAgents: readonly AgentNode[],
  visibleAgents?: readonly AgentNode[]
): string {
  const counts = summarizeTaskCounts(allAgents, visibleAgents);
  const parts = [
    `${counts.running} running`,
    `${counts.idle} idle`,
    `${counts.waiting} waiting`
  ];
  if (counts.paused > 0) {
    parts.push(`${counts.paused} paused`);
  }
  if (counts.done > 0) {
    parts.push(`(+${counts.done} done, /prune)`);
  }
  return `Tasks: ${parts.join(" · ")}`;
}

/**
 * Agents shown in the TUI tab bar / window switcher: only live (non-terminal) agents,
 * plus root and the currently focused window even if it happens to be terminal.
 * Completed / stopped / failed agents do not occupy tab slots.
 */
export function selectTabAgents(agents: AgentNode[], activeWindow: string, rootId = "root"): AgentNode[] {
  return agents.filter((a) => a.id === rootId || a.id === activeWindow || isAgentActive(a.status));
}

/** Per-window TUI state maps keyed by window id ("global" or agent id). */
export interface WindowStateMaps {
  windowEntries: Map<string, unknown>;
  toolEntryIndex: Map<string, unknown>;
  hydratedWindows: Set<string>;
  streamingState: Map<string, unknown>;
  streamingThinking?: Map<string, unknown>;
  activeTools: Map<string, unknown>;
  unreadCounts: Map<string, number>;
}

/**
 * Drop per-window state for agents that no longer exist (e.g. pruned).
 * Returns the ids removed and the (possibly reset to "global") active window.
 */
export function pruneWindowState(
  maps: WindowStateMaps,
  liveAgentIds: Set<string>,
  activeWindow: string
): { removed: string[]; activeWindow: string } {
  const keys = new Set<string>([
    ...maps.windowEntries.keys(),
    ...maps.toolEntryIndex.keys(),
    ...maps.hydratedWindows,
    ...maps.streamingState.keys(),
    ...(maps.streamingThinking?.keys() ?? []),
    ...maps.activeTools.keys(),
    ...maps.unreadCounts.keys()
  ]);
  const removed: string[] = [];
  for (const id of keys) {
    if (id === "global" || liveAgentIds.has(id)) continue;
    maps.windowEntries.delete(id);
    maps.toolEntryIndex.delete(id);
    maps.hydratedWindows.delete(id);
    maps.streamingState.delete(id);
    maps.streamingThinking?.delete(id);
    maps.activeTools.delete(id);
    maps.unreadCounts.delete(id);
    removed.push(id);
  }
  const nextActive = activeWindow !== "global" && !liveAgentIds.has(activeWindow) ? "global" : activeWindow;
  return { removed, activeWindow: nextActive };
}
