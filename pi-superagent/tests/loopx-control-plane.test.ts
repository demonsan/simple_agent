import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldRun } from "../src/core/admission.js";
import { detectScopeConflicts } from "../src/core/conflict.js";
import { DEFAULT_SCOPE_LEASE_TTL_MS, type AgentNode, type InboxEvent, type ScopeLease } from "../src/core/model.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import { computeProgressFingerprint } from "../src/core/progress-fuse.js";
import { parseResumeCondition } from "../src/core/resume-conditions.js";
import { DEFAULT_CONTEXT_ENVELOPE_BYTES, MemoryStore } from "../src/memory/memory.js";
import type { CreateAdapterContext, SessionRunResult } from "../src/runtime/session-adapter.js";
import { SuperAgentStore } from "../src/store/sqlite.js";
import { createAgentToolsExtension } from "../src/tools/agent-tools.js";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const project = fileURLToPath(new URL("../", import.meta.url));
const dirs: string[] = [];
const runtimes = new Set<SuperAgentOrchestrator>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  const shutdown = Promise.all([...runtimes].map((orch) => orch.stop()));
  await vi.advanceTimersByTimeAsync(1_001);
  await shutdown;
  runtimes.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(project, ".loopx-test-"));
  dirs.push(dir);
  return dir;
}

function setup(dir = tempDir(), run: (text: string, signal?: AbortSignal) => Promise<SessionRunResult> = async () => ({ assistantText: "" })) {
  const prompt = vi.fn(run);
  const create = vi.fn(async ({ node }: CreateAdapterContext) => ({
    agentId: node.id, prompt, steer: prompt, followUp: prompt, isStreaming: () => true,
    abort: async () => {}, dispose() {}
  }));
  const dbPath = path.join(dir, "superagent.sqlite");
  const orch = new SuperAgentOrchestrator({ stateDir: dir, dbPath }, { create });
  vi.spyOn(orch.billing, "ensurePricingLoaded").mockRejectedValue(new Error("Pricing disabled in tests"));
  runtimes.add(orch);
  const events = (): InboxEvent[] => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare("SELECT id FROM inbox ORDER BY rowid").all().map(({ id }) => orch.store.getInboxEvent(String(id))!);
    } finally {
      db.close();
    }
  };
  return { orch, dir, prompt, create, events };
}

async function close(orch: SuperAgentOrchestrator) {
  await orch.stop();
  runtimes.delete(orch);
}

function addChild(orch: SuperAgentOrchestrator, status: AgentNode["status"] = "idle", id = "child") {
  const { capabilities, budget } = orch.store.getAgent("root")!;
  const now = new Date().toISOString();
  const node: AgentNode = { id, name: id, rootId: "root", parentId: "root", depth: 1, blueprintId: null,
    systemPrompt: "Test agent", lifecycle: "ticket", status, capabilities, budget, scopePatterns: [], taskSummary: "test",
    createdAt: now, updatedAt: now };
  orch.store.saveAgent(node);
  return node;
}

function changeStatus(orch: SuperAgentOrchestrator, agentId: string, status: AgentNode["status"]) {
  const node = orch.store.getAgent(agentId)!;
  orch.store.saveAgent({ ...node, status, updatedAt: new Date().toISOString() });
}

function captureTools(node: AgentNode, host: SuperAgentOrchestrator) {
  type RegisteredTool = { name: string; execute(id: string, input: unknown): Promise<{ details: unknown }> };
  const tools = new Map<string, RegisteredTool>();
  let hook: (event: { toolName: string }) => unknown = () => undefined;
  createAgentToolsExtension(node, host)({
    on: (name: string, fn: typeof hook) => { if (name === "tool_call") hook = fn; },
    registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool)
  } as unknown as ExtensionAPI);
  return { tools, hook: (toolName: string) => hook({ toolName }) };
}

