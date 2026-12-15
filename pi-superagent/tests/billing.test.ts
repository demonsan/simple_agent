import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  BillingService,
  calculateUsageCost,
  FALLBACK_MODEL_PRICING,
  fallbackPricingLookup,
  formatAgentEfficiencyReport,
  formatDailyBillingReport,
  formatFooterSpend,
  formatMonthlyBillingReport,
  formatTokens,
  formatUsd,
  resolveUsageCost,
  syncPiSuiteSubagentUsage,
  syncSessionFiles
} from "../src/billing/billing.js";
import { buildSlashCommands, executeSlashCommand, helpText } from "../src/cli/commands.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type {
  AgentSessionAdapter,
  CreateAdapterContext,
  SessionAdapterFactory
} from "../src/runtime/session-adapter.js";
import { SuperAgentStore } from "../src/store/sqlite.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix = "pi-superagent-billing-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Billing cost calculation", () => {
  it("calculates standard per-1M token rates accurately", () => {
    const pricing = FALLBACK_MODEL_PRICING["gemini-4-neon"];
    const cost = calculateUsageCost(
      {
        input: 500_000,
        output: 100_000,
        cacheRead: 1_000_000,
        cacheWrite: 0
      },
      pricing
    );
    expect(cost.inputCost).toBeCloseTo(1.5, 6);
    expect(cost.outputCost).toBeCloseTo(1.5, 6);
    expect(cost.cacheReadCost).toBeCloseTo(0.15, 6);
    expect(cost.cacheWriteCost).toBeCloseTo(0, 6);
    expect(cost.totalCost).toBeCloseTo(3.15, 6);
  });

  it("applies long-context pricing tiers when total input tokens exceed inputTokensAbove", () => {
    const sol = FALLBACK_MODEL_PRICING["gpt-6.2-sol"];
    // Below threshold (200k <= 272k): base rates (2 / 10 / 0.1 / 2.5)
    const below = calculateUsageCost(
      { input: 100_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000 },
      sol
    );
    expect(below.inputCost).toBeCloseTo(0.2, 6);
    expect(below.cacheReadCost).toBeCloseTo(0.01, 6);
    expect(below.outputCost).toBeCloseTo(0.1, 6);
    expect(below.totalCost).toBeCloseTo(0.31, 6);

    // Above threshold (300k > 272k): tier rates (4 / 15 / 0.2 / 5)
    const above = calculateUsageCost(
      { input: 200_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000 },
      sol
    );
    expect(above.inputCost).toBeCloseTo(0.8, 6);
    expect(above.cacheReadCost).toBeCloseTo(0.02, 6);
    expect(above.outputCost).toBeCloseTo(0.15, 6);
    expect(above.totalCost).toBeCloseTo(0.97, 6);
  });

  it("prefers provider-supplied usage.cost when total > 0, otherwise uses pricing lookup", () => {
    const provided = resolveUsageCost(
      {
        input: 10_000,
        output: 1_000,
        cost: { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.75 }
      },
      "amd",
      "gemini-4-neon",
      fallbackPricingLookup
    );
    expect(provided.totalCost).toBeCloseTo(0.75, 6);

    const computed = resolveUsageCost(
      {
        input: 100_000,
        output: 10_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      },
      "amd",
      "gemini-4-neon",
      fallbackPricingLookup
    );
    expect(computed.totalCost).toBeCloseTo(0.3 + 0.15, 6);
  });
});

