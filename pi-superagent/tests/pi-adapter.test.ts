import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PiAgentSessionAdapter } from "../src/runtime/pi-adapter.js";
import { replayTraceFromSessionFile } from "../src/runtime/trace.js";

const filtered = { stopReason: "error", rawStopReason: "content_filter" } as const;
const usage = {
  input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

type Reply = Partial<AssistantMessage> & { delta?: string };

// Use real Pi persistence, projection and continuation; only the provider stream is scripted.
async function setup(replies: Reply[], delays: [number, number] = [0, 0]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-filter-"));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false
  });
  onTestFinished(() => modelRuntime.dispose());
  await modelRuntime.setRuntimeApiKey("openai", "test");
  const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
  const { session } = await createAgentSession({
    agentDir: cwd, cwd, sessionManager: manager, modelRuntime, model: modelRuntime.getModels("openai")[0],
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }), noTools: "all"
  });
  const requests: string[][] = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(context.messages.map(m => m.role));
    const stream = createAssistantMessageEventStream();
    const { delta, ...reply } = replies.shift() ?? {};
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: "stop", content: [], usage, ...reply
    };
    if (delta) {
      const partial: AssistantMessage = { ...message, stopReason: "pending", content: [{ type: "text", text: delta }] };
      stream.push({ type: "start", partial });
      stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } else {
      stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
    }
    return stream;
  };
  const onAssistantError = vi.fn();
  const onUsage = vi.fn();
  const adapter = new PiAgentSessionAdapter("agent", session, { onAssistantError, onUsage }, delays);
  onTestFinished(() => adapter.dispose());
  const replayErrors = () => replayTraceFromSessionFile("agent", session.sessionFile!).filter(e => e.kind === "error");
  return { adapter, manager, session, requests, onAssistantError, onUsage, replayErrors };
}

describe("empty content_filter recovery", () => {
  it("rolls back the failed leaf but accounts for both attempts", async () => {
    const { adapter, manager, requests, onAssistantError, onUsage, replayErrors } = await setup([
      filtered, { content: [{ type: "text", text: "OK" }] }
    ]);
    await expect(adapter.prompt("hello")).resolves.toEqual({ assistantText: "OK" });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[1].filter(role => role === "user")).toHaveLength(1);
    const messages = SessionManager.open(manager.getSessionFile()!).buildSessionContext().messages;
    expect(replayErrors()).toHaveLength(0);
    expect(messages.filter(m => m.role === "assistant")).toEqual([expect.objectContaining({ stopReason: "stop" })]);
    expect(onAssistantError).not.toHaveBeenCalled();
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(onUsage.mock.calls[0][0].messageId).not.toBe(onUsage.mock.calls[1][0].messageId);
  });

  it("preserves a completed tool turn rather than reissuing its user prompt", async () => {
    const { adapter, requests, onAssistantError } = await setup([
      { stopReason: "toolUse", content: [{ type: "toolCall", id: "call", name: "missing", arguments: {} }] },
      filtered, { content: [{ type: "text", text: "done" }] }
    ]);
    await expect(adapter.prompt("hello")).resolves.toEqual({ assistantText: "done" });
    expect(requests).toHaveLength(3);
    expect(requests[1].at(-1)).toBe("toolResult");
    expect(requests[2]).toEqual(requests[1]);
    expect(onAssistantError).not.toHaveBeenCalled();
  });

  it("retries twice for message-only matches and reports just the final error", async () => {
    const { adapter, manager, requests, onAssistantError, replayErrors } = await setup([
      { stopReason: "error", errorMessage: "Provider finish_reason: CONTENT_FILTER" }, filtered, filtered
    ]);
    await expect(adapter.prompt("hello")).rejects.toThrow("content_filter");
    expect(requests).toEqual([requests[0], requests[0], requests[0]]);
    expect(manager.buildSessionContext().messages.filter(m => m.role === "assistant")).toHaveLength(1);
    expect(onAssistantError).toHaveBeenCalledExactlyOnceWith("agent", "Provider finish_reason: content_filter");
    expect(replayErrors()).toHaveLength(1);
    expect(adapter.isStreaming()).toBe(false);
  });

  it.each<[string, Reply]>([
    ["unrelated error", { stopReason: "error", errorMessage: "Invalid API credentials" }],
    ["partial text", { ...filtered, content: [{ type: "text", text: "partial" }] }],
    ["a streamed delta missing from the final message", { ...filtered, delta: "partial" }],
    ["thinking", { ...filtered, content: [{ type: "thinking", thinking: "partial" }] }],
    ["tool call", { ...filtered, content: [{ type: "toolCall", id: "id", name: "bash", arguments: {} }] }],
    ["nonzero output", { ...filtered, usage: { ...usage, output: 1 } }]
  ])("does not retry %s", async (_, reply) => {
    const { adapter, requests, onAssistantError } = await setup([reply]);
    await expect(adapter.prompt("hello")).rejects.toThrow(reply.errorMessage ?? "content_filter");
    expect(requests).toHaveLength(1);
    expect(onAssistantError).toHaveBeenCalledTimes(1);
  });

  it("does not retry an aborted assistant turn", async () => {
    const { adapter, requests, onAssistantError } = await setup([{ ...filtered, stopReason: "aborted" }]);
    await adapter.prompt("hello");
    expect(requests).toHaveLength(1);
    expect(onAssistantError).not.toHaveBeenCalled();
  });

  it("does not rewind over newer session entries", async () => {
    const { adapter, manager, session, requests, onAssistantError } = await setup([filtered]);
    session.subscribe(event => {
      if (event.type === "agent_settled") manager.appendCustomEntry("intervening", {});
    });
    await expect(adapter.prompt("hello")).rejects.toThrow("content_filter");
    expect(manager.getLeafEntry()).toMatchObject({ type: "custom", customType: "intervening" });
    expect(requests).toHaveLength(1);
    expect(onAssistantError).toHaveBeenCalledTimes(1);
  });

  it.each(["adapter", "signal"])("cancels backoff on %s abort", async source => {
    const { adapter, requests, onAssistantError, session } = await setup([filtered], [30_000, 30_000]);
    const controller = new AbortController();
    const done = adapter.prompt("hello", controller.signal);
    await vi.waitFor(() => expect(requests.length === 1 && session.isIdle).toBe(true));
    const cancelled = expect(done).rejects.toMatchObject({ name: "AbortError" });
    if (source === "adapter") await adapter.abort();
    else controller.abort();
    await cancelled;
    expect(requests).toHaveLength(1);
    expect(onAssistantError).not.toHaveBeenCalled();
  });
});
