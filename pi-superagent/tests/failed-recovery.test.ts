import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentNode } from "../src/core/model.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type { AgentSessionAdapter } from "../src/runtime/session-adapter.js";

const dirs: string[] = [];
const orchestrators = new Set<SuperAgentOrchestrator>();
const failure = new Error("Unrecoverable adapter error");

function createHarness(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "failed-recovery-"))) {
  dirs.push(stateDir);
  const adapters = new Map<string, ReturnType<typeof createAdapter>[]>();

  function createAdapter(agentId: string) {
    let wedged = false;
    const adapter = {
      agentId,
      isStreaming: () => false,
      steer: async () => {},
      followUp: async () => {},
      abort: vi.fn(async () => {}),
      dispose: vi.fn(),
      prompt: vi.fn(async (text: string) => {
        if (text.startsWith("fail this turn")) {
          if (agentId !== "root") {
            expect(orch.claimScope(agentId, stateDir, ["src/**"], "write").ok).toBe(true);
            expect(orch.store.listActiveScopeLeases(stateDir)).toHaveLength(1);
          }
          wedged = true;
        }
        if (wedged) throw failure;
        return { assistantText: `Reply from ${agentId}` };
      })
    } satisfies AgentSessionAdapter;
    adapters.set(agentId, [...(adapters.get(agentId) ?? []), adapter]);
    return adapter;
  }

  const orch = new SuperAgentOrchestrator({ stateDir }, {
    create: async ({ node }) => createAdapter(node.id)
  });
  vi.spyOn(orch.billing, "ensurePricingLoaded").mockRejectedValue(new Error("Pricing disabled in tests"));
  orchestrators.add(orch);
  return { orch, stateDir, adapters };
}

