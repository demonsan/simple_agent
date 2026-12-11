import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AgentNode } from "../core/model.js";
import type { AgentToolActivityEvent, AgentTraceEvent, ToolActivityPhase } from "./trace.js";

export type { AgentToolActivityEvent, AgentTraceEvent, ToolActivityPhase };

export interface SessionRunResult {
  assistantText: string;
}

export interface AgentSessionAdapter {
  readonly agentId: string;
  readonly sessionFile?: string;
  isStreaming(): boolean;
  prompt(text: string): Promise<SessionRunResult>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
}

export interface CreateAdapterContext {
  node: AgentNode;
  systemPrompt: string;
  cwd: string;
  sessionsDir: string;
  extensionFactories: ExtensionFactory[];
  onTextDelta?: (agentId: string, delta: string) => void;
  onThinkingDelta?: (agentId: string, delta: string) => void;
  onThinkingEnd?: (agentId: string, text: string) => void;
  onAssistantMessageEnd?: (agentId: string, text: string) => void;
  onAssistantError?: (agentId: string, errorMessage: string) => void;
  onToolActivity?: (event: AgentToolActivityEvent) => void;
}

export interface SessionAdapterFactory {
  create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter>;
}
