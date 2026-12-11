import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SuperAgentAutocompleteProvider } from "../src/cli/autocomplete.js";
import { executeSlashCommand, RELOAD_EXIT_CODE } from "../src/cli/commands.js";
import {
  resolveModelQuery,
  type ActiveModelInfo,
  type ModelService,
  type PiModelInfo
} from "../src/cli/model-service.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type {
  AgentSessionAdapter,
  CreateAdapterContext,
  SessionAdapterFactory,
  SessionRunResult
} from "../src/runtime/session-adapter.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

class NoopAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  constructor(ctx: CreateAdapterContext) {
    this.agentId = ctx.node.id;
  }
  isStreaming(): boolean {
    return false;
  }
  async prompt(): Promise<SessionRunResult> {
    return { assistantText: "ok" };
  }
  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async abort(): Promise<void> {}
  dispose(): void {}
}

const promptLog: Array<{ agentId: string; text: string }> = [];

class NoopAdapterFactory implements SessionAdapterFactory {
  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    const adapter = new NoopAdapter(ctx);
    adapter.prompt = async (text?: unknown) => {
      promptLog.push({ agentId: adapter.agentId, text: String(text) });
      return { assistantText: "ok" };
    };
    return adapter;
  }
}

function createFakeModelService(models: PiModelInfo[], initialSpec?: string): ModelService {
  let activeSpec = initialSpec ?? models[0]?.spec ?? "(unset)";
  return {
    listAvailableModels: () => models,
    getActiveModel: (): ActiveModelInfo => {
      const idx = activeSpec.indexOf("/");
      return {
        spec: activeSpec,
        provider: idx > 0 ? activeSpec.slice(0, idx) : undefined,
        id: idx > 0 ? activeSpec.slice(idx + 1) : activeSpec,
        source: initialSpec ? "override" : "settings"
      };
    },
    async selectModel(query: string) {
      const resolved = resolveModelQuery(models, query);
      if (!resolved.ok) return resolved;
      activeSpec = resolved.model.spec;
      return { ok: true, model: resolved.model };
    },
    async refresh() {}
  };
}

const SAMPLE_MODELS: PiModelInfo[] = [
  {
    provider: "amd-gateway",
    id: "Claude-Opus-5-5",
    name: "Claude Opus 5.5",
    spec: "amd-gateway/Claude-Opus-5-5"
  },
  {
    provider: "amd-gateway",
    id: "Claude-Sonnet-5-5",
    name: "Claude Sonnet 5.5",
    spec: "amd-gateway/Claude-Sonnet-5-5"
  },
  {
    provider: "amd-gateway",
    id: "GPT-6.2-Astra",
    name: "GPT-6.2 Astra",
    spec: "amd-gateway/GPT-6.2-Astra"
  }
];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI autocomplete provider", () => {
  it("completes slash commands, dynamic @agent_id mentions, and command arguments", async () => {
    const stateDir = makeTmpDir("pi-sa-cli-auto-");
    const orch = new SuperAgentOrchestrator(
      { stateDir, timerPollIntervalMs: 60000 },
      new NoopAdapterFactory()
    );
    await orch.start();

    try {
      // Spawn a child agent and create a pending approval so completions are populated
      const spawnRes = await orch.spawnAgent("root", {
        name: "Kernel Lead",
        task: "Optimize GEMM",
        systemPrompt: "Kernel lead"
      });
      expect(spawnRes.ok).toBe(true);
      const childId = spawnRes.agent!.id;

      const approval = await orch.requestApproval(childId, "deploy_prod", "Needs human ok");
      const modelService = createFakeModelService(SAMPLE_MODELS, "amd-gateway/Claude-Opus-5-5");
      const provider = new SuperAgentAutocompleteProvider(orch, stateDir, modelService);
      const signal = new AbortController().signal;

      // 1. Slash command popup
      const slashAll = await provider.getSuggestions(["/"], 0, 1, { signal });
      expect(slashAll).not.toBeNull();
      const cmdValues = slashAll!.items.map((i) => i.value);
      expect(cmdValues).toEqual(
        expect.arrayContaining(["help", "status", "model", "reload", "clear", "tree", "exit"])
      );

      // 2. Narrowed slash command
      const rel = await provider.getSuggestions(["/rel"], 0, 4, { signal });
      expect(rel?.items.map((i) => i.value)).toContain("reload");

      // 3. Dynamic @agent_id completion at start of line
      const atAll = await provider.getSuggestions(["@"], 0, 1, { signal });
      expect(atAll).not.toBeNull();
      expect(atAll!.prefix).toBe("@");
      expect(atAll!.items.map((i) => i.label)).toEqual(
        expect.arrayContaining(["@root", `@${childId}`])
      );

      // 4. Filtered @agent_id mid-sentence + applyCompletion
      const midLine = `please ping @${childId.slice(0, 5)}`;
      const atMid = await provider.getSuggestions([midLine], 0, midLine.length, { signal });
      expect(atMid?.items.some((i) => i.label === `@${childId}`)).toBe(true);
      const applied = provider.applyCompletion(
        [midLine],
        0,
        midLine.length,
        atMid!.items.find((i) => i.label === `@${childId}`)!,
        atMid!.prefix
      );
      expect(applied.lines[0]).toBe(`please ping @${childId} `);
      expect(applied.cursorCol).toBe(`please ping @${childId} `.length);

      // 5. Command argument completions: /pause, /approve, /model
      const pauseArgs = await provider.getSuggestions(["/pause "], 0, 7, { signal });
      expect(pauseArgs?.items.map((i) => i.value)).toContain(childId);

      const approveArgs = await provider.getSuggestions(["/approve "], 0, 9, { signal });
      expect(approveArgs?.items.map((i) => i.value)).toContain(approval.id);

      const modelArgs = await provider.getSuggestions(["/model "], 0, 7, { signal });
      expect(modelArgs?.items.map((i) => i.value)).toEqual(
        expect.arrayContaining([
          "amd-gateway/Claude-Opus-5-5",
          "amd-gateway/Claude-Sonnet-5-5",
          "amd-gateway/GPT-6.2-Astra",
          "list"
        ])
      );
    } finally {
      await orch.stop();
    }
  });
});

