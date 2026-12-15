import { describe, expect, it } from "vitest";
import {
  formatStatusBadge,
  formatTabStatusDot,
  formatTaskPanelHeader,
  getStatusPriority,
  sortAgentsByPriority,
  summarizeTaskCounts
} from "../src/cli/window-state.js";
import type { AgentNode, AgentStatus } from "../src/core/model.js";
import { resolveNodeModel, type ModelCandidate, type ModelLookup } from "../src/runtime/pi-adapter.js";

import { filterModelsByEnabledPatterns } from "../src/cli/model-service.js";

describe("filterModelsByEnabledPatterns", () => {
  const models = ["amd/gpt-6.2-sol", "other/gemini-4-neon", "amd/gemini-4-neon"].map((spec) => {
    const [provider, id] = spec.split("/");
    return { provider, id, spec, name: id };
  });

  it("selects a provider wildcard in registry order", () => {
    expect(filterModelsByEnabledPatterns(models, ["amd/*"])).toEqual([models[0], models[2]]);
  });

  it.each(["amd/gemini-4-neon", "amd/gemini-4-neon:high"])("matches %s by spec", (pattern) => {
    expect(filterModelsByEnabledPatterns(models, [pattern])).toEqual([models[2]]);
  });

  it("returns every model for empty or undefined patterns", () => {
    expect(filterModelsByEnabledPatterns(models, [])).toEqual(models);
    expect(filterModelsByEnabledPatterns(models, undefined)).toEqual(models);
  });

  it("matches bare IDs case-insensitively and returns each spec once", () => {
    expect(filterModelsByEnabledPatterns([...models, models[1]], ["GEMINI-?-NEON", "*neon"])).toEqual(models.slice(1));
    expect(filterModelsByEnabledPatterns(models, ["gpt-6x2-sol"])).toEqual([]);
  });
});

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function mkAgent(id: string, status: AgentStatus): AgentNode {
  return { id, name: id, status } as AgentNode;
}

describe("Ctrl+P Task Panel sorting, badges, and header summary", () => {
  it("sorts agents with root pinned first, then running -> waiting_approval -> queued -> idle -> paused -> completed -> failed -> stopped", () => {
    const agents: AgentNode[] = [
      mkAgent("stopped-1", "stopped"),
      mkAgent("failed-1", "failed"),
      mkAgent("done-1", "completed"),
      mkAgent("paused-1", "paused"),
      mkAgent("idle-1", "idle"),
      mkAgent("queued-1", "queued"),
      mkAgent("wait-1", "waiting_approval"),
      mkAgent("root", "idle"),
      mkAgent("run-1", "running"),
      mkAgent("run-2", "running")
    ];

    const sorted = sortAgentsByPriority(agents, "root");
    expect(sorted.map((a) => a.id)).toEqual([
      "root",
      "run-1",
      "run-2",
      "wait-1",
      "queued-1",
      "idle-1",
      "paused-1",
      "done-1",
      "failed-1",
      "stopped-1"
    ]);

    expect(getStatusPriority("running")).toBeLessThan(getStatusPriority("waiting_approval"));
    expect(getStatusPriority("waiting_approval")).toBeLessThan(getStatusPriority("idle"));
    expect(getStatusPriority("idle")).toBeLessThan(getStatusPriority("paused"));
    expect(getStatusPriority("paused")).toBeLessThan(getStatusPriority("completed"));
    expect(getStatusPriority("completed")).toBeLessThan(getStatusPriority("failed"));
    expect(getStatusPriority("failed")).toBeLessThan(getStatusPriority("stopped"));
  });

  it("formats color-coded status badges for all statuses including active tool name when running", () => {
    const runPlain = formatStatusBadge("running", { color: false });
    expect(runPlain).toBe("● RUNNING");

    const runToolColored = formatStatusBadge("running", { activeToolName: "bash", color: true });
    expect(runToolColored).toContain("\x1b[");
    expect(stripAnsi(runToolColored)).toBe("● RUNNING(bash)");

    expect(stripAnsi(formatStatusBadge("waiting_approval"))).toBe("▲ WAITING");
    expect(stripAnsi(formatStatusBadge("idle"))).toBe("○ IDLE");
    expect(stripAnsi(formatStatusBadge("paused"))).toBe("⏸ PAUSED");
    expect(stripAnsi(formatStatusBadge("completed"))).toBe("✓ READY");
    expect(stripAnsi(formatStatusBadge("failed"))).toBe("✗ FAILED");
    expect(stripAnsi(formatStatusBadge("stopped"))).toBe("■ STOPPED");
  });

  it("formats compact tab status dots with and without ANSI colors", () => {
    expect(stripAnsi(formatTabStatusDot("running"))).toBe("●");
    expect(formatTabStatusDot("running", { color: true })).toContain("\x1b[32m");
    expect(formatTabStatusDot("running", { color: false })).toBe("●");
    expect(stripAnsi(formatTabStatusDot("waiting_approval"))).toBe("▲");
    expect(stripAnsi(formatTabStatusDot("idle"))).toBe("○");
    expect(stripAnsi(formatTabStatusDot("paused"))).toBe("⏸");
    expect(stripAnsi(formatTabStatusDot("completed"))).toBe("✓");
    expect(stripAnsi(formatTabStatusDot("failed"))).toBe("✗");
    expect(stripAnsi(formatTabStatusDot("stopped"))).toBe("■");
  });

  it("summarizes task counts and formats the panel header line", () => {
    const all = [
      mkAgent("root", "idle"),
      mkAgent("r1", "running"),
      mkAgent("r2", "running"),
      mkAgent("w1", "waiting_approval"),
      mkAgent("c1", "completed"),
      mkAgent("s1", "stopped")
    ];
    const visible = all.slice(0, 4);

    const counts = summarizeTaskCounts(all, visible);
    expect(counts).toEqual({
      running: 2,
      idle: 1,
      waiting: 1,
      paused: 0,
      done: 2,
      total: 6
    });

    expect(formatTaskPanelHeader(all, visible)).toBe(
      "Tasks: 2 running · 1 idle · 1 waiting · (+2 done, /prune)"
    );

    const activeOnly = [mkAgent("root", "idle"), mkAgent("r1", "running")];
    expect(formatTaskPanelHeader(activeOnly, activeOnly)).toBe(
      "Tasks: 1 running · 1 idle · 0 waiting"
    );
  });
});

