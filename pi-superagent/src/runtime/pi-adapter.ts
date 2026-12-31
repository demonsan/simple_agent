import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession
} from "@earendil-works/pi-coding-agent";
import { TransientSessionError } from "./turn-timeout.js";
import { assertClaudeEnvironmentAllowed, assertClaudeModelAllowed, ClaudeExclusionError, type GuardedModel } from "../core/claude-guard.js";
import { assertPiModelAllowed, createGuardedPiModelRuntime } from "./pi-claude-guard.js";
import type {
  AgentSessionAdapter,
  AgentToolActivityEvent,
  AgentUsageEvent,
  CreateAdapterContext,
  SessionAdapterFactory,
  SessionRunResult
} from "./session-adapter.js";
import {
  extractAssistantError,
  extractMessageText,
  extractThinkingText,
  extractToolResultDetails,
  extractToolResultPreview,
  formatToolArgsSummary,
  isEmptyContentFilterError
} from "./trace.js";

type AssistantMessage = Extract<AgentSession["messages"][number], { role: "assistant" }>;

const BUILTIN_CODING_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export interface ModelCandidate extends GuardedModel {
  provider: string;
  id: string;
  name?: string;
}

export interface ModelLookup<TModel extends ModelCandidate = ModelCandidate> {
  find?(provider: string, modelId: string): TModel | undefined;
  hasConfiguredAuth?(model: TModel): boolean;
  getAvailable(): readonly TModel[];
  getAll?(): readonly TModel[];
}

/**
 * Resolves a per-agent model spec ("provider/id" or "id") against Pi's ModelRegistry.
 * Only resolves to models whose provider has configured auth (from `getAvailable()` or
 * `find()` verified by `hasConfiguredAuth()`), never falling back to unconfigured built-in
 * providers (e.g. `azure`). Returns undefined if unset, `"inherit"`/`"default"`, or not
 * available so `createAgentSession` gracefully falls back to the configured default model.
 */
export function resolveNodeModel<TModel extends ModelCandidate>(
  modelSpec: string | undefined,
  lookup: ModelLookup<TModel>
): TModel | undefined {
  const query = modelSpec?.trim();
  if (!query) return undefined;
  assertClaudeModelAllowed({ spec: query });
  const resolved = lookupNodeModel(query, lookup);
  assertClaudeModelAllowed(resolved);
  if (!resolved && !/^(?:inherit|default)$/i.test(query)) {
    const lower = query.toLowerCase();
    assertClaudeModelAllowed(lookup.getAll?.().find((model) =>
      model.id.toLowerCase() === lower || `${model.provider}/${model.id}`.toLowerCase() === lower));
  }
  return resolved;
}

function lookupNodeModel<TModel extends ModelCandidate>(query: string, lookup: ModelLookup<TModel>): TModel | undefined {

  const lower = query.toLowerCase();
  if (lower === "inherit" || lower === "default") return undefined;

  const available = lookup.getAvailable();

  // 1. Try "provider/id" format against available (auth-configured) models first
  const slashIdx = query.indexOf("/");
  if (slashIdx > 0 && slashIdx < query.length - 1) {
    const provider = query.slice(0, slashIdx);
    const modelId = query.slice(slashIdx + 1);
    const pLower = provider.toLowerCase();
    const idLower = modelId.toLowerCase();

    const exactAvailable =
      available.find((m) => m.provider === provider && m.id === modelId) ??
      available.find((m) => m.provider.toLowerCase() === pLower && m.id.toLowerCase() === idLower);
    if (exactAvailable) return exactAvailable;

    // Allow lookup.find() only when the registry explicitly confirms auth is configured
    const found = lookup.find?.(provider, modelId);
    if (found && lookup.hasConfiguredAuth?.(found)) {
      return found;
    }
  }

  // 2. Match by model id (or canonical "provider/id") strictly within available (auth-configured) models
  return (
    available.find((m) => m.id === query) ??
    available.find((m) => m.id.toLowerCase() === lower) ??
    available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower)
  );
}

