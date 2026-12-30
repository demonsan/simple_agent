import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeSlashCommand } from "../src/cli/commands.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type { InboxEvent, OutboxMessage } from "../src/core/model.js";
import { PiAgentSessionAdapter } from "../src/runtime/pi-adapter.js";
import type { AgentSessionAdapter, SessionAdapterFactory, SessionRunResult } from "../src/runtime/session-adapter.js";
import { SuperAgentStore } from "../src/store/sqlite.js";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const project = fileURLToPath(new URL("../", import.meta.url));
const dirs: string[] = [];
const running = new Set<SuperAgentOrchestrator>();
const stateDirs = new WeakMap<SuperAgentOrchestrator, string>();
const stores = new Set<SuperAgentStore>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  const shutdown = Promise.all([...running].map((orch) => orch.stop()));
  await vi.advanceTimersByTimeAsync(1_001);
  await shutdown;
  running.clear();
  for (const store of stores) store.close();
  stores.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(project, ".durability-test-"));
  dirs.push(dir);
  return dir;
}

function openStore(filename = path.join(tempDir(), "inbox.sqlite")): SuperAgentStore {
  const store = new SuperAgentStore(filename);
  stores.add(store);
  return store;
}

function event(id: string, changes: Partial<InboxEvent> = {}): InboxEvent {
  return {
    id, targetAgentId: "root", threadId: "root", kind: "message", priority: "normal", source: "system",
    status: "pending", createdAt: new Date().toISOString(), payload: { text: id }, ...changes
  };
}