afterEach(async () => {
  try {
    await Promise.all([...orchestrators].map((orch) => orch.stop()));
  } finally {
    orchestrators.clear();
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function setStatus(orch: SuperAgentOrchestrator, id: string, status: AgentNode["status"]): void {
  const node = orch.store.getAgent(id)!;
  orch.store.saveAgent({ ...node, status });
}

async function spawnChild(orch: SuperAgentOrchestrator, lifecycle: AgentNode["lifecycle"] = "ticket", task = "Initial task") {
  const result = await orch.spawnAgent("root", { systemPrompt: "Child agent", task, lifecycle, capabilities: { canSpawnSub: true } });
  expect(result.ok).toBe(true);
  await orch.waitForIdle();
  return result.agent!.id;
}

describe("failed agent recovery", () => {
  it("requeues a malformed SSE response and keeps the child idle", async () => {
    const { orch, adapters } = createHarness();
    await orch.start();
    const id = await spawnChild(orch);
    const message = "Error reading response: malformed server-sent event JSON.";
    adapters.get(id)![0].prompt.mockRejectedValueOnce(new Error(message));

    const result = await orch.sendHumanMessage(id, "Continue the child task");
    await orch.waitForIdle();
    expect(orch.store.getInboxEvent(result.eventId!)).toMatchObject({
      status: "pending", attempts: 1, error: message
    });
    expect(orch.store.getAgent(id)?.status).toBe("idle");
  });

  it("keeps root responsive after a fatal turn, preserves the error, and replaces the wedged adapter", async () => {
    const { orch, adapters } = createHarness();
    await orch.start();

    const failed = await orch.handleHumanInput("fail this turn");
    await orch.waitForIdle();
    expect(orch.store.getInboxEvent(failed.eventId)).toMatchObject({ status: "failed", attempts: 1, error: failure.message });
    expect(orch.store.getAgent("root")).toMatchObject({
      status: "idle", lastReport: { kind: "failed", summary: String(failure), at: expect.any(String) }
    });
    expect(orch.store.listPendingOutbox()).toContainEqual(expect.objectContaining({ agentId: "root", level: "error", body: failure.message }));
    const [broken] = adapters.get("root")!;
    expect(broken.abort).toHaveBeenCalledWith({ discardQueued: true });
    expect(broken.dispose).toHaveBeenCalledTimes(1);

    const next = await orch.handleHumanInput("Next message");
    await orch.waitForIdle();
    expect(orch.store.getInboxEvent(next.eventId)).toMatchObject({ status: "done" });
    expect(orch.store.getAgent("root")).toMatchObject({ status: "idle", lastReport: { kind: "failed", summary: String(failure) } });
    expect(orch.store.listPendingOutbox()).toContainEqual(expect.objectContaining({ agentId: "root", level: "info", body: "Reply from root" }));
    expect(broken.prompt).toHaveBeenCalledTimes(1);
    expect(adapters.get("root")?.[1].prompt).toHaveBeenCalledWith(expect.stringContaining("Next message"), expect.any(AbortSignal));
  });

  it.each(["failed", "stopped", "completed"] as const)("recovers a persisted %s root on cold start", async (status) => {
    const first = createHarness();
    await first.orch.start();
    setStatus(first.orch, "root", status);
    await first.orch.stop();
    orchestrators.delete(first.orch);

    const { orch } = createHarness(first.stateDir);
    expect(orch.store.getAgent("root")?.status).toBe(status);
    expect((await orch.start()).status).toBe("idle");
    expect(orch.store.getAgent("root")?.status).toBe("idle");
    const result = await orch.handleHumanInput("After restart");
    await orch.waitForIdle();
    expect(orch.store.getInboxEvent(result.eventId)?.status).toBe("done");
  });

  it.each([
    { lifecycle: "always_on", expectedStatus: "idle", leaseCount: 1 },
    { lifecycle: "ticket", expectedStatus: "failed", leaseCount: 0 },
    { lifecycle: "ephemeral", expectedStatus: "failed", leaseCount: 0 }
  ] as const)("routes a fatal $lifecycle child turn to its parent and settles it as $expectedStatus", async ({ lifecycle, expectedStatus, leaseCount }) => {
    const { orch, adapters, stateDir } = createHarness();
    await orch.start();
    const id = await spawnChild(orch, lifecycle, "fail this turn");
    expect(orch.store.getAgent(id)).toMatchObject({ status: expectedStatus, lastReport: { kind: "failed", summary: String(failure) } });
    expect(orch.store.listActiveScopeLeases(stateDir)).toHaveLength(leaseCount);
    expect(adapters.get(id)?.[0].dispose).toHaveBeenCalledTimes(1);
    expect(adapters.get("root")?.[0].prompt).toHaveBeenCalledWith(
      expect.stringContaining(`[Child Report from ${id} | failed]\n${failure.message}`), expect.any(AbortSignal)
    );
  });

  it.each(["fallback", "direct"] as const)("revives a failed root through %s human input", async (route) => {
    const { orch, adapters } = createHarness();
    await orch.start();
    await orch.handleHumanInput("Warm up root");
    await orch.waitForIdle();
    const [stale] = adapters.get("root")!;
    setStatus(orch, "root", "failed");

    const result = route === "fallback"
      ? await orch.handleHumanInput("Recover root")
      : await orch.sendHumanMessage("root", "Recover root");
    expect(result.routedTo).toBe("root");
    if (route === "direct") expect(result).toMatchObject({ ok: true, revived: true });
    await orch.waitForIdle();
    expect(orch.store.getInboxEvent(result.eventId!)?.status).toBe("done");
    expect(stale.dispose).toHaveBeenCalledTimes(1);
    expect(adapters.get("root")?.[1].prompt).toHaveBeenCalledWith(expect.stringContaining("Recover root"), expect.any(AbortSignal));
  });

  it.each([
    ["mention", "failed"], ["direct", "failed"], ["direct", "completed"],
    ["resume", "failed"], ["resume", "completed"], ["steer", "failed"]
  ] as const)("revives a %s target with status %s using a fresh adapter", async (route, status) => {
    const { orch, adapters } = createHarness();
    await orch.start();
    const id = await spawnChild(orch);
    const [stale] = adapters.get(id)!;
    // Simulate a persisted terminal state while an old adapter is still cached.
    setStatus(orch, id, status);
    const text = "Continue the child task";

    switch (route) {
      case "mention":
        expect(await orch.handleHumanInput(`@${id} ${text}`)).toMatchObject({ routedTo: id });
        break;
      case "direct":
        expect(await orch.sendHumanMessage(id, text)).toMatchObject({ ok: true, routedTo: id, revived: true });
        break;
      case "resume":
        expect(await orch.resumeAgent("root", id, text)).toEqual({ ok: true });
        break;
      case "steer":
        expect(await orch.steerAgent("root", id, text)).toEqual({ ok: true });
        break;
    }
    expect(stale.dispose).toHaveBeenCalledTimes(1);
    await orch.waitForIdle();
    expect(orch.store.getAgent(id)?.status).toBe("idle");
    expect(stale.prompt).toHaveBeenCalledTimes(1);
    expect(adapters.get(id)).toHaveLength(2);
    expect(adapters.get(id)?.[1].prompt).toHaveBeenCalledWith(expect.stringContaining(text), expect.any(AbortSignal));
  });

  it.each(["stopped", "completed"] as const)("still rejects steering a %s child", async (status) => {
    const { orch, adapters } = createHarness();
    await orch.start();
    const id = await spawnChild(orch);
    if (status === "stopped") expect((await orch.stopAgent("root", id, "Cancelled")).ok).toBe(true);
    else setStatus(orch, id, status);

    expect(await orch.steerAgent("root", id, "Do not run")).toMatchObject({ ok: false, error: expect.stringContaining(`status=${status}`) });
    await orch.waitForIdle();
    expect(orch.store.getAgent(id)?.status).toBe(status);
    expect(adapters.get(id)).toHaveLength(1);
    expect(adapters.get(id)?.[0].prompt).toHaveBeenCalledTimes(1);
  });
});