export class PiAgentSessionAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  get sessionFile(): string | undefined {
    return this.session.sessionFile;
  }
  private prompting = false;
  private lastAssistant?: { message: AssistantMessage; retryable: boolean };
  private cancellation = new AbortController();
  private readonly toolStartTimes = new Map<string, number>();
  private readonly toolArgs = new Map<string, unknown>();
  private unsubscribe?: () => void;

  constructor(
    agentId: string,
    private readonly session: AgentSession,
    private readonly callbacks?: {
      onTextDelta?: (agentId: string, delta: string) => void;
      onThinkingDelta?: (agentId: string, delta: string) => void;
      onThinkingEnd?: (agentId: string, text: string) => void;
      onAssistantMessageEnd?: (agentId: string, text: string) => void;
      onAssistantError?: (agentId: string, errorMessage: string) => void;
      onToolActivity?: (event: AgentToolActivityEvent) => void;
      onUsage?: (event: AgentUsageEvent) => void;
    },
    private readonly filterRetryDelaysMs: readonly [number, number] = [1500, 3000]
  ) {
    this.agentId = agentId;
    let streamedOutput = false;
    this.unsubscribe = session.subscribe((event) => {
      if (event.type === "message_start" && event.message.role === "assistant") {
        streamedOutput = false;
      } else if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if ("delta" in update && update.delta) streamedOutput = true;
        if (update.type === "text_delta") {
          callbacks?.onTextDelta?.(agentId, update.delta);
        } else if (update.type === "thinking_delta") {
          callbacks?.onThinkingDelta?.(agentId, update.delta);
        }
      } else if (event.type === "message_end") {
        const msg = event.message;
        if (msg?.role === "assistant") {
          const retryable = !streamedOutput && isEmptyContentFilterError(msg);
          streamedOutput = false;
          this.lastAssistant = { message: msg, retryable };
          const thinking = extractThinkingText(msg.content);
          if (thinking) {
            callbacks?.onThinkingEnd?.(agentId, thinking);
          }
          const text = extractMessageText(msg.content).trim();
          if (text) {
            callbacks?.onAssistantMessageEnd?.(agentId, text);
          }
          const errMsg = extractAssistantError(msg);
          if (errMsg && !retryable) {
            callbacks?.onAssistantError?.(agentId, errMsg);
          }
          if (msg.usage && callbacks?.onUsage) {
            const usage = msg.usage;
            const provider = msg.provider;
            const model = msg.model;
            const ts =
              typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
                ? new Date(msg.timestamp).toISOString()
                : new Date().toISOString();
            const sessionFile = this.sessionFile;
            const onUsage = callbacks.onUsage;
            // AgentSession appends the message to SessionManager synchronously right after _emit().
            // Reading getLeafId() in a microtask yields the exact JSONL entry id for dedupe_key parity.
            queueMicrotask(() => {
              let leafId: string | undefined;
              try {
                const id = this.session.sessionManager.getLeafId();
                if (typeof id === "string" && id.trim()) {
                  leafId = id.trim();
                }
              } catch {
                // ignore if session already disposed
              }
              onUsage({
                agentId,
                provider,
                model,
                usage,
                timestamp: ts,
                messageId: leafId,
                sessionFile
              });
            });
          }
        }
      } else if (event.type === "tool_execution_start") {
        this.toolStartTimes.set(event.toolCallId, Date.now());
        this.toolArgs.set(event.toolCallId, event.args);
        callbacks?.onToolActivity?.({
          agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          phase: "start",
          args: event.args,
          argsSummary: formatToolArgsSummary(event.toolName, event.args),
          timestamp: new Date().toISOString()
        });
      } else if (event.type === "tool_execution_update") {
        if (event.args !== undefined) {
          this.toolArgs.set(event.toolCallId, event.args);
        }
        const partialOutput = extractToolResultPreview(event.partialResult, 40, 4000);
        const details = extractToolResultDetails(event.partialResult);
        callbacks?.onToolActivity?.({
          agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          phase: "update",
          args: event.args ?? this.toolArgs.get(event.toolCallId),
          argsSummary: formatToolArgsSummary(event.toolName, event.args ?? this.toolArgs.get(event.toolCallId)),
          partialOutput,
          details,
          timestamp: new Date().toISOString()
        });
      } else if (event.type === "tool_execution_end") {
        const startedAt = this.toolStartTimes.get(event.toolCallId);
        this.toolStartTimes.delete(event.toolCallId);
        const savedArgs = this.toolArgs.get(event.toolCallId);
        this.toolArgs.delete(event.toolCallId);
        const durationMs =
          typeof event.durationMs === "number"
            ? event.durationMs
            : startedAt !== undefined
              ? Date.now() - startedAt
              : undefined;
        const outputPreview = extractToolResultPreview(event.result, 60, 6000);
        const details = extractToolResultDetails(event.result);
        callbacks?.onToolActivity?.({
          agentId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          phase: "end",
          args: savedArgs,
          argsSummary: savedArgs !== undefined ? formatToolArgsSummary(event.toolName, savedArgs) : undefined,
          isError: Boolean(event.isError),
          durationMs,
          outputPreview,
          details,
          timestamp: new Date().toISOString()
        });
      }
    });
  }

  isStreaming(): boolean {
    return this.prompting || this.session.isStreaming;
  }

  canQueueInput(): boolean {
    return this.session.isStreaming;
  }

  async prompt(text: string, signal?: AbortSignal): Promise<SessionRunResult> {
    this.prompting = true;
    try {
      return (await this.runPrompt(text, signal)) ?? { assistantText: "" };
    } finally {
      this.prompting = false;
    }
  }

  async promptReport(text: string, inputSignal?: AbortSignal): Promise<SessionRunResult> {
    const signal = inputSignal ? AbortSignal.any([inputSignal, this.cancellation.signal]) : this.cancellation.signal;
    signal.throwIfAborted();
    if (!this.session.isIdle) throw new TransientSessionError("Pi session is busy before report delivery");
    const previousAssistant = this.lastAssistant;
    this.prompting = true;
    try {
      await this.session.sendCustomMessage({ customType: "superagent-child-report", content: text, display: true }, { triggerTurn: true });
      signal.throwIfAborted();
      return await this.finishPrompt(previousAssistant, signal, true);
    } finally {
      this.prompting = false;
    }
  }

  async steer(text: string, signal?: AbortSignal): Promise<void | SessionRunResult> {
    return this.runPrompt(text, signal, "steer");
  }

  async followUp(text: string, signal?: AbortSignal): Promise<void | SessionRunResult> {
    return this.runPrompt(text, signal, "followUp");
  }

  private async retryFilteredTurn(signal: AbortSignal): Promise<void> {
    for (const delayMs of this.filterRetryDelaysMs) {
      const failed = this.lastAssistant;
      if (!failed?.retryable) break;
      const manager = this.session.sessionManager;
      const leaf = manager?.getLeafEntry?.();
      // Only rewind our own failed leaf. Never drop intervening tool work or another input.
      if (leaf?.type !== "message" || leaf.message !== failed.message || !leaf.parentId) break;
      await delay(delayMs, undefined, { signal });
      signal.throwIfAborted();
      if (this.lastAssistant !== failed || manager.getLeafId() !== leaf.id || this.session.isStreaming) break;

      // Rebuild both persisted and live context, then continue from the existing user
      // or tool result. Calling session.prompt(text) again would duplicate the input.
      manager.branch(leaf.parentId);
      this.session.refreshContext();
      await this.session.agent.continue();
      signal.throwIfAborted();
      if (this.lastAssistant === failed) break;
    }
  }

  private async runPrompt(
    text: string, inputSignal?: AbortSignal, streamingBehavior?: "steer" | "followUp"
  ): Promise<SessionRunResult | undefined> {
    const previousAssistant = this.lastAssistant;
    const signal = inputSignal ? AbortSignal.any([inputSignal, this.cancellation.signal]) : this.cancellation.signal;
    signal.throwIfAborted();
    let started = false;
    // If the active turn finishes during Pi's input hooks, Pi can start the input
    // as its own prompt. In that case keep waiting for the result, not just queueing.
    await this.session.prompt(text, {
      streamingBehavior,
      preflightResult: (result) => {
        started = result === "started";
        // An input/auth hook can outlive cancellation. Abort a late run after Pi
        // creates its controller, or clear input that was queued after the abort.
        if ((started || result === "queued") && signal.aborted) {
          queueMicrotask(() => { void this.abort({ discardQueued: true }).catch(() => undefined); });
        }
      }
    });
    signal.throwIfAborted();
    // A queued steer/follow-up is owned by the outer run, not a second retry loop.
    if (streamingBehavior && !started) return;
    return this.finishPrompt(previousAssistant, signal);
  }

  private async finishPrompt(previousAssistant: typeof this.lastAssistant, signal: AbortSignal, report = false): Promise<SessionRunResult> {
    if (!this.lastAssistant || this.lastAssistant === previousAssistant) {
      if (report) throw new TransientSessionError("Pi report turn ended without a completed assistant response");
      return { assistantText: "" };
    }
    if (this.lastAssistant.retryable) await this.retryFilteredTurn(signal);
    const last = this.lastAssistant;
    if (report && last.message.stopReason === "aborted") {
      throw new TransientSessionError("Pi report turn ended without a completed assistant response");
    }
    const error = extractAssistantError(last.message);
    if (error) {
      if (last.retryable) this.callbacks?.onAssistantError?.(this.agentId, error);
      throw new Error(error);
    }
    return { assistantText: this.session.getLastAssistantText() ?? "" };
  }

  async abort(options?: { discardQueued?: boolean }): Promise<void> {
    this.cancellation.abort();
    this.cancellation = new AbortController();
    if (options?.discardQueued) this.session.clearQueue();
    try {
      await this.session.abort();
    } finally {
      if (options?.discardQueued) this.session.clearQueue();
    }
  }

  dispose(): void {
    this.cancellation.abort();
    this.unsubscribe?.();
    this.session.dispose();
  }
}

