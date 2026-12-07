import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BlueprintRegistry } from "../src/core/registry.js";
import { SuperAgentStore } from "../src/store/sqlite.js";
import type { AgentNode } from "../src/core/model.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sa-reg-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("dynamic BlueprintRegistry", () => {
  it("loads markdown blueprints from disk, registers at runtime, and promotes ad-hoc nodes", () => {
    const dir = makeTmpDir();
    const bpDir = path.join(dir, "blueprints");
    fs.mkdirSync(bpDir, { recursive: true });
    fs.writeFileSync(
      path.join(bpDir, "sim-specialist.md"),
      `---
id: sim-specialist
name: Simulation Specialist
description: Runs CPU docker simulations
lifecycle: ephemeral
capabilities:
  canSpawnSub: false
  allowDockerSim: true
  tools:
    - read
    - bash
  workspaceMode: isolated_worktree
---

Analyze simulation logs and report metrics.
`,
      "utf8"
    );

    const store = new SuperAgentStore(":memory:");
    const registry = new BlueprintRegistry(store, bpDir);
    const loaded = registry.reloadFromDir();
    expect(loaded.length).toBe(1);
    expect(loaded[0].id).toBe("sim-specialist");
    expect(loaded[0].systemPrompt).toContain("Analyze simulation logs");

    const runtimeBp = registry.register({
      id: "isa-reviewer",
      name: "ISA Reviewer",
      systemPrompt: "Inspect VGPR pressure and LDS bank conflicts.",
      persistToDisk: true
    });
    expect(runtimeBp.source).toBe("runtime");
    expect(fs.existsSync(path.join(bpDir, "isa-reviewer.md"))).toBe(true);

    const adHocNode: AgentNode = {
      id: "sub-1234",
      name: "AdHoc Kernel Opt",
      parentId: "root",
      rootId: "root",
      depth: 1,
      blueprintId: null,
      systemPrompt: "Optimize tile schedule and verify accuracy.",
      lifecycle: "ticket",
      status: "completed",
      capabilities: runtimeBp.capabilities,
      budget: runtimeBp.defaultBudget,
      scopePatterns: ["kernels/**"],
      taskSummary: "Optimize GEMM",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const promoted = registry.promoteFromNode(adHocNode, {
      id: "gemm-opt-lead",
      persistToDisk: true
    });
    expect(promoted.source).toBe("promoted");
    expect(fs.existsSync(path.join(bpDir, "gemm-opt-lead.md"))).toBe(true);
    expect(registry.list().map((b) => b.id).sort()).toEqual([
      "gemm-opt-lead",
      "isa-reviewer",
      "sim-specialist"
    ]);
    store.close();
  });
});
