import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeId, nowIso } from "../core/ids.js";
import type {
  AgentUsageRow,
  ModelUsageRow,
  SuperAgentStore,
  UsageAggregate,
  UsageRecord
} from "../store/sqlite.js";

export interface ModelPricingTier {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** USD per 1,000,000 tokens. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: ModelPricingTier[];
}

export interface RawUsageCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

export interface RawUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: RawUsageCost;
}

export interface CalculatedCost {
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  totalCost: number;
}

export type PricingLookup = (provider: string, model: string) => ModelPricing | undefined;

export interface RealtimeUsageInput {
  agentId: string;
  provider?: string;
  model?: string;
  usage: RawUsage;
  timestamp?: string | number;
  messageId?: string;
  sessionFile?: string;
}

export interface SyncSessionResult {
  imported: number;
  scannedFiles: number;
  sessionIds: Set<string>;
}

export interface SyncPiSuiteResult {
  imported: number;
  skipped: boolean;
}

export interface SyncAllResult {
  sessionImported: number;
  piSuiteImported: number;
  totalImported: number;
  scannedFiles: number;
}

/**
 * Fallback pricing (USD per 1M tokens) for the 5 AMD Gateway models.
 * Reflects AMD Gateway /Unified/v1/models live pricing (and Pi catalog tiers where applicable).
 */
export const FALLBACK_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  "gpt-6.2-astra": {
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10
  },
  "gemini-4-neon": {
    input: 3,
    output: 15,
    cacheRead: 0.15,
    cacheWrite: 0
  },
  "gpt-6.2-sol": {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [
      {
        inputTokensAbove: 272000,
        input: 4,
        output: 15,
        cacheRead: 0.2,
        cacheWrite: 5
      }
    ]
  },
  "deepseek-v4.1-flash": {
    input: 0.255,
    output: 1.02,
    cacheRead: 0.00544,
    cacheWrite: 0
  },
  "kimi-k3.1-pro": {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2
  }
};

export const DEFAULT_PI_SUITE_USAGE_DB = path.join(
  os.homedir(),
  ".pi",
  "agent",
  "agent-suite",
  "usage",
  "data",
  "usage.sqlite"
);

