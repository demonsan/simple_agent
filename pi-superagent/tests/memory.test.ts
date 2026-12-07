import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import { canWriteMemorySection, MemoryStore } from "../src/memory/memory.js";
import type { AgentNode, OutboxMessage } from "../src/core/model.js";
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

class RecordingAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  readonly systemPrompt: string;
  readonly prompts: string[] = [];

  constructor(ctx: CreateAdapterContext) {
    this.agentId = ctx.node.id;
    this.systemPrompt = ctx.systemPrompt;
  }

  isStreaming(): boolean {
    return false;
  }
  async prompt(text: string): Promise<SessionRunResult> {
    this.prompts.push(text);
    return { assistantText: "ok" };
  }
  async steer(text: string): Promise<void> {
    this.prompts.push(text);
  }
  async followUp(text: string): Promise<void> {
    this.prompts.push(text);
  }
  async abort(): Promise<void> {}
  dispose(): void {}
}

class RecordingFactory implements SessionAdapterFactory {
  readonly created = new Map<string, RecordingAdapter>();
  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    const adapter = new RecordingAdapter(ctx);
    this.created.set(ctx.node.id, adapter);
    return adapter;
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Claude-style 5-Layer Memory System & Dreaming", () => {
  it("maintains INDEX.md across user_notes, knowledge, and tasks, and builds lean context prompts with past_messages", () => {
    const stateDir = makeTmpDir("pi-sa-mem-");
    const mem = new MemoryStore(stateDir);

    mem.writeInstructions("Always run accuracy verification before reporting.");
    mem.writeUserNote("workflow-prefs", "# Workflow\nUser prefers concise Chinese summaries.");
    mem.writeKnowledge("cpu-sim-tips", "# CPU Sim\nUse --cpus=16 to avoid contention.");
    mem.writeAgentProgress("super-1", "# GEMM\nTested 128x128 tile; next is 128x256.");

    expect(fs.existsSync(path.join(stateDir, "memory", "user_notes", "INDEX.md"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "memory", "knowledge", "INDEX.md"))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, "memory", "tasks", "INDEX.md"))).toBe(true);

    const past: OutboxMessage[] = [
      {
        id: "out-1",
        agentId: "root",
        level: "ready",
        title: "GEMM v1 ready",
        body: "Achieved 1.35x speedup in CPU simulation.",
        status: "delivered",
        createdAt: new Date().toISOString()
      }
    ];

    const prompt = mem.buildContextPrompt({
      agentId: "root",
      isOrchestrator: true,
      pastMessages: past
    });

    expect(prompt).toContain("Always run accuracy verification");
    expect(prompt).toContain("workflow-prefs");
    expect(prompt).toContain("cpu-sim-tips");
    expect(prompt).toContain("super-1");
    expect(prompt).toContain("GEMM v1 ready");

    // Deletion updates index cleanly
    expect(mem.deleteUserNote("workflow-prefs")).toBe(true);
    expect(mem.listUserNotes().length).toBe(0);
  });

  it("enforces anti-pollution write boundaries and runs background Dreaming", async () => {
    const stateDir = makeTmpDir("pi-sa-dream-");
    const factory = new RecordingFactory();
    const orch = new SuperAgentOrchestrator({ stateDir, timerPollIntervalMs: 60000 }, factory);
    await orch.start();

    // Spawn an untrusted subagent
    const sub = await orch.spawnAgent("root", {
      name: "Sub Worker",
      systemPrompt: "Run a quick check",
      task: "Check files",
      lifecycle: "ticket",
      capabilities: { tools: ["read"], workspaceMode: "none" }
    });
    expect(sub.ok).toBe(true);

    // Subagent cannot pollute global instructions or user_notes
    const subNode = orch.store.getAgent(sub.agent!.id) as AgentNode;
    expect(canWriteMemorySection(subNode, "instructions").ok).toBe(false);
    expect(canWriteMemorySection(subNode, "user_notes").ok).toBe(false);
    expect(canWriteMemorySection(subNode, "progress").ok).toBe(true);

    const blockedWrite = orch.writeMemory(sub.agent!.id, "instructions", "hijacked");
    expect(blockedWrite.ok).toBe(false);

    // Root can write user_notes and knowledge
    expect(orch.writeMemory("root", "user_notes", "Prefers worktree per task", "prefs").ok).toBe(true);
    expect(orch.writeMemory("root", "knowledge", "Sim flag --fast-math", "sim").ok).toBe(true);

    // Trigger Dreaming
    const dream = await orch.triggerDream("root", "Consolidate simulation findings");
    expect(dream.ok).toBe(true);
    expect(dream.dreamerAgentId).toBeDefined();
    await orch.waitForIdle();

    const dreamerAdapter = factory.created.get(dream.dreamerAgentId!);
    expect(dreamerAdapter?.prompts[0]).toContain("Dreaming Input Digest");
    expect(dreamerAdapter?.prompts[0]).toContain("Consolidate simulation findings");
    expect(orch.memory.listDreamLogs(5).length).toBe(1);

    await orch.stop();
  });
});