describe("progress observation and repeat fuse", () => {
  it("hashes canonical summaries and nested details with optional stable keys", () => {
    const options = { progressClass: "unchanged", fingerprintKeys: ["result", "result"] } as const;
    const opts = { ...options, fingerprintKeys: [...options.fingerprintKeys] };
    const fingerprint = computeProgressFingerprint("progress", "  e\u0301 \t result", { elapsed: 1, result: { z: "a  b", a: [1, false] } }, opts);
    expect(fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(computeProgressFingerprint("progress", "é result", { result: { a: [1, false], z: "a b" }, elapsed: 2 }, opts)).toBe(fingerprint);
    expect(computeProgressFingerprint("progress", "é result", { result: { a: [false, 1], z: "a b" } }, opts)).not.toBe(fingerprint);
    expect(computeProgressFingerprint("milestone", "é result", { result: { a: [1, false], z: "a b" } }, opts)).not.toBe(fingerprint);
    expect(computeProgressFingerprint("progress", "é result", { result: { a: [1, false], z: "a b" } }, { ...opts, progressClass: "advanced" })).not.toBe(fingerprint);
  });

  it("trips on the second identical tool report across restart and escalates exactly once per stall", async () => {
    const first = setup();
    await first.orch.start();
    const child = addChild(first.orch);
    const params = { kind: "progress", summary: "Still searching", details: { state: "same", elapsed: 1 }, fingerprintKeys: ["state"] };
    const original = await captureTools(child, first.orch).tools.get("sa_report")!.execute("r1", params);
    expect(original.details).toMatchObject({ ok: true, repeatFuseTriggered: false });
    await vi.advanceTimersByTimeAsync(0);
    await close(first.orch);

    const next = setup(first.dir);
    await next.orch.start();
    const report = captureTools(child, next.orch).tools.get("sa_report")!;
    const repeated = await report.execute("r2", { ...params, details: { state: "same", elapsed: 2 } });
    expect(repeated.details).toEqual({ ...original.details as object, repeatFuseTriggered: true });
    expect((await report.execute("r2", params)).details).toEqual(repeated.details);
    expect((await report.execute("r3", params)).details).toMatchObject({ repeatFuseTriggered: false });
    await vi.advanceTimersByTimeAsync(0);
    const escalations = next.events().filter((event) => event.payload.repeatFuseTriggered);
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ priority: "human", targetAgentId: "root", status: "done" });
    expect(next.prompt.mock.calls.map(([text]) => text).join("\n")).toContain("forced replan required");
  });

  it("counts consecutive unchanged classes across different fingerprints and rearms after progress", async () => {
    const { orch } = setup();
    await orch.start();
    const child = addChild(orch);
    const report = (summary: string, progressClass: "unchanged" | "advanced") => orch.report(child.id, "progress", summary, undefined, undefined, { progressClass });
    const a = await report("Tried A", "unchanged");
    const b = await report("Tried B", "unchanged");
    expect(b.fingerprint).not.toBe(a.fingerprint);
    expect(b.repeatFuseTriggered).toBe(true);
    expect((await report("Tried C", "unchanged")).repeatFuseTriggered).toBe(false);
    await report("Found a lead", "advanced");
    expect((await report("Tried D", "unchanged")).repeatFuseTriggered).toBe(false);
    expect((await report("Tried E", "unchanged")).repeatFuseTriggered).toBe(true);
  });
});