export class PiSessionAdapterFactory implements SessionAdapterFactory {
  async validateModel(spec: string): Promise<void> {
    assertClaudeEnvironmentAllowed();
    assertClaudeModelAllowed({ spec });
    const runtime = await createGuardedPiModelRuntime({ refresh: false }).catch((error: unknown) => {
      if (error instanceof ClaudeExclusionError) throw error;
      return undefined; // The session factory validates again against the actual registry.
    });
    if (!runtime) return;
    try {
      assertPiModelAllowed(runtime, resolveNodeModel(spec, new ModelRegistry(runtime)));
    } finally {
      await runtime.dispose();
    }
  }

  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    assertClaudeEnvironmentAllowed();
    assertClaudeModelAllowed({ spec: ctx.node.model });
    const settingsManager = SettingsManager.create(ctx.cwd);
    const provider = settingsManager.getDefaultProvider();
    const id = settingsManager.getDefaultModel();
    assertClaudeModelAllowed({ provider, id });
    const agentSessionsDir = path.join(ctx.sessionsDir, ctx.node.id);
    fs.mkdirSync(agentSessionsDir, { recursive: true });

    const enableMcp = ctx.node.capabilities.enableMcp ?? true;
    const extensionFactories = [...ctx.extensionFactories];
    if (enableMcp) {
      extensionFactories.push(
        createCodemodeExtension({ mode: "on" }),
        createToolSearchExtension(),
        createMcpExtension()
      );
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      additionalExtensionPaths: ctx.node.capabilities.additionalExtensionPaths,
      extensionFactories,
      appendSystemPromptOverride: (base) => [...base, ctx.systemPrompt]
    });
    const extraDefaultTools: string[] = [];
    for (const t of ctx.node.capabilities.tools) {
      if (t === "grep" || t === "find" || t === "ls") {
        extraDefaultTools.push(`+${t}`);
      }
    }
    if (enableMcp) {
      extraDefaultTools.push("+codemode", "+tool_search");
    }
    if (extraDefaultTools.length > 0) {
      settingsManager.applyOverrides({ defaultTools: extraDefaultTools });
    }

    // Restrict only built-in coding tools via excludeTools so MCP tools, sa_* tools,
    // codemode, tool_search, and external Pi packages (e.g. pi-agent-suite) remain accessible.
    const allowedBuiltinSet = new Set(ctx.node.capabilities.tools);
    const excludeTools = BUILTIN_CODING_TOOLS.filter((t) => !allowedBuiltinSet.has(t));

    const sessionManager =
      ctx.node.sessionFile && fs.existsSync(ctx.node.sessionFile)
        ? SessionManager.open(ctx.node.sessionFile, agentSessionsDir)
        : SessionManager.create(ctx.cwd, agentSessionsDir);

    let modelRuntime: ModelRuntime | undefined;
    let resolvedModel: ReturnType<ModelRegistry["find"]> | undefined;
    if (ctx.node.model && ctx.node.model.trim()) {
      try {
        modelRuntime = await createGuardedPiModelRuntime();
        const registry = new ModelRegistry(modelRuntime);
        resolvedModel = resolveNodeModel(ctx.node.model, registry);
        assertPiModelAllowed(modelRuntime, resolvedModel);
      } catch (error) {
        await modelRuntime?.dispose();
        if (error instanceof ClaudeExclusionError) throw error;
        // Gracefully fall back to default model if Pi model runtime cannot be initialized
        modelRuntime = undefined;
        resolvedModel = undefined;
      }
    }
    modelRuntime ??= await createGuardedPiModelRuntime();
    let session: AgentSession | undefined;
    try {
      assertPiModelAllowed(modelRuntime, { provider, id });
      if (provider && id) assertPiModelAllowed(modelRuntime, modelRuntime.getModel(provider, id));
      if (!resolvedModel) {
        const saved = sessionManager.buildSessionContext();
        if (saved.messages.length > 0 && saved.model) {
          const { provider, modelId: id } = saved.model;
          assertPiModelAllowed(modelRuntime, { provider, id });
          assertPiModelAllowed(modelRuntime, modelRuntime.getModel(provider, id));
        }
      }
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd: ctx.cwd,
        excludeTools,
        resourceLoader,
        settingsManager,
        sessionManager,
        modelRuntime,
        model: resolvedModel,
        thinkingLevel: ctx.node.thinkingLevel
      }));
      // Includes Pi's implicit defaults, fallback selection and restored sessions.
      assertPiModelAllowed(modelRuntime, session.model);
      await session.bindExtensions({});
      assertPiModelAllowed(modelRuntime, session.model);
    } catch (error) {
      session?.dispose();
      await modelRuntime.dispose();
      throw error;
    }

    return new PiAgentSessionAdapter(ctx.node.id, session, {
      onTextDelta: ctx.onTextDelta,
      onThinkingDelta: ctx.onThinkingDelta,
      onThinkingEnd: ctx.onThinkingEnd,
      onAssistantMessageEnd: ctx.onAssistantMessageEnd,
      onAssistantError: ctx.onAssistantError,
      onToolActivity: ctx.onToolActivity,
      onUsage: ctx.onUsage
    });
  }
}