describe("CLI slash commands (/model, /reload, /status, /clear)", () => {
  it("handles /model selection, /status, /reload, /clear, and /help", async () => {
    const stateDir = makeTmpDir("pi-sa-cli-cmd-");
    const orch = new SuperAgentOrchestrator(
      { stateDir, timerPollIntervalMs: 60000 },
      new NoopAdapterFactory()
    );
    await orch.start();

    try {
      const modelService = createFakeModelService(SAMPLE_MODELS, "amd-gateway/Claude-Opus-5-5");
      const ctx = { stateDir, blueprintsDir: "/tmp/bp", modelService };

      // /model (no args) -> opens model selector & includes active model list
      const modelShow = await executeSlashCommand(orch, "/model", ctx);
      expect(modelShow.action).toBe("open_model_selector");
      expect(modelShow.output).toContain("amd-gateway/Claude-Opus-5-5");
      expect(modelShow.output).toContain("(active)");

      // /model list -> lists without opening selector
      const modelList = await executeSlashCommand(orch, "/model list", ctx);
      expect(modelList.action).toBeUndefined();
      expect(modelList.output).toContain("amd-gateway/GPT-6.2-Astra");

      // /model <id> -> switches active model
      const modelSwitch = await executeSlashCommand(orch, "/model Claude-Sonnet-5-5", ctx);
      expect(modelSwitch.output).toContain("Active model set to amd-gateway/Claude-Sonnet-5-5");
      expect(modelService.getActiveModel().spec).toBe("amd-gateway/Claude-Sonnet-5-5");

      // /model <unknown> -> clear error
      const modelBad = await executeSlashCommand(orch, "/model does-not-exist", ctx);
      expect(modelBad.output).toContain("Error:");
      expect(modelBad.output).toContain("not found in Pi Runtime registry");

      // /status -> reflects updated active model and stateDir
      const statusRes = await executeSlashCommand(orch, "/status", ctx);
      expect(statusRes.output).toContain("amd-gateway/Claude-Sonnet-5-5");
      expect(statusRes.output).toContain("Agents:");
      expect(statusRes.output).toContain(stateDir);

      // /reload -> triggers reload action with exit code 75
      const reloadRes = await executeSlashCommand(orch, "/reload", ctx);
      expect(reloadRes.action).toBe("reload");
      expect(reloadRes.output).toContain("Reloading");
      expect(RELOAD_EXIT_CODE).toBe(75);

      // /clear -> triggers clear action
      const clearRes = await executeSlashCommand(orch, "/clear", ctx);
      expect(clearRes.action).toBe("clear");

      // /help -> documents new commands
      const helpRes = await executeSlashCommand(orch, "/help", ctx);
      expect(helpRes.output).toContain("/model");
      expect(helpRes.output).toContain("/status");
      expect(helpRes.output).toContain("/reload");
      expect(helpRes.output).toContain("/clear");
    } finally {
      await orch.stop();
    }
  });

  it("resolves model queries accurately", () => {
    const exact = resolveModelQuery(SAMPLE_MODELS, "amd-gateway/GPT-6.2-Astra");
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(exact.model.id).toBe("GPT-6.2-Astra");

    const byId = resolveModelQuery(SAMPLE_MODELS, "claude-opus-5-5");
    expect(byId.ok).toBe(true);
    if (byId.ok) expect(byId.model.spec).toBe("amd-gateway/Claude-Opus-5-5");

    const ambiguous = resolveModelQuery(SAMPLE_MODELS, "Claude");
    expect(ambiguous.ok).toBe(false);

    const missing = resolveModelQuery(SAMPLE_MODELS, "nope-999");
    expect(missing.ok).toBe(false);
  });

  it("wires bin/pi-superagent with the reload loop matching RELOAD_EXIT_CODE", () => {
    const binPath = path.resolve(import.meta.dirname, "../bin/pi-superagent");
    const script = fs.readFileSync(binPath, "utf8");
    expect(script).toContain(`RELOAD_EXIT_CODE=${RELOAD_EXIT_CODE}`);
    expect(script).toContain("while true; do");
    expect(script).toContain("Reloading...");
  });
});

