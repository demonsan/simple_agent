import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionAdapter,
  CreateAdapterContext,
  SessionAdapterFactory,
  SessionRunResult
} from "./session-adapter.js";

const BUILTIN_CODING_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

class PiAgentSessionAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  readonly sessionFile?: string;
  private streaming = false;
  private unsubscribe?: () => void;

  constructor(
    agentId: string,
    private readonly session: AgentSession,
    callbacks?: {
      onTextDelta?: (agentId: string, delta: string) => void;
      onToolActivity?: (agentId: string, toolName: string, phase: "start" | "end") => void;
    }
  ) {
    this.agentId = agentId;
    this.sessionFile = session.sessionFile;
    this.unsubscribe = session.subscribe((event) => {
      if (event.type === "agent_start") {
        this.streaming = true;
      } else if (event.type === "agent_end" || event.type === "agent_settled") {
        this.streaming = false;
      } else if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        callbacks?.onTextDelta?.(agentId, event.assistantMessageEvent.delta);
      } else if (event.type === "tool_execution_start") {
        callbacks?.onToolActivity?.(agentId, event.toolName, "start");
      } else if (event.type === "tool_execution_end") {
        callbacks?.onToolActivity?.(agentId, event.toolName, "end");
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

    const { session } = await createAgentSession({
      cwd: ctx.cwd,
      excludeTools,
      resourceLoader,
      settingsManager,
      sessionManager,
      thinkingLevel: ctx.node.thinkingLevel
    });

    // Emits session_start so MCP servers (e.g. commons_remote) and external extensions initialize.
    await session.bindExtensions({});

    return new PiAgentSessionAdapter(ctx.node.id, session, {
      onTextDelta: ctx.onTextDelta,
      onToolActivity: ctx.onToolActivity
    });
  }
}
