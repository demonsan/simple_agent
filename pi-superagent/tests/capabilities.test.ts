import { describe, expect, it } from "vitest";
import { attenuateCapabilities, validateSpawnBudget } from "../src/core/capabilities.js";
import type { AgentNode } from "../src/core/model.js";

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: "node-1",
    name: "Parent",
    parentId: "root",
    rootId: "root",
    depth: 1,
    blueprintId: null,
    systemPrompt: "parent",
    lifecycle: "ticket",
    status: "running",
    capabilities: {
      canSpawnSuper: false,
      canSpawnSub: true,
      canRoute: false,
      canTalkHuman: false,
      canRegisterBlueprint: false,
      canUpdatePolicy: false,
      allowDockerSim: true,
      tools: ["read", "bash", "grep"],
      workspaceMode: "isolated_worktree"
    },
    budget: { maxDepth: 3, maxChildren: 4, timeoutMs: 60000 },
    scopePatterns: [],
    taskSummary: "test",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

describe("capabilities attenuation & budget guardrails", () => {
  it("clamps child capabilities that parent does not hold", () => {
    const parent = makeNode();
    const { capabilities, clamped } = attenuateCapabilities(parent, {
      canSpawnSuper: true,
      canTalkHuman: true,
      canUpdatePolicy: true,
      tools: ["read", "write", "edit", "bash"],
      workspaceMode: "isolated_worktree"
    });

    expect(capabilities.canSpawnSuper).toBe(false);
    expect(capabilities.canTalkHuman).toBe(false);
    expect(capabilities.canUpdatePolicy).toBe(false);
    expect(capabilities.tools).toEqual(["read", "bash"]);
    expect(clamped.length).toBeGreaterThanOrEqual(5);
  });

  it("allows root orchestrator to delegate coding tools to spawned teams", () => {
    const root = makeNode({
      id: "root",
      parentId: null,
      depth: 0,
      capabilities: {
        canSpawnSuper: true,
        canSpawnSub: true,
        canRoute: true,
        canTalkHuman: true,
        canRegisterBlueprint: true,
        canUpdatePolicy: true,
        allowDockerSim: true,
        tools: ["read", "grep", "find", "ls"],
        workspaceMode: "none"
      }
    });

    const { capabilities, clamped } = attenuateCapabilities(root, {
      canSpawnSub: true,
      tools: ["read", "bash", "edit", "write"],
      workspaceMode: "isolated_worktree"
    });

    expect(clamped).toEqual([]);
    expect(capabilities.tools).toEqual(["read", "bash", "edit", "write"]);
    expect(capabilities.workspaceMode).toBe("isolated_worktree");
  });

  it("enforces maxDepth, maxChildren, global cap, and canSpawnSuper", () => {
    const parent = makeNode({ depth: 3 });
    expect(validateSpawnBudget(parent, 0, 2, 16, false).ok).toBe(false);

    const normal = makeNode({ depth: 1 });
    expect(validateSpawnBudget(normal, 0, 2, 16, true).ok).toBe(false); // lacks canSpawnSuper
    expect(validateSpawnBudget(normal, 4, 5, 16, false).ok).toBe(false); // maxChildren reached
    expect(validateSpawnBudget(normal, 1, 16, 16, false).ok).toBe(false); // global cap reached
    expect(validateSpawnBudget(normal, 1, 5, 16, false).ok).toBe(true);
  });
});