function inbox(orch: SuperAgentOrchestrator): InboxEvent[] {
  const db = new DatabaseSync(path.join(stateDirs.get(orch)!, "superagent.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT id FROM inbox ORDER BY rowid").all().map(({ id }) => orch.store.getInboxEvent(String(id))!);
  } finally {
    db.close();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function mockAdapter(agentId: string, prompt: AgentSessionAdapter["prompt"] = async () => ({ assistantText: "" })): AgentSessionAdapter {
  return { agentId, prompt, isStreaming: () => true, steer: async () => {}, followUp: async () => {}, abort: async () => {}, dispose() {} };
}

function makeOrch(options: {
  dir?: string;
  factory?: SessionAdapterFactory;
  onOutbox?: (msg: OutboxMessage) => void;
} = {}): SuperAgentOrchestrator {
  const stateDir = options.dir ?? tempDir();
  const orch = new SuperAgentOrchestrator({ stateDir, onOutbox: options.onOutbox },
    options.factory ?? { create: async ({ node }) => mockAdapter(node.id) });
  stateDirs.set(orch, stateDir);
  vi.spyOn(orch.billing, "ensurePricingLoaded").mockRejectedValue(new Error("Pricing disabled in durability tests"));
  running.add(orch);
  return orch;
}

async function start(orch: SuperAgentOrchestrator, timeoutMs?: number): Promise<void> {
  await orch.start(() => {
    if (timeoutMs === undefined) return;
    const root = orch.store.getAgent("root")!;
    root.budget.timeoutMs = timeoutMs;
    orch.store.saveAgent(root);
  });
  await vi.advanceTimersByTimeAsync(0);
}

async function stop(orch: SuperAgentOrchestrator): Promise<void> {
  await orch.stop();
  running.delete(orch);
}

describe("durable inbox leases", () => {
  it("migrates an existing inbox in place and repairs unleased processing rows", () => {
    const filename = path.join(tempDir(), "legacy.sqlite");
    const legacy = new DatabaseSync(filename);
    legacy.exec(`CREATE TABLE inbox (
      id TEXT PRIMARY KEY, priority TEXT NOT NULL, status TEXT NOT NULL,
      dedupe_key TEXT, created_at TEXT NOT NULL, data TEXT NOT NULL
    )`);
    const stranded = event("legacy", { status: "processing", dedupeKey: "legacy-key" });
    legacy.prepare("INSERT INTO inbox VALUES (?, ?, ?, ?, ?, ?)")
      .run(stranded.id, stranded.priority, stranded.status, stranded.dedupeKey!, stranded.createdAt, JSON.stringify(stranded));
    legacy.close();
    const store = openStore(filename);
    const reader = openStore(filename); // Migrating again is safe.
    expect(reader.getInboxEvent("legacy")).toMatchObject({ attempts: 0, maxAttempts: 5, leaseUntil: null, nextAttemptAt: null });
    expect(store.requeueExpiredInboxLeases(START)).toBe(1);
    expect(reader.getInboxEvent("legacy")).toMatchObject({ status: "pending", nextAttemptAt: START + 2_000 });
    expect(reader.claimNextInboxEvent(START + 1_999)).toBeUndefined();
    expect(reader.claimNextInboxEvent(START + 2_000, 50)).toMatchObject({ id: "legacy", attempts: 1, leaseUntil: START + 2_050 });
    expect(store.enqueueInbox(event("duplicate", { dedupeKey: "legacy-key" }))).toBe(false);
  });

  it("claims eligible human input first, respects the lease boundary and fences stale completion", () => {
    const store = openStore();
    for (const ev of [event("normal"), event("human", { priority: "human" }), event("future", { priority: "human", nextAttemptAt: START + 5_000 })]) {
      store.enqueueInbox(ev);
    }
    const first = store.claimNextInboxEvent(START, 10)!;
    expect(first).toMatchObject({ id: "human", attempts: 1, leaseUntil: START + 10 });
    expect(store.extendInboxLease(first.id, first.attempts, START + 20, START + 10)).toBe(true);
    expect(store.requeueExpiredInboxLeases(START + 20)).toBe(0);
    expect(store.finishInboxEvent(first.id, first.attempts, "done", undefined, START + 21)).toBe(false);
    expect(store.retryInboxEvent(first.id, first.attempts, "expired worker", START + 21)).toBeUndefined();
    expect(store.requeueExpiredInboxLeases(START + 21)).toBe(1);
    expect(store.getInboxEvent(first.id)).toMatchObject({ status: "pending", leaseUntil: null, nextAttemptAt: START + 2_021 });
    const normal = store.claimNextInboxEvent(START + 100)!;
    expect(normal.id).toBe("normal");
    expect(store.finishInboxEvent(normal.id, normal.attempts, "done")).toBe(true);
    expect(store.claimNextInboxEvent(START + 2_020)).toBeUndefined();
    const retry = store.claimNextInboxEvent(START + 2_021)!;
    expect(retry).toMatchObject({ id: first.id, attempts: 2 });
    expect(store.finishInboxEvent(first.id, first.attempts, "done")).toBe(false);
    expect(store.retryInboxEvent(first.id, first.attempts, "late error", START + 2_022)).toBeUndefined();
    expect(store.extendInboxLease(first.id, first.attempts, START + 100_000, START + 2_022)).toBe(false);
    expect(store.finishInboxEvent(retry.id, retry.attempts, "done")).toBe(true);
    expect(store.getInboxEvent(retry.id)).toMatchObject({ status: "done", leaseUntil: null, nextAttemptAt: null });
  });

  it("backs off exponentially and fails the fifth expired attempt permanently", () => {
    const store = openStore();
    store.enqueueInbox(event("bounded"));
    let now = START;
    for (const [i, delay] of [2_000, 4_000, 8_000, 16_000, null].entries()) {
      expect(store.claimNextInboxEvent(now, 10)).toMatchObject({ attempts: i + 1, maxAttempts: 5 });
      now += 11;
      expect(store.requeueExpiredInboxLeases(now)).toBe(1);
      if (delay) {
        expect(store.getInboxEvent("bounded")?.nextAttemptAt).toBe(now + delay);
        expect(store.claimNextInboxEvent(now + delay - 1)).toBeUndefined();
        now += delay;
      }
    }
    expect(store.getInboxEvent("bounded")).toMatchObject({
      status: "failed", attempts: 5, leaseUntil: null, nextAttemptAt: null,
      error: "Inbox processing lease expired; retry budget exhausted after 5 attempts"
    });
    expect(store.claimNextInboxEvent(now + 100_000)).toBeUndefined();
    expect(store.requeueExpiredInboxLeases(now + 100_000)).toBe(0);
  });

  it("caps exponential backoff at one minute when maxAttempts is raised", () => {
    const store = openStore();
    store.enqueueInbox(event("capped", { attempts: 7, maxAttempts: 20 }));
    expect(store.claimNextInboxEvent(START, 10)).toMatchObject({ attempts: 8 });
    store.requeueExpiredInboxLeases(START + 11);
    expect(store.getInboxEvent("capped")?.nextAttemptAt).toBe(START + 60_011);
  });

  it("sweeps and drains due retries on idle two-second poll ticks", async () => {
    const prompt = vi.fn(async () => ({ assistantText: "" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(orch);
    orch.store.enqueueInbox(event("expired-during-operation", { status: "processing", attempts: 1, leaseUntil: START - 1 }));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(orch.store.getInboxEvent("expired-during-operation")?.status).toBe("processing");
    await vi.advanceTimersByTimeAsync(1);
    expect(orch.store.getInboxEvent("expired-during-operation")).toMatchObject({ status: "pending", nextAttemptAt: START + 4_000 });
    expect(prompt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(orch.store.getInboxEvent("expired-during-operation")).toMatchObject({ status: "done", attempts: 2 });
  });
});

describe("inbox expiry", () => {
  it("expires queued reports, a fired wake, and pending waits for agents in a stopped subtree", async () => {
    const prompt = vi.fn(async (_text: string) => ({ assistantText: "read" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, node.id === "root" ? prompt : undefined) } });
    await start(orch);
    const parent = (await orch.spawnAgent("root", { systemPrompt: "parent", lifecycle: "ticket", task: "work" })).agent!;
    const grandchild = (await orch.spawnAgent("root", { systemPrompt: "grandchild", lifecycle: "ticket", task: "work" })).agent!;
    const bridge = (await orch.spawnAgent("root", { systemPrompt: "bridge", lifecycle: "ticket", task: "work" })).agent!;
    await vi.advanceTimersByTimeAsync(0);
    // Put the grandchild behind an already terminal intermediate node.
    orch.store.saveAgent({ ...orch.store.getAgent(bridge.id)!, parentId: parent.id, status: "completed" });
    orch.store.saveAgent({ ...orch.store.getAgent(grandchild.id)!, parentId: bridge.id });
    await orch.pauseAgent("root", "root", "hold delivery");
    const waits = [orch.waitCondition("root", `agent_idle:${parent.id}`, "parent idle"),
      orch.waitCondition("root", `agent_done:${parent.id}`, "parent done"),
      orch.waitCondition("root", `agent_idle:${grandchild.id}`, "grandchild idle"),
      orch.waitCondition("root", `agent_done:${grandchild.id}`, "grandchild done")];
    orch.store.saveAgent({ ...orch.store.getAgent(parent.id)!, status: "running" });
    orch.store.saveAgent({ ...orch.store.getAgent(parent.id)!, status: "idle" });
    expect(await orch.pollTimers()).toBe(1);
    expect(orch.store.getResumeWait(waits[0].id)?.status).toBe("fired");
    await Promise.all([orch.report(parent.id, "progress", "stale parent"), orch.report(grandchild.id, "progress", "stale descendant")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch).filter((ev) => ev.status === "pending")).toHaveLength(3);
    expect((await orch.stopAgent("root", parent.id, "cancelled")).stoppedIds).toEqual([parent.id, grandchild.id]);
    expect(waits.every((wait) => orch.store.getResumeWait(wait.id)?.status === "expired")).toBe(true);
    const expired = inbox(orch).filter((ev) => ev.status === "expired");
    expect(expired).toHaveLength(3);
    expect(expired.map((ev) => ev.payload.summary).filter(Boolean)).toEqual(["stale parent", "stale descendant"]);
    expect((await orch.report(grandchild.id, "progress", "late stale report")).ok).toBe(false);
    orch.store.saveAgent({ ...orch.store.getAgent("root")!, status: "idle" });
    expect(await orch.pollTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("fences a claimed stale report if its source stops during recipient setup", async () => {
    const setup = deferred<AgentSessionAdapter>();
    const prompt = vi.fn(async (_text: string) => ({ assistantText: "read" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => node.id === "root" ? setup.promise : mockAdapter(node.id) } });
    await start(orch);
    const child = (await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" })).agent!;
    await vi.advanceTimersByTimeAsync(0);
    await orch.report(child.id, "progress", "claimed stale report");
    await vi.advanceTimersByTimeAsync(0);
    const report = inbox(orch).find((ev) => ev.kind === "report")!;
    expect(report.status).toBe("processing");
    await orch.stopAgent("root", child.id, "cancelled before delivery");
    expect(orch.store.getInboxEvent(report.id)?.status).toBe("expired");
    setup.resolve(mockAdapter("root", prompt));
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(orch.store.getInboxEvent(report.id)?.status).toBe("expired");
  });

  it("expires an agent_done wake queued while root was consuming the matching ready report", async () => {
    const complete = deferred<{ assistantText: string }>();
    const prompt = vi.fn((_text: string) => complete.promise);
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, node.id === "root" ? prompt : undefined) } });
    await start(orch);
    const child = (await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" })).agent!;
    await vi.advanceTimersByTimeAsync(0);
    const wait = orch.waitCondition("root", `agent_done:${child.id}`, "redundant completed wake");
    await orch.report(child.id, "ready", "result ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(await orch.pollTimers()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    const wake = inbox(orch).find((ev) => ev.payload.waitId === wait.id)!;
    expect(wake.status).toBe("pending");
    complete.resolve({ assistantText: "received" });
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(wake.id)?.status).toBe("expired");
    expect(orch.store.getResumeWait(wait.id)?.status).toBe("expired");
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("deduplicates a later agent_idle wake only for the delivered report's source turn", async () => {
    const finishChild = deferred<{ assistantText: string }>();
    const prompt = vi.fn(async (_text: string) => ({ assistantText: "read" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id,
      node.id === "root" ? prompt : () => finishChild.promise) } });
    await start(orch);
    const child = (await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" })).agent!;
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getAgent(child.id)?.status).toBe("running");
    const wait = orch.waitCondition("root", `agent_idle:${child.id}`, "duplicate wake");
    await orch.report(child.id, "milestone", "checkpoint received");
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(orch.store.getResumeWait(wait.id)?.status).toBe("pending");
    finishChild.resolve({ assistantText: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await orch.pollTimers()).toBe(0);
    expect(orch.store.getResumeWait(wait.id)?.status).toBe("expired");
    expect(inbox(orch).some((ev) => ev.payload.waitId === wait.id)).toBe(false);

    const fresh = orch.waitCondition("root", `agent_idle:${child.id}`, "genuine next wake");
    await orch.steerAgent("root", child.id, "do new work");
    await vi.advanceTimersByTimeAsync(0);
    expect(await orch.pollTimers()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getResumeWait(fresh.id)?.status).toBe("fired");
    expect(prompt.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining("checkpoint received"), expect.stringContaining("genuine next wake")
    ]);
  });
});

describe("concurrent child report delivery", () => {
  it("keeps concurrent reports in SQLite while root steers, then acknowledges one combined turn", async () => {
    const busy = deferred<void>();
    const completion = deferred<void>();
    let listener!: (event: unknown) => void;
    let streaming = false;
    const complete = () => listener({ type: "message_end", message: {
      role: "assistant", stopReason: "stop", content: [{ type: "text", text: "completed" }]
    } });
    const prompt = vi.fn(async (text: string, opts?: { streamingBehavior?: string }) => {
      // Queue acceptance does not mean consumption. In particular, a late follow-up can be left behind.
      if (opts?.streamingBehavior) return;
      if (text === "busy root") {
        streaming = true;
        await busy.promise;
        streaming = false;
      }
      complete();
    });
    const sendCustomMessage = vi.fn(async (_message: { customType: string; content: string }, _options: { triggerTurn: boolean }) => {
      streaming = true;
      await completion.promise;
      streaming = false;
      complete();
    });
    const orch = makeOrch({ factory: { create: async ({ node }) => node.id !== "root" ? mockAdapter(node.id)
      : new PiAgentSessionAdapter(node.id, {
        get isStreaming() { return streaming; }, get isIdle() { return !streaming; }, prompt, sendCustomMessage,
        subscribe: (fn: typeof listener) => { listener = fn; return () => {}; },
        getLastAssistantText: () => "completed", dispose() {}, abort: async () => {}, clearQueue() {}
      } as unknown as AgentSession) } });
    await start(orch);
    const children = [];
    for (let i = 0; i < 4; i++) {
      const { agent } = await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" });
      children.push(agent!.id);
    }
    await vi.advanceTimersByTimeAsync(0);
    const initial = await orch.handleHumanInput("busy root");
    await vi.advanceTimersByTimeAsync(0);
    const reports = children.map((id, i) => orch.report(id, i === 3 ? "blocked" : "milestone", "same summary", {}, "same-key"));
    const [results, human] = await Promise.all([Promise.all(reports), orch.handleHumanInput("human steer")]);
    const [a, b, c] = results;
    expect(results.every((result) => result.ok)).toBe(true);
    expect(new Set([a.fingerprint, b.fingerprint, c.fingerprint]).size).toBe(1);
    await orch.report(children[0], "milestone", "duplicate must not enqueue", {}, "same-key");
    await vi.advanceTimersByTimeAsync(0);
    const rows = () => inbox(orch).filter((item) => item.kind === "report");
    const whileBusy = rows();
    const busyPrompts = prompt.mock.calls.map(([text, opts]) => [text, opts?.streamingBehavior]);
    const reportCallsWhileBusy = sendCustomMessage.mock.calls.length;

    busy.resolve();
    await vi.advanceTimersByTimeAsync(0);
    // The old drain marked the ignored follow-ups done when the unrelated root turn completed.
    expect(rows().filter((item) => item.status === "done")).toEqual([]);
    expect(whileBusy.map((item) => item.payload.fromAgentId)).toEqual(children);
    expect(whileBusy.map((item) => [item.status, item.attempts])).toEqual(children.map(() => ["pending", 0]));
    expect(busyPrompts).toEqual([["busy root", undefined], ["human steer", "steer"]]);
    expect(reportCallsWhileBusy).toBe(0);
    expect(orch.store.getInboxEvent(initial.eventId)?.status).toBe("done");
    expect(orch.store.getInboxEvent(human.eventId)?.status).toBe("done");
    const duringReport = await orch.handleHumanInput("human during report");
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(duringReport.eventId)).toMatchObject({ status: "pending", attempts: 0 });
    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    for (const child of children) {
      expect(sendCustomMessage).toHaveBeenCalledWith({
        customType: "superagent-child-report", content: expect.stringContaining(`[Child Report from ${child} |`), display: true
      }, { triggerTurn: true });
    }
    expect(rows().map((item) => [item.status, item.attempts])).toEqual(children.map(() => ["processing", 1]));
    completion.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(rows().map((item) => [item.status, item.attempts])).toEqual(children.map(() => ["done", 1]));
    expect(orch.store.getInboxEvent(duringReport.eventId)?.status).toBe("done");
    expect(prompt.mock.calls.map(([text, opts]) => [text, opts?.streamingBehavior]).at(-1)).toEqual(["human during report", undefined]);
  });

  it("folds ten queued progress reports into ready and settles the whole batch only after consumption", async () => {
    const completion = deferred<{ assistantText: string }>();
    const prompt = vi.fn((_text: string) => completion.promise);
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, node.id === "root" ? prompt : undefined) } });
    await start(orch);
    const { agent: child } = await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => orch.report(child!.id, "progress", `old update ${i}`)),
      orch.report(child!.id, "ready", "ready result")
    ]);
    await vi.advanceTimersByTimeAsync(0);
    const rows = () => inbox(orch).filter((ev) => ev.kind === "report");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0]).toEqual([expect.stringContaining("ready result\n(+10 earlier progress folded)"), expect.any(AbortSignal)]);
    expect(prompt.mock.calls[0][0]).not.toContain("old update");
    expect(rows()).toHaveLength(11);
    expect(rows().every((ev) => ev.status === "processing")).toBe(true);
    completion.resolve({ assistantText: "read" });
    await vi.advanceTimersByTimeAsync(0);
    expect(rows().every((ev) => ev.status === "done")).toBe(true);
  });

  it("preserves latest progress from a deeper agent, including progress posted after a milestone", async () => {
    const prompt = vi.fn(async (_text: string) => ({ assistantText: "read" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, node.id === "root" ? prompt : undefined) } });
    await start(orch);
    // A retired or pruned parent routes its child's reports to root.
    const report = (id: string, fromAgentId: string, kind: string, targetAgentId = "retired-parent") =>
      orch.store.enqueueInbox(event(id, { kind: "report", source: "agent", targetAgentId,
        payload: { fromAgentId, kind, summary: id } }));
    report("prior update", "grandchild", "progress");
    report("checkpoint", "grandchild", "milestone");
    report("stale trailing update", "grandchild", "progress");
    report("latest update", "grandchild", "progress");
    report("another agent update", "child", "progress", "root");
    orch.store.enqueueInbox(event("timer", { kind: "timer", source: "timer", payload: { label: "timer", message: "timer payload" } }));
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).toHaveBeenCalledTimes(1);
    const message = prompt.mock.calls[0][0];
    for (const summary of ["checkpoint\n(+1 earlier progress folded)", "latest update\n(+1 earlier progress folded)",
      "another agent update", "timer payload"]) expect(message).toContain(summary);
    expect(message).not.toMatch(/prior update|stale trailing update/);
    expect(inbox(orch).every((ev) => ev.status === "done" && ev.deliveredToAgentId === "root")).toBe(true);
  });

  it("retries every folded row after a run without a new assistant response, even past its nominal retry budget", async () => {
    let listener!: (event: unknown) => void;
    const sendCustomMessage = vi.fn(async () => {
      if (sendCustomMessage.mock.calls.length === 1) return;
      listener({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: "reply" } });
    });
    const orch = makeOrch({ factory: { create: async ({ node }) => new PiAgentSessionAdapter(node.id, {
      isIdle: true, isStreaming: false, sendCustomMessage, getLastAssistantText: () => "reply",
      subscribe: (fn: typeof listener) => { listener = fn; return () => {}; }, abort: async () => {}, clearQueue() {}, dispose() {}
    } as unknown as AgentSession) } });
    await start(orch);
    for (const kind of ["progress", "ready"]) {
      orch.store.enqueueInbox(event(kind, { kind: "report", source: "agent", maxAttempts: 1,
        payload: { fromAgentId: "child", kind, summary: kind } }));
    }
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch)).toMatchObject([ { status: "pending", attempts: 1 }, { status: "pending", attempts: 1 } ]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(inbox(orch)).toMatchObject([ { status: "done", attempts: 2 }, { status: "done", attempts: 2 } ]);
    expect(sendCustomMessage).toHaveBeenCalledTimes(2);
    expect(sendCustomMessage.mock.lastCall).toEqual([
      expect.objectContaining({ content: expect.stringContaining("(+1 earlier progress folded)") }), { triggerTurn: true }
    ]);
  });

  it("reclaims a report after an expired lease without accepting the old attempt's acknowledgement", () => {
    const store = openStore();
    store.enqueueInbox(event("crashed-report", { kind: "report", source: "agent", maxAttempts: 1 }));
    const crashed = store.claimNextInboxEvent(START, 10)!;
    expect(store.requeueExpiredInboxLeases(START + 11)).toBe(1);
    expect(store.getInboxEvent(crashed.id)).toMatchObject({ status: "pending", attempts: 1 });
    const replay = store.claimNextInboxEvent(START + 2_011, 10)!;
    expect(replay).toMatchObject({ id: crashed.id, attempts: 2 });
    expect(store.finishInboxEvent(crashed.id, crashed.attempts, "done", undefined, START + 2_012)).toBe(false);
    expect(store.finishInboxEvent(replay.id, replay.attempts, "done", undefined, START + 2_012)).toBe(true);
  });

  it("preserves a report when its parent is pruned and redirects it to root", async () => {
    const prompt = vi.fn(async () => ({ assistantText: "received" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(orch);
    const { agent: parent } = await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "work" });
    await vi.advanceTimersByTimeAsync(0);
    prompt.mockClear();
    orch.store.enqueueInbox(event("orphaned-report", { kind: "report", source: "agent", targetAgentId: parent!.id,
      payload: { fromAgentId: "child", kind: "ready", summary: "finished" } }));
    expect(orch.store.deleteAgent(parent!.id)).toBe(true);
    expect(orch.store.getInboxEvent("orphaned-report")?.status).toBe("pending");
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining("[Child Report from child | ready]"), expect.any(AbortSignal));
    expect(orch.store.getInboxEvent("orphaned-report")?.status).toBe("done");
  });
});

