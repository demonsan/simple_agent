import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type { OutboxMessage } from "../src/core/model.js";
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

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "kernels", "gemm"), { recursive: true });
  fs.mkdirSync(path.join(dir, "kernels", "attention"), { recursive: true });
  fs.writeFileSync(path.join(dir, "kernels", "gemm", "gemm.hip"), "// gemm\n", "utf8");
  fs.writeFileSync(path.join(dir, "kernels", "attention", "attn.hip"), "// attn\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

class MockSessionAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  readonly receivedPrompts: string[] = [];
  readonly receivedSteers: string[] = [];
  private streaming = false;

  constructor(
    ctx: CreateAdapterContext,
    private readonly onPrompt?: (agentId: string, text: string) => Promise<string>
  ) {
    this.agentId = ctx.node.id;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<SessionRunResult> {
    this.streaming = true;
    this.receivedPrompts.push(text);
    try {
      const reply = this.onPrompt ? await this.onPrompt(this.agentId, text) : `ack:${this.agentId}`;
      return { assistantText: reply };
    } finally {
      this.streaming = false;
    }
  }

  async steer(text: string): Promise<void> {
    this.receivedSteers.push(text);
    if (!this.streaming) {
      await this.prompt(text);
    }
  }

  async followUp(text: string): Promise<void> {
    this.receivedSteers.push(text);
    if (!this.streaming) {
      await this.prompt(text);
    }
  }

  async abort(): Promise<void> {
    this.streaming = false;
  }

  dispose(): void {}
}

class MockAdapterFactory implements SessionAdapterFactory {
  readonly adapters = new Map<string, MockSessionAdapter>();
  constructor(private readonly onPrompt?: (agentId: string, text: string) => Promise<string>) {}

  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    const adapter = new MockSessionAdapter(ctx, this.onPrompt);
    this.adapters.set(ctx.node.id, adapter);
    return adapter;
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SuperAgentOrchestrator end-to-end", () => {
  it("supports parallel isolated teams, scope conflict blocking, dynamic expansion, human jumping instructions, deferred approvals, and timers", async () => {
    const stateDir = makeTmpDir("pi-sa-orch-state-");
    const repoDir = makeTmpDir("pi-sa-orch-repo-");
    initGitRepo(repoDir);

    const outbox: OutboxMessage[] = [];
    const factory = new MockAdapterFactory();
    const orch = new SuperAgentOrchestrator(
      {
        stateDir,
        timerPollIntervalMs: 60000,
        onOutbox: (m) => outbox.push(m)
      },
      factory
    );

    const root = await orch.start();
    expect(root.id).toBe("root");

    // 1. Dynamically spawn two parallel SuperAgents for unrelated tasks on the same repo (isolated worktrees, disjoint scopes)
    const teamA = await orch.spawnAgent("root", {
      name: "GEMM Team",
      systemPrompt: "Optimize GEMM kernel",
      task: "Optimize FP8 GEMM",
      lifecycle: "ticket",
      workspacePath: repoDir,
      workspaceMode: "isolated_worktree",
      scopePatterns: ["kernels/gemm/**"],
      capabilities: {
        canSpawnSub: true,
        tools: ["read", "bash", "edit", "write"],
        workspaceMode: "isolated_worktree"
      }
    });
    expect(teamA.ok).toBe(true);
    expect(teamA.agent?.workspace?.isGitWorktree).toBe(true);

    const teamB = await orch.spawnAgent("root", {
      name: "Attention Team",
      systemPrompt: "Optimize Attention kernel",
      task: "Fix LDS bank conflict in attention",
      lifecycle: "ticket",
      workspacePath: repoDir,
      workspaceMode: "isolated_worktree",
      scopePatterns: ["kernels/attention/**"],
      capabilities: {
        canSpawnSub: true,
        tools: ["read", "bash", "edit", "write"],
        workspaceMode: "isolated_worktree"
      }
    });
    expect(teamB.ok).toBe(true);
    expect(teamB.agent?.workspace?.workingDir).not.toBe(teamA.agent?.workspace?.workingDir);

    // 2. Attempting to spawn a conflicting write team on kernels/gemm/** is blocked
    const conflicting = await orch.spawnAgent("root", {
      name: "Conflicting GEMM Team",
      systemPrompt: "Also edit GEMM",
      task: "Edit gemm.hip",
      workspacePath: repoDir,
      workspaceMode: "isolated_worktree",
      scopePatterns: ["kernels/gemm/gemm.hip"],
      capabilities: { tools: ["read", "edit"], workspaceMode: "isolated_worktree" }
    });
    expect(conflicting.ok).toBe(false);
    expect(conflicting.conflictReport?.hasWriteConflict).toBe(true);

    // 3. Dynamic recursive expansion: Team A spawns its own in-worktree subagent team via inherit_parent
    const subA = await orch.spawnAgent(teamA.agent!.id, {
      name: "Tile Coder",
      systemPrompt: "Optimize tile kernel",
      task: "Edit tile.hip",
      lifecycle: "ticket",
      workspaceMode: "inherit_parent",
      scopePatterns: ["kernels/gemm/tile.hip"],
      capabilities: { tools: ["read", "edit", "bash"], workspaceMode: "inherit_parent" }
    });
    expect(subA.ok).toBe(true);
    expect(subA.agent?.depth).toBe(2);
    expect(subA.agent?.workspace?.workingDir).toBe(teamA.agent?.workspace?.workingDir);

    // Disjoint sibling inside the same worktree succeeds in parallel
    const subA2 = await orch.spawnAgent(teamA.agent!.id, {
      name: "Epilogue Coder",
      systemPrompt: "Optimize epilogue kernel",
      task: "Edit epilogue.hip",
      lifecycle: "ticket",
      workspaceMode: "inherit_parent",
      scopePatterns: ["kernels/gemm/epilogue.hip"],
      capabilities: { tools: ["read", "edit", "bash"], workspaceMode: "inherit_parent" }
    });
    expect(subA2.ok).toBe(true);
    expect(subA2.agent?.workspace?.workingDir).toBe(teamA.agent?.workspace?.workingDir);

    // Overlapping sibling write inside the same worktree is blocked
    const conflictingSibling = await orch.spawnAgent(teamA.agent!.id, {
      name: "Duplicate Tile Coder",
      systemPrompt: "Also edit tile.hip",
      task: "Edit tile.hip",
      workspaceMode: "inherit_parent",
      scopePatterns: ["kernels/gemm/tile.hip"],
      capabilities: { tools: ["read", "edit"], workspaceMode: "inherit_parent" }
    });
    expect(conflictingSibling.ok).toBe(false);
    expect(conflictingSibling.conflictReport?.hasWriteConflict).toBe(true);

    await orch.waitForIdle();

    // 4. Human jumping instruction: direct @agent_id steer
    const direct = await orch.handleHumanInput(`@${teamA.agent!.id} Switch tile size to 128x256`);
    expect(direct.routedTo).toBe(teamA.agent!.id);
    await orch.waitForIdle();
    expect(
      factory.adapters.get(teamA.agent!.id)?.receivedPrompts.some((p) => p.includes("128x256"))
    ).toBe(true);

    // 5. Handback bubbling from child back to parent SuperAgent
    const hb = await orch.handback(subA.agent!.id, "Human asked about attention here", "Out of GEMM scope");
    expect(hb.routedTo).toBe(teamA.agent!.id);
    await orch.waitForIdle();
    expect(
      factory.adapters.get(teamA.agent!.id)?.receivedPrompts.some((p) => p.includes("[Handback from"))
    ).toBe(true);

    // 6. Global policy update broadcasts to all active agents
    const pol = await orch.updatePolicy("root", "All simulations must verify max_abs_err < 1e-3");
    expect(pol.version).toBe(1);
    expect(pol.notifiedAgents).toBeGreaterThanOrEqual(2);
    await orch.waitForIdle();

    // 7. Deferred approval suspends only Team B without blocking Team A, then resumes on approve
    const apr = await orch.requestApproval(teamB.agent!.id, "merge_pr", "Ready to merge attention fix");
    expect(orch.store.getAgent(teamB.agent!.id)?.status).toBe("waiting_approval");
    expect(outbox.some((m) => m.level === "attention" && m.body.includes(apr.id))).toBe(true);

    const resApr = await orch.resolveApproval(apr.id, true, "LGTM");
    expect(resApr.ok).toBe(true);
    await orch.waitForIdle();
    expect(
      factory.adapters.get(teamB.agent!.id)?.receivedPrompts.some((p) => p.includes("APPROVED"))
    ).toBe(true);

    // 8. Timer firing into Inbox
    orch.setTimer(teamA.agent!.id, {
      kind: "follow_up",
      delayMs: -10,
      label: "sim-check",
      message: "Check CPU sim progress"
    });
    const fired = await orch.pollTimers();
    expect(fired).toBe(1);
    await orch.waitForIdle();
    expect(
      factory.adapters.get(teamA.agent!.id)?.receivedPrompts.some((p) => p.includes("Check CPU sim progress"))
    ).toBe(true);

    // 9. Experiment ledger append & query
    await orch.appendExperiment(teamA.agent!.id, {
      hypothesis: "Tile 128x256 reduces LDS stalls",
      metrics: { cycles: 14200, vgpr: 96 },
      verified: true,
      simImage: "cpu-sim:v1"
    });
    const exps = orch.queryExperiments({ agentId: teamA.agent!.id });
    expect(exps.length).toBe(1);
    expect(exps[0].verified).toBe(true);

    // 10. Cascading stop releases Team A + Sub A and frees kernels/gemm/** scope lease
    const stopRes = await orch.stopAgent("root", teamA.agent!.id, "Priority shift");
    expect(stopRes.ok).toBe(true);
    expect(stopRes.stoppedIds).toContain(teamA.agent!.id);
    expect(stopRes.stoppedIds).toContain(subA.agent!.id);

    // Now spawning a new team on kernels/gemm/** succeeds!
    const retryGemm = await orch.spawnAgent("root", {
      name: "New GEMM Team",
      systemPrompt: "Take over GEMM",
      task: "Continue GEMM",
      workspacePath: repoDir,
      workspaceMode: "isolated_worktree",
      scopePatterns: ["kernels/gemm/**"],
      capabilities: { tools: ["read", "edit"], workspaceMode: "isolated_worktree" }
    });
    expect(retryGemm.ok).toBe(true);

    await orch.waitForIdle();
    await orch.stop();
  });
});