describe("zero-call admission", () => {
  it("returns each decision deterministically and preserves parent steering and approval responses", () => {
    const event = { kind: "timer", source: "timer", payload: {} } as const;
    expect(shouldRun({ status: "idle", event, checkKind: "monitor", snapshot: "a" })).toBe("NORMAL_RUN");
    expect(shouldRun({ status: "idle", event, checkKind: "monitor", snapshot: "a", lastSettledSnapshot: "a" })).toBe("MONITOR_QUIET_SKIP");
    expect(shouldRun({ status: "idle", event, checkKind: "heartbeat", snapshot: "a", lastSettledSnapshot: "a" })).toBe("HEARTBEAT_SETTLED_SKIP");
    expect(shouldRun({ status: "waiting_approval", event })).toBe("BLOCKED_WAIT");
    expect(shouldRun({ status: "paused", event })).toBe("BLOCKED_WAIT");
    expect(shouldRun({ status: "stopped", event })).toBe("STOPPED_SKIP");
    expect(shouldRun({ status: "paused", event: { kind: "steer", source: "agent", payload: { fromParent: true } } })).toBe("NORMAL_RUN");
    expect(shouldRun({ status: "waiting_approval", event: { kind: "approval_response", source: "human", payload: {} } })).toBe("NORMAL_RUN");
  });

  it("finishes quiet monitor ticks without creating an adapter and wakes for child or artifact changes", async () => {
    const first = setup();
    await first.orch.start();
    const child = addChild(first.orch);
    const artifact = path.join(first.dir, "artifact");
    const tool = captureTools(first.orch.store.getAgent("root")!, first.orch).tools.get("sa_timer_set")!;
    await tool.execute("timer", { kind: "schedule", checkKind: "monitor", intervalMs: 2_000, delayMs: 2_000,
      trackedArtifacts: [artifact], label: "Check team", message: "Look for changes" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(first.prompt).toHaveBeenCalledTimes(1);
    await close(first.orch);

    const next = setup(first.dir);
    await next.orch.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.create).not.toHaveBeenCalled();
    expect(next.prompt).not.toHaveBeenCalled();
    expect(next.events().filter((event) => event.kind === "timer").map((event) => event.status)).toEqual(["done", "done"]);
    changeStatus(next.orch, child.id, "completed");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.prompt).toHaveBeenCalledTimes(1);
    fs.writeFileSync(artifact, "new artifact");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.prompt).toHaveBeenCalledTimes(2);
    fs.appendFileSync(artifact, " larger");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.prompt).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.prompt).toHaveBeenCalledTimes(3);
  });

  it("does not settle a failed heartbeat and preserves blocked and stopped delivery semantics", async () => {
    const { orch, events, prompt } = setup(undefined, vi.fn()
      .mockRejectedValueOnce(new Error("first check failed"))
      .mockResolvedValue({ assistantText: "" }));
    await orch.start();
    const worker = addChild(orch);
    orch.setTimer(worker.id, { kind: "schedule", intervalMs: 2_000, delayMs: 2_000, label: "heartbeat", message: "check" });
    const ticks = () => events().filter((event) => event.kind === "timer");
    const timerCalls = () => prompt.mock.calls.filter(([text]) => text.startsWith("[Timer Fired: heartbeat]")).length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ticks()[0].status).toBe("failed");
    changeStatus(orch, worker.id, "waiting_approval");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timerCalls()).toBe(1);
    expect(ticks()[1]).toMatchObject({ status: "pending", attempts: 0 });
    changeStatus(orch, worker.id, "idle");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timerCalls()).toBe(2);
    expect(ticks()[1].status).toBe("done");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timerCalls()).toBe(2);
    expect(ticks().slice(1).every((tick) => tick.status === "done")).toBe(true);
    changeStatus(orch, worker.id, "stopped");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ticks().at(-1)?.status).toBe("done");
    expect(timerCalls()).toBe(2);
  });

  it("admits a monitor when its ordinary inbox count changes", async () => {
    const { orch, events, prompt } = setup();
    await orch.start();
    orch.setTimer("root", { kind: "schedule", intervalMs: 2_000, delayMs: 2_000, label: "monitor", message: "check" });
    await vi.advanceTimersByTimeAsync(2_000);
    orch.store.enqueueInbox({ id: "in-backoff", source: "system", targetAgentId: "root", threadId: "root", kind: "message",
      priority: "normal", createdAt: new Date().toISOString(), status: "pending", nextAttemptAt: START + 20_000, payload: {} });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events().find((event) => event.id === "in-backoff")?.status).toBe("pending");
    expect(prompt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prompt).toHaveBeenCalledTimes(2);
  });
});

