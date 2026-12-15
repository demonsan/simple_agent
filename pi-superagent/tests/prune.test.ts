import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SuperAgentAutocompleteProvider } from "../src/cli/autocomplete.js";
import { executeSlashCommand, renderTree } from "../src/cli/commands.js";
import { pruneWindowState, selectTabAgents } from "../src/cli/window-state.js";
import { SuperAgentOrchestrator, STARTUP_PRUNE_AGE_MS } from "../src/core/orchestrator.js";
import type { AgentNode, AgentStatus } from "../src/core/model.js";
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
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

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
class NoopFactory implements SessionAdapterFactory {
  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    return new NoopAdapter(ctx);
  }
}

async function makeOrch(stateDir = makeTmpDir("pi-sa-prune-")) {
  const orch = new SuperAgentOrchestrator({ stateDir, timerPollIntervalMs: 60000 }, new NoopFactory());
  await orch.start();
  return { orch, stateDir };
}

async function spawn(orch: SuperAgentOrchestrator, parentId: string, name: string, lifecycle: "ephemeral" | "ticket" = "ticket") {
  const res = await orch.spawnAgent(parentId, {
    name,
    task: `${name} task`,
    systemPrompt: name,
    lifecycle,
    capabilities: parentId === "root" ? { canSpawnSub: true } : undefined
  });
  expect(res.error).toBeUndefined();
  return res.agent!.id;
}

function setStatus(orch: SuperAgentOrchestrator, id: string, status: AgentStatus, ageMs = 0) {
  const n = orch.store.getAgent(id)!;
  n.status = status;
  n.updatedAt = new Date(Date.now() - ageMs).toISOString();
  orch.store.saveAgent(n);
}

describe("orchestrator.pruneAgents", () => {
  it("prunes terminal non-root agents, respects includeFailed/olderThanMs, and never orphans live children", async () => {
    const { orch } = await makeOrch();
    try {
      const done = await spawn(orch, "root", "Done");
      const stopped = await spawn(orch, "root", "Stopped");
      const failed = await spawn(orch, "root", "Failed");
      const live = await spawn(orch, "root", "Live");
      const parentDone = await spawn(orch, "root", "ParentDone");
      const liveChild = await spawn(orch, parentDone, "LiveChild");
      await orch.waitForIdle();
      setStatus(orch, done, "completed");
      setStatus(orch, stopped, "stopped");
      setStatus(orch, failed, "failed");
      setStatus(orch, parentDone, "completed");
      orch.store.saveScopeLease({
        id: "lease-x", agentId: done, repoRoot: "/tmp/r", patterns: ["a/**"], mode: "write", active: true, createdAt: new Date().toISOString()
      });

      // olderThanMs filters out fresh ones
      expect(orch.pruneAgents({ olderThanMs: 60_000 }).prunedIds).toEqual([]);

      const res1 = orch.pruneAgents({ includeFailed: false });
      expect(res1.prunedIds.sort()).toEqual([done, stopped].sort());
      expect(orch.store.getAgent(done)).toBeUndefined();
      expect(orch.store.listActiveScopeLeases().some((l) => l.agentId === done)).toBe(false);
      expect(orch.store.getAgent(failed)).toBeDefined();
      // parent with live child kept
      expect(orch.store.getAgent(parentDone)).toBeDefined();

      const res2 = orch.pruneAgents();
      expect(res2.prunedIds).toEqual([failed]);
      expect(orch.store.getAgent("root")).toBeDefined();
      expect(orch.store.getAgent(live)).toBeDefined();

      // Specific id: refuses active agents, root, and agents with live descendants
      expect(orch.pruneAgents({ agentId: live }).error).toMatch(/still/);
      expect(orch.pruneAgents({ agentId: "root" }).error).toMatch(/root/);
      expect(orch.pruneAgents({ agentId: parentDone }).error).toMatch(/active descendant/);
      setStatus(orch, liveChild, "stopped");
      expect(orch.pruneAgents({ agentId: parentDone }).prunedIds.sort()).toEqual([parentDone, liveChild].sort());
    } finally {
      await orch.stop();
    }
  });

  it("auto-prunes stopped and stale completed/failed agents on startup", async () => {
    const stateDir = makeTmpDir("pi-sa-prune-start-");
    let ids: Record<string, string>;
    {
      const { orch } = await makeOrch(stateDir);
      ids = {
        stopped: await spawn(orch, "root", "S"),
        staleDone: await spawn(orch, "root", "OldDone"),
        staleFailed: await spawn(orch, "root", "OldFailed"),
        freshDone: await spawn(orch, "root", "FreshDone"),
        idle: await spawn(orch, "root", "Idle")
      };
      await orch.waitForIdle();
      setStatus(orch, ids.stopped, "stopped");
      setStatus(orch, ids.staleDone, "completed", STARTUP_PRUNE_AGE_MS + 60_000);
      setStatus(orch, ids.staleFailed, "failed", STARTUP_PRUNE_AGE_MS + 60_000);
      setStatus(orch, ids.freshDone, "completed");
      await orch.stop();
    }
    const { orch } = await makeOrch(stateDir);
    try {
      const remaining = orch.listAgents("human").map((a) => a.id);
      expect(remaining).not.toContain(ids.stopped);
      expect(remaining).not.toContain(ids.staleDone);
      expect(remaining).not.toContain(ids.staleFailed);
      expect(remaining).toEqual(expect.arrayContaining(["root", ids.freshDone, ids.idle]));
    } finally {
      await orch.stop();
    }
  });
});

