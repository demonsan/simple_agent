import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AgentNode } from "../core/model.js";
import type { RawUsage } from "../billing/billing.js";
import type { AgentToolActivityEvent, AgentTraceEvent, ToolActivityPhase } from "./trace.js";

export type { AgentToolActivityEvent, AgentTraceEvent, ToolActivityPhase };

export interface AgentUsageEvent {
  agentId: string;
  provider?: string;
  model?: string;
  usage: RawUsage;
  timestamp: string;
  messageId?: string;
  sessionFile?: string;
}

export interface SessionRunResult {
  assistantText: string;
}

export interface AgentSessionAdapter {
  readonly agentId: string;
  readonly sessionFile?: string;
  isStreaming(): boolean;
  /** False while the adapter is still preparing a turn and cannot queue another input yet. */
  canQueueInput?(): boolean;
  prompt(text: string, signal?: AbortSignal): Promise<SessionRunResult>;
  /** Start a fresh report turn without input hooks that can consume interactive prompts. */
  promptReport?(text: string, signal?: AbortSignal): Promise<SessionRunResult>;
  steer(text: string, signal?: AbortSignal): Promise<void | SessionRunResult>;
  followUp(text: string, signal?: AbortSignal): Promise<void | SessionRunResult>;
  abort(options?: { discardQueued?: boolean }): Promise<void>;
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
  onUsage?: (event: AgentUsageEvent) => void;
}

export interface SessionAdapterFactory {
  validateModel?(spec: string): Promise<void>;
  create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter>;
}
