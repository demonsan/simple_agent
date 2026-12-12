import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionAdapter,
  AgentToolActivityEvent,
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
  formatToolArgsSummary
} from "./trace.js";

const BUILTIN_CODING_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export interface ModelCandidate {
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

class PiAgentSessionAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  readonly sessionFile?: string;
  private streaming = false;
  private readonly toolStartTimes = new Map<string, number>();
  private readonly toolArgs = new Map<string, unknown>();
  private unsubscribe?: () => void;

  constructor(
    agentId: string,
    private readonly session: AgentSession,
    callbacks?: {
      onTextDelta?: (agentId: string, delta: string) => void;
      onThinkingDelta?: (agentId: string, delta: string) => void;
      onThinkingEnd?: (agentId: string, text: string) => void;
      onAssistantMessageEnd?: (agentId: string, text: string) => void;
      onAssistantError?: (agentId: string, errorMessage: string) => void;
      onToolActivity?: (event: AgentToolActivityEvent) => void;
    }
  ) {
    this.agentId = agentId;
    this.sessionFile = session.sessionFile;
    this.unsubscribe = session.subscribe((event) => {
      if (event.type === "agent_start") {
        this.streaming = true;
      } else if (event.type === "agent_end" || event.type === "agent_settled") {
        this.streaming = false;
      } else if (event.type === "message_update") {
        if (event.assistantMessageEvent.type === "text_delta") {
          callbacks?.onTextDelta?.(agentId, event.assistantMessageEvent.delta);
        } else if (event.assistantMessageEvent.type === "thinking_delta") {
          callbacks?.onThinkingDelta?.(agentId, event.assistantMessageEvent.delta);
        }
      } else if (event.type === "message_end") {
        const msg = event.message as {
          role?: string;
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
        } | undefined;
        if (msg?.role === "assistant") {
          const thinking = extractThinkingText(msg.content);
          if (thinking) {
            callbacks?.onThinkingEnd?.(agentId, thinking);
          }
          const text = extractMessageText(msg.content).trim();
          if (text) {
            callbacks?.onAssistantMessageEnd?.(agentId, text);
          }
          const errMsg = extractAssistantError(msg);
          if (errMsg) {
            callbacks?.onAssistantError?.(agentId, errMsg);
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
    return this.streaming;
  }

  async prompt(text: string): Promise<SessionRunResult> {
    this.streaming = true;
    try {
      await this.session.prompt(text);
      return { assistantText: this.session.getLastAssistantText() ?? "" };
    } finally {
      this.streaming = false;
    }
  }

  async steer(text: string): Promise<void> {
    if (this.streaming) {
      await this.session.steer(text);
    } else {
      await this.prompt(text);
    }
  }

  async followUp(text: string): Promise<void> {
    if (this.streaming) {
      await this.session.followUp(text);
    } else {
      await this.prompt(text);
    }
  }

  async abort(): Promise<void> {
    await this.session.abort();
    this.streaming = false;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.session.dispose();
  }
}

export class PiSessionAdapterFactory implements SessionAdapterFactory {
  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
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
    await resourceLoader.reload();

    const settingsManager = SettingsManager.create(ctx.cwd);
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
        ? SessionManager.open(ctx.node.sessionFile)
        : SessionManager.create(ctx.cwd, agentSessionsDir);

    let modelRuntime: ModelRuntime | undefined;
    let resolvedModel: ReturnType<ModelRegistry["find"]> | undefined;
    if (ctx.node.model && ctx.node.model.trim()) {
      try {
        modelRuntime = await ModelRuntime.create();
        const registry = new ModelRegistry(modelRuntime);
        resolvedModel = resolveNodeModel(ctx.node.model, registry);
      } catch {
        // Gracefully fall back to default model if Pi model runtime cannot be initialized
        modelRuntime = undefined;
        resolvedModel = undefined;
      }
    }

    const { session } = await createAgentSession({
      cwd: ctx.cwd,
      excludeTools,
      resourceLoader,
      settingsManager,
      sessionManager,
      modelRuntime,
      model: resolvedModel,
      thinkingLevel: ctx.node.thinkingLevel
    });

    // Emits session_start so MCP servers (e.g. commons_remote) and external extensions initialize.
    await session.bindExtensions({});

    return new PiAgentSessionAdapter(ctx.node.id, session, {
      onTextDelta: ctx.onTextDelta,
      onThinkingDelta: ctx.onThinkingDelta,
      onThinkingEnd: ctx.onThinkingEnd,
      onAssistantMessageEnd: ctx.onAssistantMessageEnd,
      onAssistantError: ctx.onAssistantError,
      onToolActivity: ctx.onToolActivity
    });
  }
}
