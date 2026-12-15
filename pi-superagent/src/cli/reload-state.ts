import fs from "node:fs";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { OutboxMessage } from "../core/model.js";
import type { SuperAgentStore } from "../store/sqlite.js";
import { writeSessionJson } from "./session-manager.js";

export const RELOAD_SNAPSHOT_KV_KEY = "tuiReloadSnapshot";
export const MAX_RELOAD_ENTRIES_PER_WINDOW = 200;

export interface ToolTranscriptEntry {
  kind: "tool";
  agentId: string;
  toolCallId: string;
  toolName: string;
  args?: unknown;
  argsSummary: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  partialOutput?: string;
  outputPreview?: string;
  details?: unknown;
}

export type TranscriptEntry =
  | { kind: "user"; target: string; text: string }
  | { kind: "prompt"; agentId: string; source: "human" | "parent" | "system" | "timer" | "agent"; text: string }
  | { kind: "thinking"; agentId: string; text: string }
  | { kind: "assistant"; agentId: string; text: string; markdown: Markdown }
  | { kind: "error"; agentId: string; message: string }
  | { kind: "outbox"; level: OutboxMessage["level"]; title: string; agentId: string; body: string; markdown: Markdown }
  | ToolTranscriptEntry
  | { kind: "command"; command: string; output: string }
  | { kind: "system"; text: string };

export type SerializedTranscriptEntry =
  | { kind: "user"; target: string; text: string }
  | { kind: "prompt"; agentId: string; source: "human" | "parent" | "system" | "timer" | "agent"; text: string }
  | { kind: "thinking"; agentId: string; text: string }
  | { kind: "assistant"; agentId: string; text: string }
  | { kind: "error"; agentId: string; message: string }
  | { kind: "outbox"; level: OutboxMessage["level"]; title: string; agentId: string; body: string }
  | ToolTranscriptEntry
  | { kind: "command"; command: string; output: string }
  | { kind: "system"; text: string };

export interface TuiReloadSnapshot {
  version: 1;
  savedAt: string;
  activeWindow: string;
  toolsExpanded: boolean;
  inputHistory?: string[];
  unreadCounts: Record<string, number>;
  windows: Record<string, SerializedTranscriptEntry[]>;
}

/**
 * Strip non-serializable Markdown instances from a TranscriptEntry.
 */
export function serializeTranscriptEntry(entry: TranscriptEntry): SerializedTranscriptEntry {
  if (entry.kind === "assistant") {
    return {
      kind: "assistant",
      agentId: entry.agentId,
      text: entry.text
    };
  }
  if (entry.kind === "outbox") {
    return {
      kind: "outbox",
      level: entry.level,
      title: entry.title,
      agentId: entry.agentId,
      body: entry.body
    };
  }
  if (entry.kind === "tool") {
    return {
      kind: "tool",
      agentId: entry.agentId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      args: entry.args,
      argsSummary: entry.argsSummary,
      status: entry.status,
      durationMs: entry.durationMs,
      partialOutput: entry.partialOutput,
      outputPreview: entry.outputPreview,
      details: entry.details
    };
  }
  return { ...entry };
}

/**
 * Re-hydrate a SerializedTranscriptEntry back into a live TranscriptEntry (re-creating Markdown instances).
 */
export function deserializeTranscriptEntry(
  entry: SerializedTranscriptEntry,
  mdTheme: MarkdownTheme
): TranscriptEntry {
  if (entry.kind === "assistant") {
    return {
      kind: "assistant",
      agentId: entry.agentId,
      text: entry.text,
      markdown: new Markdown(entry.text, 0, 0, mdTheme)
    };
  }
  if (entry.kind === "outbox") {
    return {
      kind: "outbox",
      level: entry.level,
      title: entry.title,
      agentId: entry.agentId,
      body: entry.body,
      markdown: new Markdown(entry.body, 0, 0, mdTheme)
    };
  }
  if (entry.kind === "tool") {
    return { ...entry };
  }
  return { ...entry };
}

/**
 * Build a versioned reload snapshot from live TUI maps, capping each window at MAX_RELOAD_ENTRIES_PER_WINDOW.
 */
export function buildReloadSnapshot(params: {
  activeWindow: string;
  toolsExpanded: boolean;
  unreadCounts: ReadonlyMap<string, number>;
  windowEntries: ReadonlyMap<string, readonly TranscriptEntry[]>;
  inputHistory?: readonly string[];
  maxEntriesPerWindow?: number;
}): TuiReloadSnapshot {
  const cap = params.maxEntriesPerWindow ?? MAX_RELOAD_ENTRIES_PER_WINDOW;
  const unreadCounts: Record<string, number> = {};
  for (const [winId, count] of params.unreadCounts.entries()) {
    if (count > 0) unreadCounts[winId] = count;
  }

  const windows: Record<string, SerializedTranscriptEntry[]> = {};
  for (const [winId, list] of params.windowEntries.entries()) {
    const sliced = list.length > cap ? list.slice(-cap) : list;
    windows[winId] = sliced.map(serializeTranscriptEntry);
  }

  return {
    version: 1,
    savedAt: new Date().toISOString(),
    activeWindow: params.activeWindow,
    toolsExpanded: params.toolsExpanded,
    inputHistory: params.inputHistory?.slice(),
    unreadCounts,
    windows
  };
}

/**
 * Persist a reload snapshot into SuperAgentStore's KV table.
 */
export function saveReloadSnapshot(store: SuperAgentStore, snapshot: TuiReloadSnapshot): void {
  store.setKv(RELOAD_SNAPSHOT_KV_KEY, snapshot);
}

/**
 * Read and immediately delete the saved reload snapshot from KV (one-shot restore on /reload).
 */
export function consumeReloadSnapshot(store: SuperAgentStore): TuiReloadSnapshot | undefined {
  const raw = store.getKv<unknown>(RELOAD_SNAPSHOT_KV_KEY);
  if (!raw) return undefined;
  store.deleteKv(RELOAD_SNAPSHOT_KV_KEY);
  return parseSnapshot(raw);
}

/** Session snapshots survive every successful restore. Legacy SQLite snapshots migrate once. */
export function restoreSessionSnapshot(store: SuperAgentStore, file: string): TuiReloadSnapshot | undefined {
  try {
    const snapshot = parseSnapshot(JSON.parse(fs.readFileSync(file, "utf8")));
    if (snapshot) return snapshot;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const legacy = parseSnapshot(store.getKv<unknown>(RELOAD_SNAPSHOT_KV_KEY));
  if (legacy) {
    saveSessionSnapshot(file, legacy);
    store.deleteKv(RELOAD_SNAPSHOT_KV_KEY);
  }
  return legacy;
}

export function saveSessionSnapshot(file: string, snapshot: TuiReloadSnapshot): void {
  writeSessionJson(file, snapshot);
}

function parseSnapshot(raw: unknown): TuiReloadSnapshot | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Partial<TuiReloadSnapshot>;
  if (obj.version !== 1 || typeof obj.activeWindow !== "string" || typeof obj.windows !== "object" || !obj.windows) {
    return undefined;
  }
  return {
    version: 1,
    savedAt: typeof obj.savedAt === "string" ? obj.savedAt : new Date().toISOString(),
    activeWindow: obj.activeWindow,
    toolsExpanded: Boolean(obj.toolsExpanded),
    inputHistory: Array.isArray(obj.inputHistory) ? obj.inputHistory.filter((line) => typeof line === "string") : undefined,
    unreadCounts: obj.unreadCounts && typeof obj.unreadCounts === "object" ? obj.unreadCounts : {},
    windows: obj.windows
  };
}
