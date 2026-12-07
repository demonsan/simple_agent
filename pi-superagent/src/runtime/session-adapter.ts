import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { AgentNode } from "../core/model.js";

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
  onToolActivity?: (agentId: string, toolName: string, phase: "start" | "end") => void;
}

export interface SessionAdapterFactory {
  create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter>;
}