describe("turn deadlines and durable retry", () => {
  it("aborts a Pi stream at budget.timeoutMs, retries it and the attached steer, and only publishes the successful reply", async () => {
    const messages: OutboxMessage[] = [];
    const first = deferred<void>();
    let listener: (event: unknown) => void;
    const sessionPrompt = vi.fn(async (text: string, opts?: { streamingBehavior?: string }) => {
      if (opts?.streamingBehavior) return;
      if (sessionPrompt.mock.calls.length === 1) return first.promise;
      listener({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: `reply:${text}` } });
    });
    const abort = vi.fn(async () => first.resolve());
    const clearQueue = vi.fn();
    const orch = makeOrch({
      onOutbox: (msg) => messages.push(msg),
      factory: { create: async ({ node }) => new PiAgentSessionAdapter(node.id, {
        subscribe: (fn: typeof listener) => { listener = fn; return () => {}; },
        isStreaming: true, prompt: sessionPrompt, abort, clearQueue, getLastAssistantText: () => "recovered", dispose() {}
      } as unknown as AgentSession) }
    });
    await start(orch, 100);
    const initial = await orch.handleHumanInput("first");
    await vi.advanceTimersByTimeAsync(0);
    const steer = await orch.handleHumanInput("steer while streaming");
    await vi.advanceTimersByTimeAsync(99);
    expect(orch.store.getInboxEvent(initial.eventId)?.status).toBe("processing");
    expect(orch.store.getInboxEvent(steer.eventId)?.status).toBe("processing");
    expect(sessionPrompt.mock.calls[1]?.[1]?.streamingBehavior).toBe("steer");
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(clearQueue).toHaveBeenCalledTimes(2);
    expect(messages).toHaveLength(0);
    for (const { eventId } of [initial, steer]) {
      expect(orch.store.getInboxEvent(eventId)).toMatchObject({
        status: "pending", attempts: 1, nextAttemptAt: START + 2_100, error: "Agent turn timed out after 100 ms"
      });
    }
    await vi.advanceTimersByTimeAsync(1_900);
    expect(sessionPrompt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    for (const { eventId } of [initial, steer]) {
      expect(orch.store.getInboxEvent(eventId)).toMatchObject({ status: "done", attempts: 2 });
      expect(orch.store.getInboxEvent(eventId)?.error).toBeUndefined();
    }
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.every((msg) => msg.body === "recovered")).toBe(true);
  });

  it("leaves a steer unclaimed while Pi is in prompt preflight", async () => {
    const preflight = deferred<void>();
    const sessionPrompt = vi.fn(async (text: string) => { if (text === "first") await preflight.promise; });
    const orch = makeOrch({ factory: { create: async ({ node }) => new PiAgentSessionAdapter(node.id, {
      isStreaming: false, prompt: sessionPrompt, subscribe: () => () => {}, dispose() {}
    } as unknown as AgentSession) } });
    await start(orch);
    await orch.handleHumanInput("first");
    const steer = await orch.handleHumanInput("after preflight");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionPrompt).toHaveBeenCalledTimes(1);
    expect(orch.store.getInboxEvent(steer.eventId)).toMatchObject({ status: "pending", attempts: 0 });
    preflight.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionPrompt).toHaveBeenCalledTimes(2);
    expect(orch.store.getInboxEvent(steer.eventId)).toMatchObject({ status: "done", attempts: 1 });
  });

  it("acknowledges and publishes both replies when Pi starts a steer just after the first run settles", async () => {
    const replies: string[] = [];
    const primary = deferred<void>();
    const secondary = deferred<void>();
    let listener: (event: unknown) => void;
    let lastReply = "";
    const sessionPrompt = vi.fn(async (text: string, opts: { preflightResult: (disposition: string) => void }) => {
      await (text === "first" ? primary.promise : secondary.promise);
      opts.preflightResult("started");
      lastReply = `reply:${text}`;
      listener({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: lastReply } });
    });
    const orch = makeOrch({ onOutbox: (msg) => replies.push(msg.body), factory: { create: async ({ node }) => new PiAgentSessionAdapter(node.id, {
      isStreaming: true, prompt: sessionPrompt, subscribe: (fn: typeof listener) => { listener = fn; return () => {}; },
      getLastAssistantText: () => lastReply, dispose() {}
    } as unknown as AgentSession) } });
    await start(orch);
    const first = await orch.handleHumanInput("first");
    const late = await orch.handleHumanInput("late");
    await vi.advanceTimersByTimeAsync(0);
    primary.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(0);
    expect(orch.store.getInboxEvent(late.eventId)?.status).toBe("processing");
    secondary.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toEqual(["reply:first", "reply:late"]);
    expect(orch.store.getInboxEvent(first.eventId)?.status).toBe("done");
    expect(orch.store.getInboxEvent(late.eventId)?.status).toBe("done");
  });

  it("honors a turn budget longer than the default inbox lease without replaying a live turn", async () => {
    const work = deferred<SessionRunResult>();
    const prompt = vi.fn(() => work.promise);
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(orch, 45_000);
    const { eventId } = await orch.handleHumanInput("long prompt");
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(eventId)?.leaseUntil).toBe(START + 30_000);
    await vi.advanceTimersByTimeAsync(36_000);
    expect(orch.store.getInboxEvent(eventId)).toMatchObject({ status: "processing", attempts: 1, leaseUntil: START + 50_000 });
    expect(prompt).toHaveBeenCalledTimes(1);
    work.resolve({ assistantText: "ok" });
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(eventId)).toMatchObject({ status: "done", attempts: 1, leaseUntil: null });
  });

  it("evicts an adapter whose abort also hangs and ignores its late result", async () => {
    const hanging = deferred<SessionRunResult>();
    const dispose = vi.fn();
    const messages: OutboxMessage[] = [];
    const create = vi.fn()
      .mockResolvedValueOnce({ ...mockAdapter("root", () => hanging.promise), abort: () => new Promise(() => {}), dispose })
      .mockResolvedValueOnce(mockAdapter("root", async () => ({ assistantText: "fresh" })));
    const orch = makeOrch({ factory: { create }, onOutbox: (msg) => messages.push(msg) });
    await start(orch, 20);
    const { eventId } = await orch.handleHumanInput("hang");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(orch.store.getInboxEvent(eventId)).toMatchObject({ status: "done", attempts: 2 });
    hanging.resolve({ assistantText: "stale" });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages.map((msg) => msg.body)).toEqual(["fresh"]);
  });

  it("retries an error-valued Pi gateway response and fails a permanent rejection without retrying", async () => {
    let listener: (event: unknown) => void;
    const prompt = vi.fn(async (text: string) => {
      const errorMessage = text === "invalid" ? "Invalid API credentials" : prompt.mock.calls.length === 1 ? "HTTP 504 Gateway Timeout" : undefined;
      listener({ type: "message_end", message: { role: "assistant", stopReason: errorMessage ? "error" : "stop", errorMessage } });
    });
    const orch = makeOrch({ factory: { create: async ({ node }) => new PiAgentSessionAdapter(node.id, {
      subscribe: (fn: typeof listener) => { listener = fn; return () => {}; },
      prompt, abort: async () => {}, clearQueue() {}, getLastAssistantText: () => "ok", dispose() {}
    } as unknown as AgentSession) } });
    await start(orch);
    const gateway = await orch.handleHumanInput("gateway");
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(gateway.eventId)).toMatchObject({ status: "pending", error: "HTTP 504 Gateway Timeout" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(orch.store.getInboxEvent(gateway.eventId)).toMatchObject({ status: "done", attempts: 2 });
    const invalid = await orch.handleHumanInput("invalid");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(orch.store.getInboxEvent(invalid.eventId)).toMatchObject({ status: "failed", attempts: 1, error: "Invalid API credentials" });
  });

  it("does not retry a second timed-out delivery when maxAttempts is two", async () => {
    let cancel: (() => void) | undefined;
    const prompt = vi.fn(() => new Promise<SessionRunResult>((resolve) => {
      cancel = () => resolve({ assistantText: "aborted" });
    }));
    const orch = makeOrch({ factory: { create: async ({ node }) => ({
      ...mockAdapter(node.id, prompt), abort: async () => cancel?.()
    }) } });
    await start(orch, 50);
    orch.store.enqueueInbox(event("twice", { maxAttempts: 2 }));
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(orch.store.getInboxEvent("twice")).toMatchObject({
      status: "failed", attempts: 2, leaseUntil: null, nextAttemptAt: null,
      error: "Agent turn timed out after 50 ms; retry budget exhausted after 2 attempts"
    });
  });

  it("recovers a persisted claim left by a crash after its lease and backoff expire", async () => {
    const dir = tempDir();
    const first = openStore(path.join(dir, "superagent.sqlite"));
    first.enqueueInbox(event("abandoned"));
    expect(first.claimNextInboxEvent(START, 2_000)).toMatchObject({ attempts: 1, status: "processing" });
    // Simulate a crash without calling the orchestrator's graceful shutdown path.
    first.close();
    stores.delete(first);
    const prompt = vi.fn(async () => ({ assistantText: "" }));
    const second = makeOrch({ dir, factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(second);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.store.getInboxEvent("abandoned")?.status).toBe("processing");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.store.getInboxEvent("abandoned")).toMatchObject({ status: "pending", nextAttemptAt: START + 6_000 });
    expect(prompt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.store.getInboxEvent("abandoned")).toMatchObject({ status: "done", attempts: 2 });
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("retries an interrupted turn across a clean stop and restart", async () => {
    const dir = tempDir();
    const work = deferred<SessionRunResult>();
    const first = makeOrch({ dir, factory: { create: async ({ node }) => ({
      ...mockAdapter(node.id, () => work.promise), abort: async () => work.resolve({ assistantText: "stale" })
    }) } });
    await start(first);
    const { eventId } = await first.handleHumanInput("restart me");
    await vi.advanceTimersByTimeAsync(0);
    await stop(first);
    const second = makeOrch({ dir });
    await start(second);
    expect(second.store.getInboxEvent(eventId)).toMatchObject({ status: "pending", attempts: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(second.store.getInboxEvent(eventId)).toMatchObject({ status: "done", attempts: 2 });
  });
});

describe("atomic, idempotent producers", () => {
  it("rolls back the entire timer batch if enqueue throws and dedupes the same scheduled tick", async () => {
    const prompt = vi.fn(async () => ({ assistantText: "" }));
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(orch);
    const once = orch.setTimer("root", { kind: "follow_up", delayMs: -2, label: "once", message: "once" });
    const schedule = orch.setTimer("root", { kind: "schedule", delayMs: -1, intervalMs: 10_000, label: "schedule", message: "schedule" });
    const enqueue = orch.store.enqueueInbox.bind(orch.store);
    const fail = vi.spyOn(orch.store, "enqueueInbox").mockImplementation((ev) => {
      const inserted = enqueue(ev);
      if (ev.payload.label === "schedule") throw new Error("injected transaction failure");
      return inserted;
    });
    await expect(orch.pollTimers()).rejects.toThrow("injected transaction failure");
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch)).toHaveLength(0);
    expect(orch.store.listTimers()).toEqual([once, schedule]);
    expect(prompt).not.toHaveBeenCalled();
    fail.mockRestore();
    await expect(orch.pollTimers()).resolves.toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    const rows = inbox(orch);
    expect(rows).toHaveLength(2);
    expect(orch.store.listTimers(false)).toMatchObject([
      { id: once.id, status: "fired" }, { id: schedule.id, dueAt: new Date(START + 10_000).toISOString(), status: "active" }
    ]);
    orch.store.saveTimer(schedule); // Simulate a replay of the old dueAt.
    await expect(orch.pollTimers()).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch).map((ev) => ev.id)).toEqual(rows.map((ev) => ev.id));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(inbox(orch)).toHaveLength(3);
    expect(new Set(inbox(orch).map((ev) => ev.dedupeKey)).size).toBe(3);
  });

  it("retries a temporarily failed timer delivery without rolling the timer back or creating another inbox row", async () => {
    const prompt = vi.fn()
      .mockRejectedValueOnce(new Error("HTTP 504 Gateway Timeout"))
      .mockResolvedValueOnce({ assistantText: "" });
    const orch = makeOrch({ factory: { create: async ({ node }) => mockAdapter(node.id, prompt) } });
    await start(orch);
    const timer = orch.setTimer("root", { kind: "follow_up", delayMs: 0, label: "tick", message: "work" });
    await orch.pollTimers();
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.listTimers(false)).toMatchObject([{ id: timer.id, status: "fired" }]);
    const [initial] = inbox(orch);
    expect(initial).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: START + 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(inbox(orch)).toMatchObject([{ id: initial.id, dedupeKey: initial.dedupeKey, status: "done", attempts: 2 }]);
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it("keeps a fired timer pending without spending attempts while its agent awaits approval", async () => {
    const orch = makeOrch();
    await start(orch);
    const req = await orch.requestApproval("root", "approve", "pending");
    orch.setTimer("root", { kind: "follow_up", delayMs: 0, label: "deferred", message: "work" });
    await vi.advanceTimersByTimeAsync(10_000);
    const [tick] = inbox(orch);
    expect(tick).toMatchObject({ kind: "timer", status: "pending", attempts: 0 });
    await orch.resolveApproval(req.id, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(orch.store.getInboxEvent(tick.id)).toMatchObject({ status: "done", attempts: 1 });
  });

  it("records one approval outcome atomically and distinguishes delivered, duplicate, closed and not_found", async () => {
    const orch = makeOrch();
    await start(orch);
    const req = await orch.requestApproval("root", "deploy", "check", {}, "approval-operation");
    const same = await orch.requestApproval("root", "deploy", "second request", {}, "approval-operation");
    expect(same.id).toBe(req.id);
    expect(orch.store.listApprovals()).toHaveLength(1);
    const fail = vi.spyOn(orch.store, "enqueueInbox").mockImplementationOnce(() => { throw new Error("cannot persist response"); });
    await expect(orch.resolveApproval(req.id, true, "first note")).rejects.toThrow("cannot persist response");
    expect(orch.store.getApproval(req.id)?.status).toBe("pending");
    expect(orch.store.getAgent("root")?.status).toBe("waiting_approval");
    fail.mockRestore();
    const delivered = await orch.resolveApproval(req.id, true, "first note");
    expect(delivered).toMatchObject({ status: "delivered", ok: true });
    expect(await orch.resolveApproval(req.id, true, "late note")).toEqual({ ...delivered, status: "duplicate" });
    expect(await orch.resolveApproval(req.id, false)).toMatchObject({ status: "closed", ok: false });
    expect(await orch.resolveApproval("missing", true)).toMatchObject({ status: "not_found", ok: false });
    expect(await executeSlashCommand(orch, `/approve ${req.id} late`)).toEqual({ output: `Approval ${req.id} was already approved.` });
    expect((await executeSlashCommand(orch, `/reject ${req.id}`)).output).toContain("Error:");
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch)).toHaveLength(1);
    expect(inbox(orch)[0]).toMatchObject({ status: "done", payload: { approved: true, note: "first note" } });
    expect(orch.store.getApproval(req.id)).toMatchObject({ status: "approved", responseNote: "first note" });
  });

  it("closes a pending approval when its agent has stopped", async () => {
    const orch = makeOrch();
    await start(orch);
    const created = await orch.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task: "wait" });
    const id = created.agent!.id;
    await vi.advanceTimersByTimeAsync(0);
    const req = await orch.requestApproval(id, "deploy", "requires approval");
    await orch.stopAgent("root", id, "cancelled");
    expect(await orch.resolveApproval(req.id, true)).toMatchObject({ status: "closed", ok: false });
    expect(orch.store.getApproval(req.id)?.status).toBe("closed");
    expect(inbox(orch).filter((item) => item.kind === "approval_response")).toHaveLength(0);
  });

  it("coalesces keyed spawns across concurrency and restart and dedupes report and steer operations", async () => {
    const dir = tempDir();
    const first = makeOrch({ dir });
    await start(first);
    const req = { systemPrompt: "help", lifecycle: "ticket" as const, task: "work", idempotencyKey: "spawn-once" };
    const [created, duplicate] = await Promise.all([first.spawnAgent("root", req), first.spawnAgent("root", req)]);
    const child = created.agent!.id;
    expect(duplicate.agent?.id).toBe(child);
    await vi.advanceTimersByTimeAsync(0);
    await first.report(child, "progress", "working", {}, "report-once");
    await first.report(child, "ready", "late duplicate", {}, "report-once");
    await first.steerAgent("root", child, "steer once", "steer", "steer-once");
    await first.steerAgent("root", child, "late duplicate", "steer", "steer-once");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.store.getAgent(child)?.lastReport?.summary).toBe("working");
    expect(first.store.getAgent(child)?.status).toBe("idle");
    expect(inbox(first).map((ev) => ev.kind)).toEqual(["steer", "report", "steer"]);
    await stop(first);
    const second = makeOrch({ dir });
    await start(second);
    const replay = await second.spawnAgent("root", req);
    expect(replay.agent?.id).toBe(child);
    expect(second.store.listAgents({ parentId: "root" })).toHaveLength(1);
    expect(inbox(second)).toHaveLength(3);
  });

  it("recovers an old running agent once and does not replace an exhausted durable event with a new recovery prompt", async () => {
    const dir = tempDir();
    const first = makeOrch({ dir });
    await start(first);
    const spawn = (task: string) => first.spawnAgent("root", { systemPrompt: "helper", lifecycle: "ticket", task });
    const legacy = (await spawn("legacy work")).agent!.id;
    const durable = (await spawn("durable work")).agent!.id;
    await vi.advanceTimersByTimeAsync(0);
    for (const id of [legacy, durable]) {
      first.store.saveAgent({ ...first.store.getAgent(id)!, status: "running" });
    }
    first.store.enqueueInbox(event("dead-turn", {
      targetAgentId: durable, status: "processing", attempts: 5, leaseUntil: START - 1
    }));
    await stop(first);
    const second = makeOrch({ dir });
    await start(second);
    expect(second.store.getInboxEvent("dead-turn")).toMatchObject({ status: "failed", attempts: 5 });
    const recovery = inbox(second).filter((item) => item.source === "system" && item.id !== "dead-turn");
    expect(recovery).toMatchObject([{ targetAgentId: legacy, dedupeKey: expect.any(String), status: "done" }]);
    await stop(second);
    const third = makeOrch({ dir });
    await start(third);
    expect(inbox(third).filter((item) => item.source === "system" && item.id !== "dead-turn")).toEqual(recovery);
  });

  it("returns the original inbox ID for keyed external input even after it has finished", async () => {
    const orch = makeOrch();
    await start(orch);
    const first = await orch.handleHumanInput("hello", "incoming-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(await orch.handleHumanInput("hello", "incoming-1")).toEqual(first);
    const separate = await orch.handleHumanInput("hello", "incoming-2");
    expect(separate.eventId).not.toBe(first.eventId);
    await vi.advanceTimersByTimeAsync(0);
    expect(inbox(orch)).toHaveLength(2);
  });
});