function nonNegInt(n: unknown): number {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function nonNegFloat(n: unknown): number {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Calculate USD costs from token counts and per-1M pricing, including tiered long-context rates.
 */
export function calculateUsageCost(usage: RawUsage, pricing: ModelPricing | undefined): CalculatedCost {
  if (!pricing) {
    return {
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      totalCost: 0
    };
  }

  const input = nonNegInt(usage.input);
  const output = nonNegInt(usage.output);
  const cacheRead = nonNegInt(usage.cacheRead);
  const cacheWrite = nonNegInt(usage.cacheWrite);
  const totalInput = input + cacheRead + cacheWrite;

  let rates: Omit<ModelPricing, "tiers"> = pricing;
  let matchedThreshold = -1;
  for (const tier of pricing.tiers ?? []) {
    if (totalInput > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
      rates = tier;
      matchedThreshold = tier.inputTokensAbove;
    }
  }

  const inputCost = (input / 1_000_000) * rates.input;
  const outputCost = (output / 1_000_000) * rates.output;
  const cacheReadCost = (cacheRead / 1_000_000) * rates.cacheRead;
  const cacheWriteCost = (cacheWrite / 1_000_000) * rates.cacheWrite;
  const totalCost = inputCost + outputCost + cacheReadCost + cacheWriteCost;

  return {
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWriteCost,
    totalCost
  };
}

/**
 * Resolve cost for a usage payload:
 * 1) Use usage.cost directly if usage.cost.total > 0
 * 2) Otherwise look up pricing via pricingLookup(provider, model) and calculate.
 */
export function resolveUsageCost(
  usage: RawUsage,
  provider: string,
  model: string,
  pricingLookup: PricingLookup
): CalculatedCost {
  const existingTotal = nonNegFloat(usage.cost?.total);
  if (existingTotal > 0) {
    const inputCost = nonNegFloat(usage.cost?.input);
    const outputCost = nonNegFloat(usage.cost?.output);
    const cacheReadCost = nonNegFloat(usage.cost?.cacheRead);
    const cacheWriteCost = nonNegFloat(usage.cost?.cacheWrite);
    return {
      inputCost,
      outputCost,
      cacheReadCost,
      cacheWriteCost,
      totalCost: existingTotal
    };
  }
  const pricing = pricingLookup(provider, model);
  return calculateUsageCost(usage, pricing);
}

/**
 * Fallback-only synchronous pricing lookup (checks FALLBACK_MODEL_PRICING by case-insensitive model id).
 */
export function fallbackPricingLookup(_provider: string, model: string): ModelPricing | undefined {
  const key = model.trim().toLowerCase();
  if (!key) return undefined;
  return FALLBACK_MODEL_PRICING[key];
}

/**
 * Build a PricingLookup backed by Pi Runtime's ModelRuntime (models.json + built-in catalog)
 * with fallback to FALLBACK_MODEL_PRICING.
 */
export async function createPiPricingLookup(): Promise<PricingLookup> {
  const exactMap = new Map<string, ModelPricing>();
  const byIdMap = new Map<string, ModelPricing>();

  try {
    const runtime = await ModelRuntime.create();
    const registry = new ModelRegistry(runtime);
    const allModels = registry.getAll();
    for (const m of allModels) {
      const c = (m as { cost?: ModelPricing }).cost;
      if (!c) continue;
      const hasRate = c.input > 0 || c.output > 0 || c.cacheRead > 0 || c.cacheWrite > 0;
      if (!hasRate) continue;
      const pricing: ModelPricing = {
        input: c.input,
        output: c.output,
        cacheRead: c.cacheRead,
        cacheWrite: c.cacheWrite,
        tiers: c.tiers
      };
      exactMap.set(`${m.provider.toLowerCase()}/${m.id.toLowerCase()}`, pricing);
      const idKey = m.id.toLowerCase();
      if (!byIdMap.has(idKey)) {
        byIdMap.set(idKey, pricing);
      }
    }
  } catch {
    // Gracefully fall back to built-in pricing map if Pi runtime cannot be initialized
  }

  return (provider: string, model: string): ModelPricing | undefined => {
    const p = provider.trim().toLowerCase();
    const id = model.trim().toLowerCase();
    if (!id) return undefined;
    if (p) {
      const exact = exactMap.get(`${p}/${id}`);
      if (exact) return exact;
    }
    const byId = byIdMap.get(id);
    if (byId) return byId;
    return FALLBACK_MODEL_PRICING[id];
  };
}

export function normalizeIsoTimestamp(ts?: string | number): string {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return new Date(ts).toISOString();
  }
  if (typeof ts === "string" && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return nowIso();
}

export function utcDayFromIso(iso: string): string {
  return iso.slice(0, 10);
}

export function utcMonthFromIso(iso: string): string {
  return iso.slice(0, 7);
}

export function todayUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

export function currentUtcMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export function buildUsageRecord(params: {
  dedupeKey: string;
  timestamp: string;
  agentId: string;
  agentName: string;
  parentId: string | null;
  rootId: string;
  source: string;
  provider: string;
  model: string;
  usage: RawUsage;
  sessionFile: string | null;
  pricingLookup: PricingLookup;
}): UsageRecord | null {
  const inputTokens = nonNegInt(params.usage.input);
  const outputTokens = nonNegInt(params.usage.output);
  const cacheReadTokens = nonNegInt(params.usage.cacheRead);
  const cacheWriteTokens = nonNegInt(params.usage.cacheWrite);
  const reasoningTokens = nonNegInt(params.usage.reasoning);
  const computedTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = nonNegInt(params.usage.totalTokens) || computedTotal;

  // Skip empty/zero-token assistant stubs (e.g. aborted before response)
  if (totalTokens === 0 && computedTotal === 0 && nonNegFloat(params.usage.cost?.total) === 0) {
    return null;
  }

  const provider = params.provider.trim() || "unknown";
  const model = params.model.trim() || "unknown";
  const modelSpec = `${provider}/${model}`;
  const cost = resolveUsageCost(params.usage, provider, model, params.pricingLookup);
  const iso = normalizeIsoTimestamp(params.timestamp);

  return {
    id: makeId("usg"),
    dedupeKey: params.dedupeKey,
    timestamp: iso,
    day: utcDayFromIso(iso),
    month: utcMonthFromIso(iso),
    agentId: params.agentId,
    agentName: params.agentName || params.agentId,
    parentId: params.parentId,
    rootId: params.rootId || "root",
    source: params.source,
    provider,
    model,
    modelSpec,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    inputCost: cost.inputCost,
    outputCost: cost.outputCost,
    cacheReadCost: cost.cacheReadCost,
    cacheWriteCost: cost.cacheWriteCost,
    totalCost: cost.totalCost,
    sessionFile: params.sessionFile
  };
}

/**
 * Scan `<stateDir>/sessions/<agentId>/*.jsonl` and idempotently import assistant usage records.
 */
export function syncSessionFiles(
  stateDir: string,
  store: SuperAgentStore,
  pricingLookup: PricingLookup
): SyncSessionResult {
  const sessionsRoot = path.join(stateDir, "sessions");
  const sessionIds = new Set<string>();
  let imported = 0;
  let scannedFiles = 0;

  if (!fs.existsSync(sessionsRoot)) {
    return { imported, scannedFiles, sessionIds };
  }

  let agentDirs: fs.Dirent[];
  try {
    agentDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return { imported, scannedFiles, sessionIds };
  }

  for (const dirent of agentDirs) {
    if (!dirent.isDirectory()) continue;
    const agentId = dirent.name;
    const agentDirPath = path.join(sessionsRoot, agentId);
    const agentNode = store.getAgent(agentId);
    const agentName = agentNode?.name ?? agentId;
    const parentId = agentNode?.parentId ?? (agentId === "root" ? null : "root");
    const rootId = agentNode?.rootId ?? "root";

    let files: string[];
    try {
      files = fs.readdirSync(agentDirPath).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const fileName of files) {
      const fullPath = path.join(agentDirPath, fileName);
      scannedFiles++;
      let raw: string;
      try {
        raw = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }

      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (entry.type === "session" && typeof entry.id === "string") {
          sessionIds.add(entry.id);
          continue;
        }

        if (entry.type !== "message") continue;
        const msg = entry.message as
          | {
              role?: string;
              provider?: string;
              model?: string;
              usage?: RawUsage;
              timestamp?: number;
            }
          | undefined;
        if (!msg || msg.role !== "assistant" || !msg.usage) continue;

        const messageId =
          typeof entry.id === "string" && entry.id.trim()
            ? entry.id.trim()
            : `line-${i}-${msg.timestamp ?? 0}`;
        const dedupeKey = `session:${fullPath}:${messageId}`;
        const ts =
          typeof entry.timestamp === "string"
            ? entry.timestamp
            : normalizeIsoTimestamp(msg.timestamp);

        const record = buildUsageRecord({
          dedupeKey,
          timestamp: ts,
          agentId,
          agentName,
          parentId,
          rootId,
          source: "session-sync",
          provider: msg.provider ?? "unknown",
          model: msg.model ?? "unknown",
          usage: msg.usage,
          sessionFile: fullPath,
          pricingLookup
        });
        if (record && store.recordUsage(record)) {
          imported++;
        }
      }
    }
  }

  return { imported, scannedFiles, sessionIds };
}

/**
 * Import subagent usage (e.g. Extractor, Analyst, subagent-query) from pi-agent-suite's
 * read-only SQLite usage database, avoiding double-counting sessions already in stateDir/sessions/.
 */
export function syncPiSuiteSubagentUsage(
  store: SuperAgentStore,
  pricingLookup: PricingLookup,
  options?: { dbPath?: string; knownSessionIds?: ReadonlySet<string> }
): SyncPiSuiteResult {
  const dbPath = options?.dbPath ?? DEFAULT_PI_SUITE_USAGE_DB;
  if (!fs.existsSync(dbPath)) {
    return { imported: 0, skipped: true };
  }

  let db: DatabaseSync | undefined;
  let imported = 0;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `
      SELECT
        event_id, timestamp_ms, session_id, root_session_id,
        agent_id, source, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost
      FROM usage_events
      WHERE (agent_id != char(0) AND agent_id != '') OR source != 'agent-turn'
      ORDER BY timestamp_ms ASC
    `
      )
      .all() as Array<{
      event_id: string;
      timestamp_ms: number;
      session_id: string;
      root_session_id: string;
      agent_id: string;
      source: string;
      provider: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      cost: number;
    }>;

    const known = options?.knownSessionIds;
    for (const row of rows) {
      if (known && known.has(row.session_id)) {
        continue;
      }
      const cleanAgent = row.agent_id.replace(/\0/g, "").trim();
      const label = cleanAgent || row.source || "subagent";
      const agentId = `pi-subagent:${label}`;
      const record = buildUsageRecord({
        dedupeKey: `pi-suite:${row.event_id}`,
        timestamp: normalizeIsoTimestamp(row.timestamp_ms),
        agentId,
        agentName: label,
        parentId: "root",
        rootId: "root",
        source: "pi-subagent",
        provider: row.provider || "unknown",
        model: row.model || "unknown",
        usage: {
          input: row.input_tokens,
          output: row.output_tokens,
          cacheRead: row.cache_read_tokens,
          cacheWrite: row.cache_write_tokens,
          totalTokens:
            row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_write_tokens,
          cost: row.cost > 0 ? { total: row.cost } : undefined
        },
        sessionFile: null,
        pricingLookup
      });
      if (record && store.recordUsage(record)) {
        imported++;
      }
    }

    return { imported, skipped: false };
  } catch {
    return { imported, skipped: true };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

// ---- Formatting Helpers ----

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0.00";
  if (n < 0.001) return `$${n.toFixed(4)}`;
  if (n < 0.1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

export function calcCacheHitRate(agg: Pick<UsageAggregate, "inputTokens" | "cacheReadTokens">): number {
  const denom = agg.inputTokens + agg.cacheReadTokens;
  if (denom <= 0) return 0;
  return (agg.cacheReadTokens / denom) * 100;
}

export function formatFooterSpend(summary: UsageAggregate): string {
  if (summary.calls === 0 && summary.totalTokens === 0) {
    return "Today: $0.00";
  }
  return `Today: ${formatUsd(summary.totalCost)} · ${formatTokens(summary.totalTokens)} tok`;
}

function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function padLeft(s: string, width: number): string {
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

function formatSummaryBlock(summary: UsageAggregate): string[] {
  const cachePct = calcCacheHitRate(summary).toFixed(1);
  const avgTok = summary.calls > 0 ? Math.round(summary.totalTokens / summary.calls) : 0;
  return [
    `  Cost:    ${formatUsd(summary.totalCost)} (in ${formatUsd(summary.inputCost)} · out ${formatUsd(summary.outputCost)} · cacheR ${formatUsd(summary.cacheReadCost)} · cacheW ${formatUsd(summary.cacheWriteCost)})`,
    `  Tokens:  ${formatTokens(summary.totalTokens)} total (in ${formatTokens(summary.inputTokens)} · out ${formatTokens(summary.outputTokens)} · cacheR ${formatTokens(summary.cacheReadTokens)} · cacheW ${formatTokens(summary.cacheWriteTokens)})`,
    `  Calls:   ${summary.calls} · Avg: ${formatTokens(avgTok)} tok/call · Cache hit: ${cachePct}%`
  ];
}

function formatModelBreakdownLines(rows: ModelUsageRow[], totalCost: number): string[] {
  if (rows.length === 0) return ["  (no model usage)"];
  const lines = [
    `  ${padRight("Model", 28)} ${padLeft("Calls", 6)} ${padLeft("Tokens", 9)} ${padLeft("Cache%", 7)} ${padLeft("Cost", 9)} ${padLeft("Share", 6)}`
  ];
  for (const r of rows) {
    const share = totalCost > 0 ? `${((r.totalCost / totalCost) * 100).toFixed(0)}%` : "0%";
    const cachePct = `${calcCacheHitRate(r).toFixed(0)}%`;
    lines.push(
      `  ${padRight(r.modelSpec.slice(0, 28), 28)} ${padLeft(String(r.calls), 6)} ${padLeft(formatTokens(r.totalTokens), 9)} ${padLeft(cachePct, 7)} ${padLeft(formatUsd(r.totalCost), 9)} ${padLeft(share, 6)}`
    );
  }
  return lines;
}

function formatAgentBreakdownLines(rows: AgentUsageRow[], totalCost: number): string[] {
  if (rows.length === 0) return ["  (no agent usage)"];
  const lines = [
    `  ${padRight("Agent", 26)} ${padLeft("Calls", 5)} ${padLeft("In", 7)} ${padLeft("Out", 7)} ${padLeft("CacheR", 7)} ${padLeft("Cache%", 6)} ${padLeft("Avg/C", 7)} ${padLeft("Cost", 8)} ${padLeft("Share", 5)}`
  ];
  for (const r of rows) {
    const label =
      r.agentName && r.agentName !== r.agentId && !r.agentId.startsWith("pi-subagent:")
        ? `${r.agentId}(${r.agentName})`.slice(0, 26)
        : r.agentId.slice(0, 26);
    const cachePct = `${calcCacheHitRate(r).toFixed(0)}%`;
    const avgTok = r.calls > 0 ? formatTokens(Math.round(r.totalTokens / r.calls)) : "0";
    const share = totalCost > 0 ? `${((r.totalCost / totalCost) * 100).toFixed(0)}%` : "0%";
    lines.push(
      `  ${padRight(label, 26)} ${padLeft(String(r.calls), 5)} ${padLeft(formatTokens(r.inputTokens), 7)} ${padLeft(formatTokens(r.outputTokens), 7)} ${padLeft(formatTokens(r.cacheReadTokens), 7)} ${padLeft(cachePct, 6)} ${padLeft(avgTok, 7)} ${padLeft(formatUsd(r.totalCost), 8)} ${padLeft(share, 5)}`
    );
  }
  return lines;
}

export function formatDailyBillingReport(store: SuperAgentStore, day = todayUtcDay()): string {
  const summary = store.getUsageSummary({ day });
  const byModel = store.listUsageByModel({ day });
  const byAgent = store.listUsageByAgent({ day });
  const recentDays = store.listDailyUsageHistory({ limit: 7 });

  const lines: string[] = [`=== Daily Billing (${day} UTC) ===`];
  if (summary.calls === 0) {
    lines.push("  No usage recorded for this day.");
  } else {
    lines.push(...formatSummaryBlock(summary));
    lines.push("", "By Model:", ...formatModelBreakdownLines(byModel, summary.totalCost));
    lines.push("", "By Agent:", ...formatAgentBreakdownLines(byAgent, summary.totalCost));
  }

  if (recentDays.length > 0) {
    lines.push("", "Recent 7-Day Trend:");
    lines.push(
      `  ${padRight("Day", 12)} ${padLeft("Calls", 6)} ${padLeft("Tokens", 10)} ${padLeft("Cache%", 7)} ${padLeft("Cost", 9)}`
    );
    for (const d of recentDays) {
      lines.push(
        `  ${padRight(d.day, 12)} ${padLeft(String(d.calls), 6)} ${padLeft(formatTokens(d.totalTokens), 10)} ${padLeft(`${calcCacheHitRate(d).toFixed(0)}%`, 7)} ${padLeft(formatUsd(d.totalCost), 9)}`
      );
    }
  }

  return lines.join("\n");
}

export function formatMonthlyBillingReport(store: SuperAgentStore, month = currentUtcMonth()): string {
  const summary = store.getUsageSummary({ month });
  const dailyInMonth = store.listDailyUsageHistory({ month, limit: 31 });
  const byModel = store.listUsageByModel({ month });
  const byAgent = store.listUsageByAgent({ month });
  const monthlyHistory = store.listMonthlyUsageHistory(12);

  const lines: string[] = [`=== Monthly Billing (${month} UTC) ===`];
  if (summary.calls === 0) {
    lines.push("  No usage recorded for this month.");
  } else {
    lines.push(...formatSummaryBlock(summary));
    if (dailyInMonth.length > 0) {
      lines.push("", `Daily Breakdown (${month}):`);
      lines.push(
        `  ${padRight("Day", 12)} ${padLeft("Calls", 6)} ${padLeft("Tokens", 10)} ${padLeft("Cache%", 7)} ${padLeft("Cost", 9)}`
      );
      for (const d of dailyInMonth) {
        lines.push(
          `  ${padRight(d.day, 12)} ${padLeft(String(d.calls), 6)} ${padLeft(formatTokens(d.totalTokens), 10)} ${padLeft(`${calcCacheHitRate(d).toFixed(0)}%`, 7)} ${padLeft(formatUsd(d.totalCost), 9)}`
        );
      }
    }
    lines.push("", "By Model:", ...formatModelBreakdownLines(byModel, summary.totalCost));
    lines.push("", "By Agent:", ...formatAgentBreakdownLines(byAgent, summary.totalCost));
  }

  if (monthlyHistory.length > 0) {
    lines.push("", "Monthly History:");
    lines.push(
      `  ${padRight("Month", 10)} ${padLeft("Calls", 6)} ${padLeft("Tokens", 10)} ${padLeft("Cache%", 7)} ${padLeft("Cost", 9)}`
    );
    for (const m of monthlyHistory) {
      lines.push(
        `  ${padRight(m.month, 10)} ${padLeft(String(m.calls), 6)} ${padLeft(formatTokens(m.totalTokens), 10)} ${padLeft(`${calcCacheHitRate(m).toFixed(0)}%`, 7)} ${padLeft(formatUsd(m.totalCost), 9)}`
      );
    }
  }

  return lines.join("\n");
}

export function formatAgentEfficiencyReport(
  store: SuperAgentStore,
  scope: "today" | "month" | "all" = "today",
  ref?: { day?: string; month?: string }
): string {
  const filter =
    scope === "today"
      ? { day: ref?.day ?? todayUtcDay() }
      : scope === "month"
        ? { month: ref?.month ?? currentUtcMonth() }
        : undefined;
  const label =
    scope === "today"
      ? `Today (${filter?.day} UTC)`
      : scope === "month"
        ? `Month (${filter?.month} UTC)`
        : "All Time";

  const summary = store.getUsageSummary(filter);
  const byAgent = store.listUsageByAgent(filter);

  const lines: string[] = [`=== Agent Token & Cost Efficiency (${label}) ===`];
  if (summary.calls === 0) {
    lines.push("  No usage recorded for this period.");
    return lines.join("\n");
  }
  lines.push(...formatSummaryBlock(summary));
  lines.push("", ...formatAgentBreakdownLines(byAgent, summary.totalCost));
  return lines.join("\n");
}

// ---- BillingService ----

export class BillingService {
  private pricingLookup: PricingLookup = fallbackPricingLookup;
  private pricingInitPromise?: Promise<void>;

  constructor(
    private readonly store: SuperAgentStore,
    private readonly stateDir: string,
    private readonly options?: {
      pricingLookup?: PricingLookup;
      piSuiteDbPath?: string;
      importPiSuiteUsage?: boolean;
    }
  ) {
    if (options?.pricingLookup) {
      this.pricingLookup = options.pricingLookup;
    }
  }

  async ensurePricingLoaded(): Promise<void> {
    if (this.options?.pricingLookup) return;
    if (!this.pricingInitPromise) {
      this.pricingInitPromise = createPiPricingLookup().then((lookup) => {
        this.pricingLookup = lookup;
      });
    }
    await this.pricingInitPromise;
  }

  recordRealtimeUsage(input: RealtimeUsageInput): UsageRecord | null {
    const agentNode = this.store.getAgent(input.agentId);
    const agentName = agentNode?.name ?? input.agentId;
    const parentId = agentNode?.parentId ?? (input.agentId === "root" ? null : "root");
    const rootId = agentNode?.rootId ?? "root";
    const iso = normalizeIsoTimestamp(input.timestamp);

    const msgId =
      input.messageId && input.messageId.trim()
        ? input.messageId.trim()
        : `rt-${Date.parse(iso)}-${nonNegInt(input.usage.input)}-${nonNegInt(input.usage.output)}`;
    const dedupeKey = input.sessionFile
      ? `session:${input.sessionFile}:${msgId}`
      : `rt:${input.agentId}:${msgId}`;

    const record = buildUsageRecord({
      dedupeKey,
      timestamp: iso,
      agentId: input.agentId,
      agentName,
      parentId,
      rootId,
      source: "realtime",
      provider: input.provider ?? "unknown",
      model: input.model ?? "unknown",
      usage: input.usage,
      sessionFile: input.sessionFile ?? null,
      pricingLookup: this.pricingLookup
    });

    if (!record) return null;
    this.store.recordUsage(record);
    return record;
  }

  async syncAll(): Promise<SyncAllResult> {
    await this.ensurePricingLoaded();
    const sessionRes = syncSessionFiles(this.stateDir, this.store, this.pricingLookup);
    const piSuiteImported = this.options?.importPiSuiteUsage === false ? 0
      : syncPiSuiteSubagentUsage(this.store, this.pricingLookup, {
        dbPath: this.options?.piSuiteDbPath,
        knownSessionIds: sessionRes.sessionIds
      }).imported;
    return {
      sessionImported: sessionRes.imported,
      piSuiteImported,
      totalImported: sessionRes.imported + piSuiteImported,
      scannedFiles: sessionRes.scannedFiles
    };
  }

  getTodaySummary(): UsageAggregate {
    return this.store.getUsageSummary({ day: todayUtcDay() });
  }

  formatDaily(day?: string): string {
    return formatDailyBillingReport(this.store, day);
  }

  formatMonthly(month?: string): string {
    return formatMonthlyBillingReport(this.store, month);
  }

  formatAgents(scope: "today" | "month" | "all" = "today"): string {
    return formatAgentEfficiencyReport(this.store, scope);
  }
}