describe("/subagent command (scoped to focused SuperAgent)", () => {
  async function setup() {
    const stateDir = makeTmpDir("pi-sa-cli-sub-");
    const orch = new SuperAgentOrchestrator(
      { stateDir, timerPollIntervalMs: 60000 },
      new NoopAdapterFactory()
    );
    await orch.start();
    const superRes = await orch.spawnAgent("root", {
      name: "Kernel Lead",
      task: "Lead GEMM optimization",
      systemPrompt: "Kernel lead",
      capabilities: { canSpawnSub: true }
    });
    expect(superRes.ok).toBe(true);
    const superId = superRes.agent!.id;
    const childRes = await orch.spawnAgent(superId, {
      name: "Tiling Worker",
      task: "Tune tile sizes",
      systemPrompt: "Worker"
    });
    expect(childRes.ok).toBe(true);
    const childId = childRes.agent!.id;
    const otherRes = await orch.spawnAgent("root", {
      name: "Docs Writer",
      task: "Write docs",
      systemPrompt: "Docs"
    });
    expect(otherRes.ok).toBe(true);
    const otherId = otherRes.agent!.id;
    await orch.waitForIdle();
    return { orch, stateDir, superId, childId, otherId };
  }

  it("lists subagents scoped to the focused SuperAgent and opens a selector", async () => {
    const { orch, superId, childId, otherId } = await setup();
    try {
      const res = await executeSlashCommand(orch, "/subagent", { activeWindow: superId });
      expect(res.output).toContain(`Subagents of ${superId}`);
      expect(res.output).toContain(childId);
      expect(res.output).toContain("Tune tile sizes");
      expect(res.output).toContain(`parent=${superId}`);
      // Scoped children are listed first, others after
      expect(res.output!.indexOf(childId)).toBeLessThan(res.output!.indexOf(otherId));
      expect(res.action).toEqual({
        type: "open_subagent_selector",
        scopeId: superId,
        agentIds: expect.arrayContaining([childId, otherId])
      });
      if (res.action && typeof res.action === "object" && res.action.type === "open_subagent_selector") {
        expect(res.action.agentIds[0]).toBe(childId);
        expect(res.action.agentIds).not.toContain(superId);
      }

      // Alias /subagents works identically
      const alias = await executeSlashCommand(orch, "/subagents", { activeWindow: superId });
      expect(alias.output).toBe(res.output);

      // Leaf subagent with no children: says so and still lists all other agents
      const leaf = await executeSlashCommand(orch, "/subagent", { activeWindow: childId });
      expect(leaf.output).toContain(`${childId} (Tiling Worker) has no subagents.`);
      expect(leaf.output).toContain(superId);
      expect(leaf.output).toContain(otherId);

      // Global window scopes to root (all agents)
      const global = await executeSlashCommand(orch, "/subagent", { activeWindow: "global" });
      expect(global.output).toContain("Subagents of root (Global)");
      expect(global.output).toContain(childId);
    } finally {
      await orch.stop();
    }
  });

  it("/subagent <id> focuses the subagent window (exact id, prefix, or name)", async () => {
    const { orch, superId, childId } = await setup();
    try {
      const res = await executeSlashCommand(orch, `/subagent ${childId}`, { activeWindow: superId });
      expect(res.action).toEqual({ type: "focus", target: childId });
      expect(res.output).toContain("Switched to");

      const byPrefix = await executeSlashCommand(orch, `/subagent ${childId.slice(0, -2)}`, { activeWindow: superId });
      expect(byPrefix.action).toEqual({ type: "focus", target: childId });

      const byName = await executeSlashCommand(orch, "/subagent tiling worker", { activeWindow: superId });
      // "tiling" is not an id/name match on its own -> treated as ref + message; ensure error is clear
      expect(byName.output).toMatch(/Error: Agent 'tiling' not found/);

      const missing = await executeSlashCommand(orch, "/subagent nope-123", { activeWindow: superId });
      expect(missing.output).toContain("Error:");
      expect(missing.action).toBeUndefined();
    } finally {
      await orch.stop();
    }
  });

  it("/subagent <id> <msg> sends directly to the subagent, reviving it if completed", async () => {
    const { orch, superId, childId } = await setup();
    try {
      // Simulate the subagent finishing its ticket
      await orch.report(childId, "ready", "Done tuning");
      expect(orch.store.getAgent(childId)!.status).toBe("completed");

      const res = await executeSlashCommand(orch, `/subagent ${childId} please retune for fp8`, {
        activeWindow: superId
      });
      expect(res.output).toContain(`Sent to ${childId}`);
      expect(res.output).toContain("re-opened");
      expect(res.action).toEqual({ type: "sent", target: childId, text: "please retune for fp8" });
      await orch.waitForIdle();
      expect(promptLog.some((p) => p.agentId === childId && p.text.includes("please retune for fp8"))).toBe(true);
      expect(promptLog.some((p) => p.agentId === "root" && p.text.includes("please retune for fp8"))).toBe(false);

      // Direct chat API used by focused windows also never silently reroutes to root
      const direct = await orch.sendHumanMessage(childId, "status?");
      expect(direct.ok).toBe(true);
      expect(direct.routedTo).toBe(childId);

      const routed = await orch.handleHumanInput(`@${childId} hello`);
      expect(routed.routedTo).toBe(childId);
      await orch.waitForIdle();
    } finally {
      await orch.stop();
    }
  });

  it("autocompletes /subagent ids prioritizing children of the focused SuperAgent", async () => {
    const { orch, stateDir, superId, childId, otherId } = await setup();
    try {
      let active = superId;
      const provider = new SuperAgentAutocompleteProvider(orch, stateDir, undefined, () => active);
      const signal = new AbortController().signal;

      const cmds = await provider.getSuggestions(["/sub"], 0, 4, { signal });
      expect(cmds?.items.map((i) => i.value)).toEqual(expect.arrayContaining(["subagent", "subagents"]));

      const args = await provider.getSuggestions(["/subagent "], 0, 10, { signal });
      const values = args!.items.map((i) => i.value);
      expect(values[0]).toBe(childId);
      expect(values).toContain(otherId);
      expect(values).not.toContain(superId);

      const aliasArgs = await provider.getSuggestions(["/subagents "], 0, 11, { signal });
      expect(aliasArgs?.items[0].value).toBe(childId);

      active = "global";
      const globalArgs = await provider.getSuggestions(["/subagent "], 0, 10, { signal });
      expect(globalArgs!.items.map((i) => i.value)).toEqual(
        expect.arrayContaining([superId, childId, otherId])
      );
    } finally {
      await orch.stop();
    }
  });
});