describe("/prune, /clean, /cleanup and /tree filtering", () => {
  it("/tree hides completed/stopped by default, /tree --all shows them, /prune removes them", async () => {
    const { orch, stateDir } = await makeOrch();
    try {
      const done = await spawn(orch, "root", "Done");
      const stopped = await spawn(orch, "root", "Stopped");
      const live = await spawn(orch, "root", "Live");
      const failed = await spawn(orch, "root", "Failed");
      await orch.waitForIdle();
      setStatus(orch, done, "completed");
      setStatus(orch, stopped, "stopped");
      setStatus(orch, failed, "failed");

      const tree = (await executeSlashCommand(orch, "/tree")).output!;
      expect(tree).toContain(live);
      expect(tree).toContain(failed);
      expect(tree).not.toContain(done);
      expect(tree).not.toContain(stopped);
      expect(tree).toContain("+2 completed/stopped hidden; use /tree --all or /prune");

      const all = (await executeSlashCommand(orch, "/tree --all")).output!;
      expect(all).toContain(done);
      expect(all).toContain(stopped);
      expect(all).not.toContain("hidden");

      // autocomplete knows /prune aliases and suggests only expired agents
      const provider = new SuperAgentAutocompleteProvider(orch, stateDir);
      const signal = new AbortController().signal;
      const cmds = await provider.getSuggestions(["/c"], 0, 2, { signal });
      expect(cmds?.items.map((i) => i.value)).toEqual(expect.arrayContaining(["clean", "cleanup"]));
      const pr = await provider.getSuggestions(["/pru"], 0, 4, { signal });
      expect(pr?.items.map((i) => i.value)).toContain("prune");
      const args = await provider.getSuggestions(["/prune "], 0, 7, { signal });
      const argValues = args!.items.map((i) => i.value);
      expect(argValues).toEqual(expect.arrayContaining([done, stopped, failed]));
      expect(argValues).not.toContain(live);
      expect(argValues).not.toContain("root");

      // /prune <id>
      const one = await executeSlashCommand(orch, `/prune ${done}`);
      expect(one.output).toContain(`Pruned 1 expired agent(s): ${done}`);
      expect(one.action).toBe("pruned");
      expect(orch.store.getAgent(done)).toBeUndefined();

      const bad = await executeSlashCommand(orch, `/clean ${live}`);
      expect(bad.output).toMatch(/^Error:/);
      expect(orch.store.getAgent(live)).toBeDefined();

      // /cleanup (all)
      const rest = await executeSlashCommand(orch, "/cleanup");
      expect(rest.output).toContain(stopped);
      expect(rest.output).toContain(failed);
      expect(orch.listAgents("human").map((a) => a.id).sort()).toEqual(["root", live].sort());

      const none = await executeSlashCommand(orch, "/prune");
      expect(none.output).toContain("No expired");

      const help = (await executeSlashCommand(orch, "/help")).output!;
      expect(help).toContain("/prune");
      expect(help).toContain("/tree [--all]");
    } finally {
      await orch.stop();
    }
  });

  it("renderTree keeps completed ancestors of visible agents", () => {
    const mk = (id: string, parentId: string | null, status: AgentStatus): AgentNode =>
      ({ id, name: id, parentId, rootId: "root", depth: parentId ? 1 : 0, status, lifecycle: "ticket", scopePatterns: [] }) as unknown as AgentNode;
    const out = renderTree([mk("root", null, "idle"), mk("p", "root", "completed"), mk("c", "p", "running"), mk("x", "root", "stopped")]);
    expect(out).toContain("p (p)");
    expect(out).toContain("c (c)");
    expect(out).not.toContain("x (x)");
    expect(out).toContain("+1 completed/stopped hidden");
  });
});

describe("TUI window state helpers", () => {
  const mk = (id: string, status: AgentStatus) => ({ id, status }) as AgentNode;

  it("selectTabAgents shows only live agents plus root and the focused window", () => {
    const agents = [mk("root", "idle"), mk("a", "running"), mk("b", "completed"), mk("c", "stopped"), mk("d", "failed"), mk("e", "paused"), mk("f", "waiting_approval"), mk("g", "queued")];
    expect(selectTabAgents(agents, "global").map((a) => a.id)).toEqual(["root", "a", "e", "f", "g"]);
    expect(selectTabAgents(agents, "b").map((a) => a.id)).toEqual(["root", "a", "b", "e", "f", "g"]);
  });

  it("pruneWindowState clears all per-window maps for pruned agents and resets focus", () => {
    const maps = {
      windowEntries: new Map<string, unknown>([["global", []], ["root", []], ["gone", []]]),
      toolEntryIndex: new Map<string, unknown>([["gone", new Map()]]),
      hydratedWindows: new Set(["global", "gone"]),
      streamingState: new Map<string, unknown>([["gone", {}]]),
      streamingThinking: new Map<string, unknown>([["gone", "x"]]),
      activeTools: new Map<string, unknown>([["gone", []]]),
      unreadCounts: new Map<string, number>([["gone", 3], ["root", 1]])
    };
    const res = pruneWindowState(maps, new Set(["root"]), "gone");
    expect(res.removed).toEqual(["gone"]);
    expect(res.activeWindow).toBe("global");
    for (const m of [maps.windowEntries, maps.toolEntryIndex, maps.streamingState, maps.streamingThinking, maps.activeTools, maps.unreadCounts]) {
      expect(m.has("gone")).toBe(false);
    }
    expect(maps.hydratedWindows.has("gone")).toBe(false);
    expect(maps.windowEntries.has("root")).toBe(true);
    expect(maps.unreadCounts.get("root")).toBe(1);
    expect(pruneWindowState(maps, new Set(["root"]), "root").activeWindow).toBe("root");
  });
});