describe("typed dependency waits", () => {
  it("atomically fires an agent_done wait and deduplicates registration and wakeup", async () => {
    const { orch, events, prompt } = setup();
    await orch.start();
    const child = addChild(orch, "running");
    const tool = captureTools(orch.store.getAgent("root")!, orch).tools.get("sa_wait_condition")!;
    const registration = { resumeWhen: `agent_done:${child.id}`, message: "Review child output" };
    const { details } = await tool.execute("wait1", registration);
    const { id } = details as { id: string };
    expect((await tool.execute("wait1", registration)).details).toEqual(details);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prompt).not.toHaveBeenCalled();
    expect(orch.store.getResumeWait(id)?.status).toBe("pending");
    changeStatus(orch, child.id, "completed");
    const enqueue = vi.spyOn(orch.store, "enqueueInbox").mockImplementationOnce(() => { throw new Error("simulated enqueue failure"); });
    await expect(orch.pollTimers()).rejects.toThrow("simulated enqueue failure");
    expect(orch.store.getResumeWait(id)?.status).toBe("pending");
    expect(events()).toHaveLength(0);
    enqueue.mockRestore();
    expect(await orch.pollTimers()).toBe(1);
    expect(await orch.pollTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getResumeWait(id)).toMatchObject({ status: "fired", firedAt: START + 2_000 });
    expect(events().filter((event) => event.payload.waitId === id)).toHaveLength(1);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Review child output"), expect.any(AbortSignal));
  });

  it("fires file waits after restart for appearance and for changes to an existing file", async () => {
    const first = setup();
    await first.orch.start();
    const missing = path.join(first.dir, "missing:artifact");
    const existing = path.join(first.dir, "present");
    fs.writeFileSync(existing, "baseline");
    const a = first.orch.waitCondition("root", `file_changed:${missing}`, "It appeared");
    const b = first.orch.waitCondition("root", `file_changed:${existing}`, "It grew");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(first.events()).toHaveLength(0);
    await close(first.orch);
    const next = setup(first.dir);
    await next.orch.start();
    fs.writeFileSync(missing, "exists");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(next.orch.store.getResumeWait(a.id)?.status).toBe("fired");
    expect(next.orch.store.getResumeWait(b.id)?.status).toBe("pending");
    fs.appendFileSync(existing, "-larger");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(next.orch.store.getResumeWait(b.id)?.status).toBe("fired");
    expect(next.events().map((event) => [event.payload.message, event.status])).toEqual([["It appeared", "done"], ["It grew", "done"]]);
  });

  it("observes a brief idle transition and respects timestamp boundaries", async () => {
    const { orch, events } = setup();
    await orch.start();
    const child = addChild(orch, "idle");
    const idle = orch.waitCondition("root", `agent_idle:${child.id}`, "child yielded");
    const due = new Date(START + 4_000).toISOString();
    const time = orch.waitCondition("root", `resume_at:${due}`, "deadline");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events()).toHaveLength(0);
    changeStatus(orch, child.id, "running");
    changeStatus(orch, child.id, "idle");
    changeStatus(orch, child.id, "running");
    expect(await orch.pollTimers(START + 3_999)).toBe(1);
    expect(orch.store.getResumeWait(idle.id)?.status).toBe("fired");
    expect(orch.store.getResumeWait(time.id)?.status).toBe("pending");
    expect(await orch.pollTimers(START + 4_000)).toBe(1);
    expect(orch.store.getResumeWait(time.id)?.status).toBe("fired");
    expect(parseResumeCondition(`resume_at:${START}`, project)).toEqual({ type: "resume_at", target: String(START) });
    expect(() => parseResumeCondition("resume_at:tomorrow", project)).toThrow("ISO");
    expect(() => parseResumeCondition("unknown:thing", project)).toThrow("Unknown");
    expect(() => parseResumeCondition("file_changed:", project)).toThrow("target");
  });
});