describe("SQLite usage persistence & session/pi-suite sync", () => {
  it("syncs session JSONL files idempotently and skips zero-token stubs", () => {
    const stateDir = makeTempDir();
    const store = new SuperAgentStore(path.join(stateDir, "superagent.sqlite"));

    const rootDir = path.join(stateDir, "sessions", "root");
    const subDir = path.join(stateDir, "sessions", "sub-1");
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const rootJsonl = [
      JSON.stringify({ type: "session", version: 3, id: "sess-root-1", timestamp: "2026-12-12T07:00:00.000Z" }),
      // Zero-token stub should be skipped
      JSON.stringify({
        type: "message",
        id: "msg-zero",
        timestamp: "2026-12-12T07:01:00.000Z",
        message: {
          role: "assistant",
          provider: "amd",
          model: "gemini-4-neon",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }
        }
      }),
      JSON.stringify({
        type: "message",
        id: "msg-1",
        timestamp: "2026-12-12T07:02:00.000Z",
        message: {
          role: "assistant",
          provider: "amd",
          model: "gemini-4-neon",
          usage: { input: 100_000, output: 10_000, cacheRead: 50_000, cacheWrite: 0, totalTokens: 160_000 }
        }
      })
    ].join("\n");

    const subJsonl = [
      JSON.stringify({ type: "session", version: 3, id: "sess-sub-1", timestamp: "2026-12-11T08:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "msg-sub-1",
        timestamp: "2026-12-11T08:05:00.000Z",
        message: {
          role: "assistant",
          provider: "amd",
          model: "deepseek-v4.1-flash",
          usage: { input: 200_000, output: 50_000, cacheRead: 0, cacheWrite: 0, totalTokens: 250_000 }
        }
      })
    ].join("\n");

    fs.writeFileSync(path.join(rootDir, "s1.jsonl"), rootJsonl, "utf8");
    fs.writeFileSync(path.join(subDir, "s2.jsonl"), subJsonl, "utf8");

    const first = syncSessionFiles(stateDir, store, fallbackPricingLookup);
    expect(first.scannedFiles).toBe(2);
    expect(first.imported).toBe(2);
    expect(first.sessionIds.has("sess-root-1")).toBe(true);
    expect(first.sessionIds.has("sess-sub-1")).toBe(true);

    // Second run must be completely idempotent
    const second = syncSessionFiles(stateDir, store, fallbackPricingLookup);
    expect(second.imported).toBe(0);

    const day12 = store.getUsageSummary({ day: "2026-12-12" });
    expect(day12.calls).toBe(1);
    expect(day12.totalTokens).toBe(160_000);
    // 100k*3/1M + 10k*15/1M + 50k*0.15/1M = 0.3 + 0.15 + 0.0075 = 0.4575
    expect(day12.totalCost).toBeCloseTo(0.4575, 6);

    const monthDec = store.getUsageSummary({ month: "2026-12" });
    expect(monthDec.calls).toBe(2);
    expect(store.listDailyUsageHistory({ month: "2026-12" })).toHaveLength(2);
    expect(store.listMonthlyUsageHistory(12)).toHaveLength(1);
    expect(store.listUsageByModel({ month: "2026-12" })).toHaveLength(2);
    expect(store.listUsageByAgent({ month: "2026-12" })).toHaveLength(2);

    const dailyTxt = formatDailyBillingReport(store, "2026-12-12");
    expect(dailyTxt).toContain("Daily Billing (2026-12-12 UTC)");
    expect(dailyTxt).toContain("amd/gemini-4-neon");

    const monthlyTxt = formatMonthlyBillingReport(store, "2026-12");
    expect(monthlyTxt).toContain("Monthly Billing (2026-12 UTC)");
    expect(monthlyTxt).toContain("amd/deepseek-v4.1-flash");

    const agentsTxt = formatAgentEfficiencyReport(store, "month", { month: "2026-12" });
    expect(agentsTxt).toContain("root");
    expect(agentsTxt).toContain("sub-1");

    store.close();
  });

  it("imports pi-agent-suite subagent usage without double-counting known sessions", () => {
    const stateDir = makeTempDir();
    const store = new SuperAgentStore(path.join(stateDir, "superagent.sqlite"));
    const piSuiteDb = path.join(stateDir, "usage.sqlite");

    const extDb = new DatabaseSync(piSuiteDb);
    extDb.exec(`
      CREATE TABLE usage_events (
        event_id TEXT PRIMARY KEY,
        timestamp_ms INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        source TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost REAL NOT NULL,
        cache_savings REAL NOT NULL
      );
    `);
    const ins = extDb.prepare(
      `INSERT INTO usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const ts = Date.parse("2026-12-12T08:00:00.000Z");
    // Regular main turn (should be skipped because agent_id is \0 and source is agent-turn)
    ins.run("ev-main", ts, "sess-main", "sess-main", "\0", "agent-turn", "amd", "gemini-4-neon", 1000, 100, 0, 0, 0, 0);
    // Extractor subagent turn (should be imported)
    ins.run("ev-ext", ts + 1000, "sess-ext", "sess-main", "Extractor", "agent-turn", "amd", "gemini-4-neon", 10_000, 1_000, 5_000, 0, 0, 0);
    // Subagent-query turn (should be imported)
    ins.run("ev-qry", ts + 2000, "sess-qry", "sess-main", "\0", "subagent-query", "amd", "gemini-4-neon", 2_000, 200, 0, 0, 0, 0);
    // Already-known session (should be skipped to prevent double-counting)
    ins.run("ev-dup", ts + 3000, "sess-known", "sess-main", "Analyst", "agent-turn", "amd", "gemini-4-neon", 5_000, 500, 0, 0, 0, 0);
    extDb.close();

    const res1 = syncPiSuiteSubagentUsage(store, fallbackPricingLookup, {
      dbPath: piSuiteDb,
      knownSessionIds: new Set(["sess-known"])
    });
    expect(res1.skipped).toBe(false);
    expect(res1.imported).toBe(2);

    // Idempotent second run
    const res2 = syncPiSuiteSubagentUsage(store, fallbackPricingLookup, {
      dbPath: piSuiteDb,
      knownSessionIds: new Set(["sess-known"])
    });
    expect(res2.imported).toBe(0);

    const byAgent = store.listUsageByAgent({ day: "2026-12-12" });
    expect(byAgent.map((a) => a.agentId).sort()).toEqual([
      "pi-subagent:Extractor",
      "pi-subagent:subagent-query"
    ]);
    expect(byAgent.every((a) => a.source === "pi-subagent")).toBe(true);

    store.close();
  });
});

describe("Real-time orchestrator billing & /billing CLI commands", () => {
  it("records real-time usage via adapter onUsage and serves /billing, /cost, /usage", async () => {
    const stateDir = makeTempDir();

    const fakeFactory: SessionAdapterFactory = {
      async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
        return {
          agentId: ctx.node.id,
          sessionFile: path.join(ctx.sessionsDir, ctx.node.id, "mock.jsonl"),
          isStreaming: () => false,
          async prompt() {
            ctx.onUsage?.({
              agentId: ctx.node.id,
              provider: "amd",
              model: "gpt-6.2-astra",
              usage: { input: 50_000, output: 5_000, cacheRead: 20_000, cacheWrite: 0, totalTokens: 75_000 },
              timestamp: new Date().toISOString(),
              messageId: "rt-msg-1",
              sessionFile: path.join(ctx.sessionsDir, ctx.node.id, "mock.jsonl")
            });
            return { assistantText: "ok" };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          dispose() {}
        };
      }
    };

    const orchestrator = new SuperAgentOrchestrator({ stateDir }, fakeFactory);
    await orchestrator.start();

    // Directly test real-time recording via BillingService
    const rec = orchestrator.billing.recordRealtimeUsage({
      agentId: "root",
      provider: "amd",
      model: "gpt-6.2-astra",
      usage: { input: 50_000, output: 5_000, cacheRead: 20_000, cacheWrite: 0, totalTokens: 75_000 },
      messageId: "rt-1"
    });
    expect(rec).not.toBeNull();
    // 50k*8/1M + 5k*40/1M + 20k*0.4/1M = 0.4 + 0.2 + 0.008 = 0.608
    expect(rec!.totalCost).toBeCloseTo(0.608, 6);

    const todayCmd = await executeSlashCommand(orchestrator, "/billing today");
    expect(todayCmd.output).toContain("Daily Billing");
    expect(todayCmd.output).toContain("amd/gpt-6.2-astra");

    const costAlias = await executeSlashCommand(orchestrator, "/cost month");
    expect(costAlias.output).toContain("Monthly Billing");

    const usageAlias = await executeSlashCommand(orchestrator, "/usage agents all");
    expect(usageAlias.output).toContain("Agent Token & Cost Efficiency (All Time)");

    const badDate = await executeSlashCommand(orchestrator, "/billing daily not-a-date");
    expect(badDate.output).toContain("Invalid date");

    const cmds = buildSlashCommands(orchestrator);
    const billingCmd = cmds.find((c) => c.name === "billing");
    expect(billingCmd).toBeDefined();
    expect(cmds.some((c) => c.name === "cost")).toBe(true);
    expect(cmds.some((c) => c.name === "usage")).toBe(true);
    const completions = await billingCmd!.getArgumentCompletions?.("m");
    expect(completions?.map((c) => c.value)).toEqual(["month", "monthly"]);
    expect(helpText()).toContain("/billing");

    expect(formatTokens(45_200)).toBe("45.2K");
    expect(formatTokens(1_500_000)).toBe("1.50M");
    expect(formatUsd(0.1234)).toBe("$0.12");
    expect(formatUsd(0.045)).toBe("$0.045");
    expect(formatFooterSpend(orchestrator.billing.getTodaySummary())).toContain("Today: $0.61");

    await orchestrator.stop();
  });
});
