import type { TimerCheckKind } from "./admission.js";
import type { ProgressClass } from "./progress-fuse.js";

export type WorkspaceMode = "none" | "shared_ro" | "inherit_parent" | "isolated_worktree";

export type AgentLifecycle = "always_on" | "ticket" | "ephemeral";

export type AgentStatus =
  | "queued"
  | "running"
  | "idle"
  | "waiting_approval"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface Capabilities {
  canSpawnSuper: boolean;
  canSpawnSub: boolean;
  canRoute: boolean;
  canTalkHuman: boolean;
  canRegisterBlueprint: boolean;
  canUpdatePolicy: boolean;
  allowDockerSim: boolean;
  /** Enable Pi MCP + codemode + tool_search extensions (defaults to true). */
  enableMcp?: boolean;
  /** Optional extra Pi extension paths (e.g. pi-agent-suite extensions). */
  additionalExtensionPaths?: string[];
  /** Built-in Pi coding tools allowed for this node, e.g. ["read", "bash", "edit", "write", "grep", "find", "ls"] */
  tools: string[];
  workspaceMode: WorkspaceMode;
}

export interface AgentBudget {
  maxDepth: number;
  maxChildren: number;
  timeoutMs: number;
}

export interface Blueprint {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  capabilities: Capabilities;
  defaultLifecycle: AgentLifecycle;
  defaultBudget: AgentBudget;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tags: string[];
  source: "file" | "runtime" | "promoted";
  version: number;
  updatedAt: string;
}

export interface WorkspaceBinding {
  /** Original directory or git repo path requested by the caller (dynamic, never fixed). */
  sourcePath: string;
  /** Git repository root if sourcePath is inside a git repo. */
  repoRoot?: string;
  /** Effective working directory the agent runs in (worktree path if isolated_worktree). */
  workingDir: string;
  /** Git branch name if a worktree was created. */
  branch?: string;
  /** Isolated build directory for parallel compilations. */
  buildDir: string;
  /** Isolated temp directory for parallel simulations/artifacts. */
  tmpDir: string;
  isGitWorktree: boolean;
}

export interface AgentReport {
  kind: "progress" | "milestone" | "ready" | "blocked" | "failed";
  summary: string;
  details?: Record<string, unknown>;
  progressClass?: ProgressClass;
  fingerprint?: string;
  repeatFuseTriggered?: boolean;
  at: string;
}

export interface AgentNode {
  id: string;
  name: string;
  parentId: string | null;
  rootId: string;
  depth: number;
  blueprintId: string | null;
  systemPrompt: string;
  lifecycle: AgentLifecycle;
  status: AgentStatus;
  capabilities: Capabilities;
  budget: AgentBudget;
  workspace?: WorkspaceBinding;
  scopePatterns: string[];
  model?: string;
  thinkingLevel?: ThinkingLevel;
  sessionFile?: string;
  inboxTurnId?: string;
  taskSummary: string;
  lastReport?: AgentReport;
  createdAt: string;
  updatedAt: string;
}

export type InboxEventSource = "human" | "agent" | "timer" | "system";
export type InboxEventKind =
  | "message"
  | "steer"
  | "handback"
  | "report"
  | "timer"
  | "approval_response"
  | "policy_change";
export type EventPriority = "human" | "normal";

export interface InboxEvent {
  id: string;
  source: InboxEventSource;
  targetAgentId: string | null;
  threadId: string;
  kind: InboxEventKind;
  priority: EventPriority;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  status: "pending" | "processing" | "done" | "failed" | "expired";
  leaseUntil?: number | null;
  attempts?: number;
  maxAttempts?: number;
  nextAttemptAt?: number | null;
  error?: string;
  createdAt: string;
  processedAt?: string;
  deliveredToAgentId?: string;
}

export interface TimerRecord {
  id: string;
  kind: "follow_up" | "schedule";
  targetAgentId: string;
  label: string;
  payload: Record<string, unknown>;
  dueAt: string;
  intervalMs?: number;
  checkKind?: TimerCheckKind;
  trackedArtifacts?: string[];
  status: "active" | "fired" | "cancelled";
  createdAt: string;
}

export interface ApprovalRequest {
  id: string;
  agentId: string;
  action: string;
  reason: string;
  details: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "closed";
  responseNote?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type OutboxLevel = "info" | "milestone" | "attention" | "ready" | "error";

export interface OutboxMessage {
  id: string;
  agentId: string;
  level: OutboxLevel;
  title: string;
  body: string;
  status: "pending" | "delivered";
  createdAt: string;
  deliveredAt?: string;
}

export const DEFAULT_SCOPE_LEASE_TTL_MS = 30 * 60 * 1000;

export interface ScopeLeaseFence {
  id: string;
  leaseEpoch: number;
}

export interface ScopeLease {
  id: string;
  agentId: string;
  /** Canonical repo root or directory root where the patterns apply. */
  repoRoot: string;
  patterns: string[];
  mode: "write" | "read";
  active: boolean;
  createdAt: string;
  expiresAt?: number | null;
  leaseEpoch?: number;
}

export type PersistedScopeLease = ScopeLease & ScopeLeaseFence & { expiresAt: number | null };

export interface PolicyDoc {
  version: number;
  instructions: string;
  updatedAt: string;
}

export interface ExperimentRecord {
  id: string;
  agentId: string;
  workspace?: string;
  commit?: string;
  simImage?: string;
  hypothesis: string;
  metrics: Record<string, number | string | boolean>;
  verified: boolean;
  notes?: string;
  timestamp: string;
}

export const ACTIVE_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set([
  "queued",
  "running",
  "idle",
  "waiting_approval",
  "paused"
]);

export function isAgentActive(status: AgentStatus): boolean {
  return ACTIVE_AGENT_STATUSES.has(status);
}