describe("progressive context", () => {
  it("keeps unchanged section bodies out of the delta and signals removals", () => {
    const memory = new MemoryStore(tempDir());
    const options = { agentId: "worker", isOrchestrator: true };
    memory.writeInstructions("Original instructions");
    memory.writeKnowledge("cache", "Keep this digest stable");
    memory.writeAgentProgress("worker", "Original checkpoint");
    const original = memory.computeContextDigests(options);
    expect(original.instructions).toMatch(/^[0-9a-f]{64}$/);
    memory.writeAgentProgress("worker", "New checkpoint");
    memory.deleteKnowledge("cache");
    const delta = memory.buildContextPrompt({ ...options, previousDigests: original });
    expect(delta).toContain(`[unchanged digest:${original.instructions.slice(0, 8)}]`);
    expect(delta).toContain("New checkpoint");
    expect(delta).not.toContain("Original instructions");
    expect(delta).not.toContain("Original checkpoint");
    expect(delta).toMatch(/## Knowledge Index[^\n]*\n\[removed\]/);
    expect(memory.computeContextDigests(options).instructions).toBe(original.instructions);
    const sparse = memory.buildContextEnvelope({ ...options, omitUnchanged: true }, original);
    expect(sparse.changed).toBe(true);
    expect(sparse.prompt).toContain("New checkpoint");
    expect(sparse.prompt).toMatch(/## Knowledge Index[^\n]*\n\[removed\]/);
    expect(sparse.prompt).not.toContain("[unchanged digest:");
    expect(memory.buildContextEnvelope({ ...options, omitUnchanged: true }, sparse.digests)).toEqual({
      prompt: "", changed: false, digests: sparse.digests
    });
  });

  it("shares the 8192 byte budget across oversized Unicode sections with recovery pointers", () => {
    const memory = new MemoryStore(tempDir());
    memory.writeInstructions("Instructions start\n" + "🧪列".repeat(4_000));
    memory.writeAgentProgress("worker", "Progress start\n" + "🛠️记".repeat(3_000));
    const options = { agentId: "worker", isOrchestrator: false };
    const full = memory.buildContextPrompt(options);
    expect(Buffer.byteLength(full)).toBeLessThanOrEqual(DEFAULT_CONTEXT_ENVELOPE_BYTES);
    expect(Buffer.byteLength(full)).toBeGreaterThan(8_000);
    expect(full).not.toContain("\uFFFD");
    expect(full).toContain("Instructions start");
    expect(full).toContain("Progress start");
    expect(full).toContain("sa_memory_read section='instructions'");
    expect(full).toContain("sa_memory_read section='progress'");
    expect(memory.buildContextPrompt(options, memory.computeContextDigests(options))).not.toContain("🧪");
  });

  it("includes delivered outbox messages only in the initial system prompt", async () => {
    const { orch, create, prompt } = setup();
    const recordDelivery = (id: string, body: string) => {
      orch.store.enqueueOutbox({ id, agentId: "root", level: "info", title: "Status", body,
        status: "pending", createdAt: new Date().toISOString() });
      orch.store.markOutboxDelivered(id);
    };
    await orch.start();
    orch.memory.writeInstructions("An instruction to remember");
    orch.memory.writeKnowledge("cache", "Existing topic");
    orch.memory.writeAgentProgress("root", "Existing checkpoint");
    recordDelivery("initial", "Already delivered before adapter creation");
    const readDelivered = vi.spyOn(orch.store, "listRecentDeliveredOutbox");

    await orch.handleHumanInput("first turn");
    await vi.advanceTimersByTimeAsync(0);
    const systemPrompt = create.mock.calls[0][0].systemPrompt;
    expect(systemPrompt.match(/## Recent Messages Sent to Human/g)).toHaveLength(1);
    expect(systemPrompt).toContain("Already delivered before adapter creation");
    expect(prompt.mock.calls[0][0]).toBe("first turn");

    recordDelivery("later", "Delivered between turns");
    await orch.handleHumanInput("second turn");
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(readDelivered).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[1][0]).toBe("second turn");
    expect(orch.readMemory("root", "past_messages")).toContain("Delivered between turns");
  });

  it("appends only the changed knowledge index to a reused adapter", async () => {
    const { orch, create, prompt } = setup();
    await orch.start();
    orch.memory.writeInstructions("An instruction to remember");
    orch.memory.writeKnowledge("cache", "Existing topic");
    orch.memory.writeAgentProgress("root", "Existing checkpoint");
    await orch.handleHumanInput("first turn");
    await vi.advanceTimersByTimeAsync(0);

    orch.memory.writeKnowledge("delta", "New topic");
    await orch.handleHumanInput("second turn");
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[1][0]).toBe([
      "second turn", "", "[Memory context update]",
      "## Knowledge Index (pull details with sa_memory_read section='knowledge')",
      "- cache: Existing topic", "- delta: New topic"
    ].join("\n"));

    await orch.handleHumanInput("third turn");
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt.mock.calls[2][0]).toBe("third turn");
  });
});

describe("scope lease TTL and epoch fencing", () => {
  const lease = (repoRoot: string): ScopeLease => ({ id: "legacy", agentId: "worker", repoRoot, patterns: ["data/**"],
    mode: "write", active: true, createdAt: new Date(START).toISOString() });

  it("migrates legacy scope leases, persists epochs and fences stale writes and releases", () => {
    const dir = tempDir();
    const dbPath = path.join(dir, "legacy.sqlite");
    const old = lease(dir);
    let db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE scope_leases (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, repo_root TEXT NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL)");
    db.prepare("INSERT INTO scope_leases VALUES (?, ?, ?, 1, ?)").run(old.id, old.agentId, old.repoRoot, JSON.stringify(old));
    db.close();
    let store = new SuperAgentStore(dbPath);
    try {
      const [migrated] = store.listActiveScopeLeases(dir);
      const deadline = START + DEFAULT_SCOPE_LEASE_TTL_MS;
      expect(migrated).toMatchObject({ leaseEpoch: 1, expiresAt: deadline });
      expect(store.expireScopeLeases(deadline)).toBe(0);
      expect(detectScopeConflicts(dir, ["data/file"], "write", [migrated], undefined, deadline).hasWriteConflict).toBe(true);
      expect(detectScopeConflicts(dir, ["data/file"], "write", [migrated], undefined, deadline + 1).hasWriteConflict).toBe(false);
      expect(store.expireScopeLeases(deadline + 1)).toBe(1);
      expect(store.saveScopeLease({ ...migrated, expiresAt: deadline + 100 }, deadline + 1)).toBeUndefined();
      const current = store.saveScopeLease({ ...old, id: "new" }, deadline + 1)!;
      expect(current.leaseEpoch).toBeGreaterThan(migrated.leaseEpoch);
      store.close();
      store = new SuperAgentStore(dbPath);
      const staleFence = { id: current.id, leaseEpoch: migrated.leaseEpoch };
      expect(store.saveScopeLease({ ...current, ...staleFence })).toBeUndefined();
      expect(store.releaseAgentScopeLeases(old.agentId, [staleFence])).toBe(0);
      expect(store.renewAgentScopeLeases(old.agentId, [staleFence])).toBe(false);
      expect(store.scopeLeasesAreCurrent(old.agentId, [current])).toBe(true);
      expect(store.releaseAgentScopeLeases(old.agentId, [current])).toBe(1);
    } finally {
      store.close();
    }
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare("SELECT active FROM scope_leases WHERE id = ?").get(old.id)?.active).toBe(0);
    } finally {
      db.close();
    }
  });

  it("renews current turn fences, blocks stale write tools and frees expired scopes on the poll", async () => {
    let finish!: (reply: SessionRunResult) => void;
    const hold = new Promise<SessionRunResult>((resolve) => { finish = resolve; });
    const { orch, dir, prompt } = setup(undefined, () => hold);
    await orch.start();
    const root = orch.store.getAgent("root")!;
    root.budget.timeoutMs = 2 * DEFAULT_SCOPE_LEASE_TTL_MS;
    orch.store.saveAgent(root);
    const old = orch.claimScope(root.id, dir, ["data/**"], "write").lease!;
    const worker = addChild(orch);
    const hook = captureTools(root, orch).hook;
    expect(hook("write")).toBeUndefined();
    await orch.handleHumanInput("start writing");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(orch.store.listActiveScopeLeases(dir)[0]).toMatchObject({ leaseEpoch: old.leaseEpoch, expiresAt: START + 2_000 + DEFAULT_SCOPE_LEASE_TTL_MS });
    const signal = prompt.mock.calls[0][1]!;
    const afterExpiry = START + 2_001 + DEFAULT_SCOPE_LEASE_TTL_MS;
    vi.setSystemTime(afterExpiry);
    expect(hook("edit")).toMatchObject({ block: true });
    expect(hook("read")).toBeUndefined();
    await orch.pollTimers();
    expect(signal.aborted).toBe(true);
    expect(orch.store.listActiveScopeLeases(dir)).toEqual([]);
    const next = orch.claimScope(worker.id, dir, ["data/**"], "write").lease!;
    expect(next.leaseEpoch).toBeGreaterThan(old.leaseEpoch);
    expect(orch.releaseScope(root.id, [old]).released).toBe(0);
    expect(orch.store.scopeLeasesAreCurrent(worker.id, [next])).toBe(true);
    finish({ assistantText: "" });
    await vi.advanceTimersByTimeAsync(0);
    expect(hook("bash")).toMatchObject({ block: true });
  });

  it("keeps a late turn from releasing its successor's scope lease", async () => {
    let resumeOld!: () => void;
    let finishNew!: () => void;
    const oldWork = new Promise<void>((resolve) => { resumeOld = resolve; });
    const newWork = new Promise<void>((resolve) => { finishNew = resolve; });
    let lateResult: { released: number; writeError?: string } | undefined;
    const { orch, dir, prompt } = setup(undefined, async (text) => {
      if (text === "old turn") {
        await oldWork;
        lateResult = { released: orch.releaseScope("root").released, writeError: orch.scopeWriteError("root") };
      } else {
        await newWork;
      }
      return { assistantText: "" };
    });
    await orch.start();
    const root = orch.store.getAgent("root")!;
    root.budget.timeoutMs = 2 * DEFAULT_SCOPE_LEASE_TTL_MS;
    orch.store.saveAgent(root);
    const old = orch.claimScope("root", dir, ["data/**"], "write").lease!;
    await orch.handleHumanInput("old turn");
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(old.expiresAt! + 1);
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(1_001);
    const successor = orch.claimScope("root", dir, ["data/**"], "write").lease!;
    await orch.handleHumanInput("new turn");
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt.mock.calls.map(([text]) => text)).toEqual(["old turn", "new turn"]);
    expect(orch.scopeWriteError("root")).toBeUndefined();
    resumeOld();
    await vi.advanceTimersByTimeAsync(0);
    expect(lateResult).toMatchObject({ released: 0, writeError: expect.stringContaining("no longer owns") });
    expect(orch.store.scopeLeasesAreCurrent("root", [successor])).toBe(true);
    finishNew();
  });

  it("stops a turn writing after it releases its lease until it acquires a new epoch", async () => {
    const errors: Array<string | undefined> = [];
    const { orch, dir } = setup(undefined, async () => {
      errors.push(orch.scopeWriteError("root"));
      orch.releaseScope("root");
      errors.push(orch.scopeWriteError("root"));
      orch.claimScope("root", dir, ["data/**"], "write");
      errors.push(orch.scopeWriteError("root"));
      return { assistantText: "" };
    });
    await orch.start();
    const first = orch.claimScope("root", dir, ["data/**"], "write").lease!;
    await orch.handleHumanInput("claim and release");
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([undefined, expect.stringContaining("was released"), undefined]);
    expect(orch.store.listActiveScopeLeases(dir)[0].leaseEpoch).toBeGreaterThan(first.leaseEpoch);
  });
});