describe("resolveNodeModel (per-agent model override)", () => {
  const availableModels: ModelCandidate[] = [
    { provider: "amd-gateway", id: "Claude-Opus-5-5", name: "Claude Opus 5.5" },
    { provider: "amd-gateway", id: "Claude-Sonnet-5-5", name: "Claude Sonnet 5.5" },
    { provider: "openrouter", id: "anthropic/claude-3.7-sonnet", name: "Claude 3.7 Sonnet" }
  ];
  const allModels: ModelCandidate[] = [
    ...availableModels,
    { provider: "azure", id: "gpt-5.5", name: "Azure GPT-5.5 (unconfigured)" },
    { provider: "openai", id: "gpt-4.1", name: "GPT-4.1 (unconfigured)" }
  ];

  const lookup: ModelLookup<ModelCandidate> = {
    find(provider, modelId) {
      return allModels.find((m) => m.provider === provider && m.id === modelId);
    },
    hasConfiguredAuth(model) {
      return availableModels.some((m) => m.provider === model.provider && m.id === model.id);
    },
    getAvailable() {
      return availableModels;
    },
    getAll() {
      return allModels;
    }
  };

  it("returns undefined when model spec is unset, blank, or inherit/default", () => {
    expect(resolveNodeModel(undefined, lookup)).toBeUndefined();
    expect(resolveNodeModel("   ", lookup)).toBeUndefined();
    expect(resolveNodeModel("inherit", lookup)).toBeUndefined();
    expect(resolveNodeModel("default", lookup)).toBeUndefined();
  });

  it("resolves exact and case-insensitive provider/id specs from configured providers", () => {
    expect(resolveNodeModel("amd-gateway/Claude-Opus-5-5", lookup)).toEqual(availableModels[0]);
    expect(resolveNodeModel("AMD-GATEWAY/claude-sonnet-5-5", lookup)).toEqual(availableModels[1]);
  });

  it("resolves by model id alone across available models and NEVER falls back to unconfigured providers like azure", () => {
    expect(resolveNodeModel("Claude-Sonnet-5-5", lookup)).toEqual(availableModels[1]);
    expect(resolveNodeModel("claude-opus-5-5", lookup)).toEqual(availableModels[0]);
    expect(resolveNodeModel("gpt-5.5", lookup)).toBeUndefined();
    expect(resolveNodeModel("azure/gpt-5.5", lookup)).toBeUndefined();
    expect(resolveNodeModel("gpt-4.1", lookup)).toBeUndefined();
  });

  it("handles model IDs that contain a slash", () => {
    expect(resolveNodeModel("openrouter/anthropic/claude-3.7-sonnet", lookup)).toEqual(availableModels[2]);
    expect(resolveNodeModel("anthropic/claude-3.7-sonnet", lookup)).toEqual(availableModels[2]);
  });

  it("returns undefined gracefully when model is not found", () => {
    expect(resolveNodeModel("nonexistent/model-x", lookup)).toBeUndefined();
    expect(resolveNodeModel("unknown-model", lookup)).toBeUndefined();
  });
});
