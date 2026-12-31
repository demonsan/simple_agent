import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import {
  attenuateBudget,
  attenuateCapabilities,
  validateSpawnBudget
} from "./capabilities.js";
import { computeAdmissionSnapshot, scheduledCheckKind, shouldRun, type TimerCheckKind } from "./admission.js";
import { detectScopeConflicts, normalizePattern } from "./conflict.js";
import { computeProgressFingerprint, observeProgress, type ProgressObservationOptions } from "./progress-fuse.js";
import { evaluateResumeCondition, fileSignature, isTerminalStatus, parseResumeCondition, type ResumeWait } from "./resume-conditions.js";
import { makeId, nowIso, slugify } from "./ids.js";
import {
  isAgentActive,
  type AgentNode,
  type AgentStatus,
  type ApprovalRequest,
  type Blueprint,
  type Capabilities,
  type ExperimentRecord,
  type InboxEvent,
  type OutboxLevel,
  type OutboxMessage,
  type PersistedScopeLease,
  type ScopeLease,
  type ScopeLeaseFence,
  type TimerRecord
} from "./model.js";
import { assertClaudeEnvironmentAllowed, assertClaudeModelAllowed, ClaudeExclusionError } from "./claude-guard.js";
import { BlueprintRegistry } from "./registry.js";
import { BillingService } from "../billing/billing.js";
import { canWriteMemorySection, MemoryStore, type MemoryReadSection, type MemorySection } from "../memory/memory.js";
import { MemoryGitSync, type MemorySyncAction, type MemorySyncConfig, type MemorySyncResult } from "../memory/git-sync.js";
import { detectGitRepoRoot, runDockerSim, WorktreeManager } from "../resources/worktree.js";
import type {
  AgentSessionAdapter,
  AgentToolActivityEvent,
  AgentTraceEvent,
  AgentUsageEvent,
  SessionAdapterFactory
} from "../runtime/session-adapter.js";
import { formatToolArgsSummary, replayTraceFromSessionFile } from "../runtime/trace.js";
import { isTransientSessionError, raceWithAbort, TransientSessionError, TurnTimeoutError } from "../runtime/turn-timeout.js";
import { INBOX_LEASE_MS, SuperAgentStore, type ClaimedInboxEvent } from "../store/sqlite.js";
import {
  createAgentToolsExtension,
  type ReportResult,
  type SpawnAgentRequest,
  type SpawnAgentResult,
  type ToolHost
} from "../tools/agent-tools.js";

const MAX_TRACE_EVENTS_PER_AGENT = 200;
const TURN_LEASE_GRACE_MS = 5_000;
const ABORT_GRACE_MS = 1_000;

function eventKey(kind: string, ...identity: string[]): string {
  return JSON.stringify([kind, ...identity]);
}

interface SettledCheck { key: string; snapshot: string }

function reportSource(ev: InboxEvent): string | undefined {
  return (ev.kind === "report" || ev.kind === "handback") && typeof ev.payload.fromAgentId === "string"
    ? ev.payload.fromAgentId : undefined;
}

interface RunningTurn {
  agentId: string;
  reportOnly: boolean;
  exclusive: boolean;
  scopeFences: ScopeLeaseFence[];
  releasedWriteLeases: PersistedScopeLease[];
  checks: Map<string, SettledCheck>;
  contextDigests?: Record<string, string>;
  controller: AbortController;
  deadline: number;
  timeout: TurnTimeoutError;
  events: Map<string, ClaimedInboxEvent>;
  replies: Map<string, string>;
  inputs: Set<Promise<void>>;
  work: Set<Promise<unknown>>;
  promise: Promise<void>;
}

/** `delivered` means the decision and response event were committed together. */
export type ApprovalResolution =
  | { status: "delivered"; ok: true; eventId: string }
  | { status: "duplicate"; ok: true; eventId?: string }
  | { status: "closed" | "not_found"; ok: false; error: string };

/** Terminal (expired) agent statuses eligible for pruning. */
export const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(["completed", "stopped", "failed"]);

/** Completed/failed agents older than this are auto-pruned on startup (stopped agents are pruned immediately). */
export const STARTUP_PRUNE_AGE_MS = 15 * 60 * 1000;

export interface PruneAgentsOptions {
  /** Prune only this agent (plus its terminal descendants). */
  agentId?: string;
  /** Include `failed` agents (default true). */
  includeFailed?: boolean;
  /** Only prune agents whose last update is older than this many ms. */
  olderThanMs?: number;
}

export interface PruneAgentsResult {
  prunedIds: string[];
  error?: string;
}

export interface SuperAgentConfig {
  stateDir: string;
  memorySync?: MemorySyncConfig;
  dbPath?: string;
  blueprintsDir?: string;
  writableBlueprintsDir?: string;
  importPiSuiteUsage?: boolean;
  defaultSimImage?: string;
  maxGlobalAgents?: number;
  timerPollIntervalMs?: number;
  onOutbox?: (msg: OutboxMessage) => void;
  onAgentTextDelta?: (agentId: string, delta: string) => void;
  onAgentThinkingDelta?: (agentId: string, delta: string) => void;
  onAgentAssistantMessage?: (agentId: string, text: string) => void;
  onAgentToolActivity?: (event: AgentToolActivityEvent) => void;
  onAgentTraceEvent?: (event: AgentTraceEvent) => void;
  onAgentUsage?: (event: AgentUsageEvent) => void;
  onAgentTurnComplete?: (agentId: string) => void;
}

export type OrchestratorConfig = SuperAgentConfig;

const DEFAULT_ROOT_PROMPT = `You are the Root SuperAgent (always-on orchestrator) running on Pi Runtime.
Your job is to orchestrate parallel, dynamically-extensible Agent Teams without hardcoding roles:
1. Analyze human instructions (including jumping instructions, priority shifts, new unrelated tasks, and global constraints).
2. For each independent/unrelated task, dynamically spawn a dedicated SuperAgent or Subagent Team via sa_spawn_agent with:
   - isolated_worktree mode whenever editing a git repo (specify dynamic workspacePath & scopePatterns so parallel teams never conflict).
   - either a registered blueprint (sa_blueprint_list) OR an ad-hoc systemPrompt + capabilities tailored to the task.
3. For follow-ups/tweaks to an existing active task, steer the corresponding agent via sa_steer_agent instead of creating duplicate work.
4. For global cross-task rules from the human, call sa_policy_update to broadcast to all active agents.
5. For high-risk or ambiguous destructive actions, pause or ask via sa_request_approval.
6. Keep human communication concise and high-signal (use sa_report for milestones/ready/attention). Do not do heavy coding or long simulations yourself—delegate to isolated teams.`;

export class SuperAgentOrchestrator implements ToolHost {
  readonly store: SuperAgentStore;
  readonly registry: BlueprintRegistry;
  readonly worktrees: WorktreeManager;
  readonly memory: MemoryStore;
  private readonly memoryGit: MemoryGitSync;
  readonly billing: BillingService;

  private readonly sessionsDir: string;
  private readonly maxGlobalAgents: number;
  private readonly timerPollIntervalMs: number;
  private readonly turnLeaseMs: number;
  private readonly adapters = new Map<string, AgentSessionAdapter>();
  private readonly adapterContextDigests = new WeakMap<AgentSessionAdapter, Record<string, string>>();
  private readonly runningTurns = new Map<string, RunningTurn>();
  private readonly toolTurn = new AsyncLocalStorage<RunningTurn>();
  private readonly pendingSpawns = new Map<string, Promise<SpawnAgentResult>>();
  private readonly traceBuffers = new Map<string, AgentTraceEvent[]>();
  private defaultSimImage?: string;
  private timerHandle?: NodeJS.Timeout;
  private inboxTask?: Promise<void>;
  private inboxSetupController?: AbortController;
  private billingTask?: Promise<unknown>;
  private started = false;
  private stopping?: Promise<void>;
  readonly rootAgentId = "root";

  constructor(
    private readonly config: OrchestratorConfig,
    private readonly adapterFactory: SessionAdapterFactory
  ) {
    assertClaudeEnvironmentAllowed();
    fs.mkdirSync(config.stateDir, { recursive: true });
    this.sessionsDir = path.join(config.stateDir, "sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });

    this.store = new SuperAgentStore(config.dbPath ?? path.join(config.stateDir, "superagent.sqlite"));
    this.registry = new BlueprintRegistry(this.store, config.blueprintsDir, config.writableBlueprintsDir);
    this.worktrees = new WorktreeManager(config.stateDir);
    this.memory = new MemoryStore(config.stateDir);
    this.memoryGit = new MemoryGitSync(this.memory.rootDir, config.memorySync);
    this.billing = new BillingService(this.store, config.stateDir, { importPiSuiteUsage: config.importPiSuiteUsage ?? false });
    this.maxGlobalAgents = config.maxGlobalAgents ?? 16;
    this.timerPollIntervalMs = config.timerPollIntervalMs ?? 2000;
    this.turnLeaseMs = Math.max(INBOX_LEASE_MS, this.timerPollIntervalMs * 2 + TURN_LEASE_GRACE_MS);
    this.defaultSimImage = config.defaultSimImage ?? this.store.getKv<string>("defaultSimImage");
  }

  async start(beforeInbox?: () => void | Promise<void>): Promise<AgentNode> {
    assertClaudeEnvironmentAllowed();
    if (this.started) {
      return this.store.getAgent(this.rootAgentId)!;
    }

    // 1. Load declarative blueprints from disk
    this.registry.reloadFromDir();

    // 2. Ensure Root SuperAgent exists
    let root = this.store.getAgent(this.rootAgentId);
    const rootBp = this.registry.get("root-superagent");
    assertClaudeModelAllowed({ spec: root ? root.model : rootBp?.model });
    assertClaudeModelAllowed({ spec: this.store.getKv<string>("defaultModel") });
    this.started = true;
    if (!root) {
      const now = nowIso();
      root = {
        id: this.rootAgentId,
        name: rootBp?.name ?? "Root SuperAgent",
        parentId: null,
        rootId: this.rootAgentId,
        depth: 0,
        blueprintId: rootBp?.id ?? null,
        systemPrompt: rootBp?.systemPrompt ?? DEFAULT_ROOT_PROMPT,
        lifecycle: "always_on",
        status: "idle",
        capabilities: rootBp?.capabilities ?? {
          canSpawnSuper: true,
          canSpawnSub: true,
          canRoute: true,
          canTalkHuman: true,
          canRegisterBlueprint: true,
          canUpdatePolicy: true,
          allowDockerSim: true,
          tools: ["read", "grep", "find", "ls"],
          workspaceMode: "none"
        },
        budget: rootBp?.defaultBudget ?? {
          maxDepth: 4,
          maxChildren: 12,
          timeoutMs: 60 * 60 * 1000
        },
        scopePatterns: [],
        model: rootBp?.model,
        thinkingLevel: rootBp?.thinkingLevel,
        taskSummary: "Always-on Root SuperAgent orchestrating dynamic teams",
        createdAt: now,
        updatedAt: now
      };
      this.store.saveAgent(root);
    } else if (!isAgentActive(root.status)) {
      root.status = "idle";
      root.updatedAt = nowIso();
      this.store.saveAgent(root);
    }

    // 3. Auto-prune expired agents so restarts/reloads stay clean:
    //     stopped agents immediately; completed/failed ones once older than STARTUP_PRUNE_AGE_MS.
    this.pruneStartupExpired();

    // 4. Mark previously running agents as idle on cold restart and enqueue recovery notices
    for (const agent of this.store.listAgents({ activeOnly: true })) {
      if (agent.status === "running") {
        this.store.atomic(() => {
          const interruptedAt = agent.updatedAt;
          agent.status = "idle";
          agent.updatedAt = nowIso();
          this.store.saveAgent(agent);
          if (agent.id !== this.rootAgentId && !this.store.hasUnfinishedInboxEvent(agent.id)) {
            this.enqueueEvent({
              source: "system",
              targetAgentId: agent.id,
              threadId: agent.id,
              kind: "message",
              priority: "normal",
              dedupeKey: eventKey("recovery", agent.id, interruptedAt),
              payload: {
                text: "[Recovery] Host restarted. Check your workspace, git status, and progress.md before continuing."
              }
            });
          }
        });
      }
    }

    // Sweep after deciding whether a recovery notice is needed. An interrupted,
    // exhausted event must not be replaced with a new notice and a fresh retry budget.
    this.store.requeueExpiredInboxLeases();

    // Restore the UI before replaying pending outbox and inbox events.
    await beforeInbox?.();

    // 5. Start timer poller
    this.timerHandle = setInterval(() => {
      void this.pollTimers().catch((err) => this.reportBackgroundError("Timer poll failed", err));
    }, this.timerPollIntervalMs);
    this.timerHandle.unref();

    // 6. Flush any pending outbox & inbox
    this.flushOutbox();
    void this.drainInbox();

    // 7. Non-blocking billing backfill sync (session JSONL files + pi-agent-suite subagent usage)
    void this.billing.ensurePricingLoaded().then(() => {
      if (this.started) this.billingTask = this.billing.syncAll().catch(() => undefined);
    }).catch(() => undefined);

    return root;
  }

  stop(beforeClose?: () => void): Promise<void> {
    return this.stopping ??= this.stopRuntime(beforeClose);
  }

  private async stopRuntime(beforeClose?: () => void): Promise<void> {
    this.started = false;
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
    try {
      const interrupted = new TransientSessionError("Agent turn interrupted by shutdown");
      this.inboxSetupController?.abort(interrupted);
      for (const turn of this.runningTurns.values()) turn.controller.abort(interrupted);
      await this.inboxTask;
      await Promise.allSettled([...this.runningTurns.values()].map((turn) => turn.promise));
      await this.billingTask;
      beforeClose?.();
    } finally {
      for (const adapter of this.adapters.values()) adapter.dispose();
      this.adapters.clear();
      this.store.close();
    }
  }

  private pruneStartupExpired(): string[] {
    const cutoff = Date.now() - STARTUP_PRUNE_AGE_MS;
    return this.pruneWhere(
      (a) =>
        a.status === "stopped" ||
        ((a.status === "completed" || a.status === "failed") && Date.parse(a.updatedAt) <= cutoff)
    );
  }

  /**
   * Remove expired (terminal) non-root agents from SQLite, in-memory adapters and trace buffers.
   * - No agentId: prunes all `completed`/`stopped` (and `failed` unless includeFailed===false) agents,
   *   optionally only those older than `olderThanMs`. Agents that still have a surviving
   *   (non-pruned) child are kept so the tree never contains orphans.
   * - With agentId: prunes that terminal agent plus all its descendants (which must all be terminal).
   */
  pruneAgents(options: PruneAgentsOptions = {}): PruneAgentsResult {
    const includeFailed = options.includeFailed !== false;
    const isPrunableStatus = (s: AgentStatus) =>
      TERMINAL_AGENT_STATUSES.has(s) && (includeFailed || s !== "failed");

    if (options.agentId) {
      const target = this.store.getAgent(options.agentId);
      if (!target) return { prunedIds: [], error: `Agent ${options.agentId} not found.` };
      if (target.id === this.rootAgentId) return { prunedIds: [], error: "Cannot prune root SuperAgent." };
      if (!TERMINAL_AGENT_STATUSES.has(target.status)) {
        return {
          prunedIds: [],
          error: `Agent ${target.id} is still ${target.status}; only completed/stopped/failed agents can be pruned (use /stop first).`
        };
      }
      const descendants = this.listDescendants(target.id);
      const live = descendants.filter((d) => !TERMINAL_AGENT_STATUSES.has(d.status));
      if (live.length > 0) {
        return {
          prunedIds: [],
          error: `Agent ${target.id} has active descendant(s): ${live.map((d) => `${d.id}<${d.status}>`).join(", ")}`
        };
      }
      const ids = new Set([target.id, ...descendants.map((d) => d.id)]);
      return { prunedIds: this.deleteAgents(ids) };
    }

    const cutoff = options.olderThanMs !== undefined ? Date.now() - options.olderThanMs : undefined;
    return {
      prunedIds: this.pruneWhere(
        (a) => isPrunableStatus(a.status) && (cutoff === undefined || Date.parse(a.updatedAt) <= cutoff)
      )
    };
  }

  private pruneWhere(predicate: (a: AgentNode) => boolean): string[] {
    const all = this.store.listAgents();
    const candidates = new Set(
      all
        .filter((a) => a.id !== this.rootAgentId && !this.runningTurns.has(a.id) && predicate(a))
        .map((a) => a.id)
    );
    // Keep any candidate that still has a surviving child (avoid orphaned subtrees).
    let changed = true;
    while (changed) {
      changed = false;
      for (const a of all) {
        if (a.parentId && candidates.has(a.parentId) && !candidates.has(a.id)) {
          candidates.delete(a.parentId);
          changed = true;
        }
      }
    }
    return this.deleteAgents(candidates);
  }

  private deleteAgents(ids: Set<string>): string[] {
    const pruned: string[] = [];
    for (const id of ids) {
      if (id === this.rootAgentId) continue;
      const adapter = this.adapters.get(id);
      if (adapter) {
        void adapter.abort().catch(() => undefined);
        adapter.dispose();
        this.adapters.delete(id);
      }
      this.traceBuffers.delete(id);
      if (this.store.deleteAgent(id)) pruned.push(id);
    }
    return pruned;
  }

  setDefaultSimImage(image: string): void {
    this.defaultSimImage = image;
    this.store.setKv("defaultSimImage", image);
  }

  getDefaultSimImage(): string | undefined {
    return this.defaultSimImage;
  }

  /**
   * Returns the recent execution trace (prompts, assistant messages, and tool calls)
   * for any agent. Falls back to replaying Pi's session JSONL file if the in-memory
   * buffer is empty (e.g. after a restart/reload).
   */
  getAgentTrace(agentId: string, limit = MAX_TRACE_EVENTS_PER_AGENT): AgentTraceEvent[] {
    let buf = this.traceBuffers.get(agentId);
    if (!buf || buf.length === 0) {
      const node = this.store.getAgent(agentId);
      if (node?.sessionFile) {
        const replayed = replayTraceFromSessionFile(agentId, node.sessionFile, MAX_TRACE_EVENTS_PER_AGENT);
        if (replayed.length > 0) {
          buf = replayed;
          this.traceBuffers.set(agentId, buf);
        }
      }
    }
    if (!buf || buf.length === 0) return [];
    return buf.length > limit ? buf.slice(-limit) : [...buf];
  }

  private recordTraceEvent(event: AgentTraceEvent): void {
    let buf = this.traceBuffers.get(event.agentId);
    if (!buf) {
      buf = [];
      this.traceBuffers.set(event.agentId, buf);
    }

    // Coalesce consecutive streaming tool_update events for the same toolCallId
    // so long-running bash output doesn't evict older trace entries.
    if (event.kind === "tool_update" && buf.length > 0) {
      const last = buf[buf.length - 1];
      if (last.kind === "tool_update" && last.toolCallId === event.toolCallId) {
        buf[buf.length - 1] = event;
        this.config.onAgentTraceEvent?.(event);
        return;
      }
    }

    buf.push(event);
    if (buf.length > MAX_TRACE_EVENTS_PER_AGENT) {
      buf.splice(0, buf.length - MAX_TRACE_EVENTS_PER_AGENT);
    }
    this.config.onAgentTraceEvent?.(event);
  }

  /**
   * Entry point for human input (supports jumping instructions & @agent_id direct targeting).
   */
  async handleHumanInput(rawText: string, idempotencyKey = makeId("input")): Promise<{ routedTo: string; eventId: string }> {
    const result = this.store.atomic(() => {
      const key = eventKey("human-input", idempotencyKey);
      const existing = this.store.getInboxEventByDedupeKey(key);
      if (existing) return { routedTo: existing.targetAgentId ?? this.rootAgentId, eventId: existing.id };
      const text = rawText.trim();
      const direct = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
      const target = direct && this.store.getAgent(direct[1]);
      if (target) {
        this.reviveAgentForHuman(target);
        if (isAgentActive(target.status)) return this.enqueueHumanMessage(target.id, direct[2].trim(), key);
      }
      const root = this.store.getAgent(this.rootAgentId);
      if (root && !isAgentActive(root.status)) this.reviveAgentForHuman(root);
      return this.enqueueHumanMessage(this.rootAgentId, text, key);
    });
    this.drainInbox();
    return result;
  }

  private enqueueHumanMessage(agentId: string, text: string, dedupeKey: string): { routedTo: string; eventId: string } {
    const eventId = this.enqueueEvent({
      source: "human", targetAgentId: agentId, threadId: agentId,
      kind: agentId === this.rootAgentId ? "message" : "steer", priority: "human", dedupeKey, payload: { text }
    });
    return { routedTo: agentId, eventId };
  }

  /**
   * Send a human chat message directly to a specific agent (SuperAgent or Subagent).
   * Unlike the `@id` fallback in handleHumanInput, this never silently reroutes to root:
   * finished (completed/failed) agents are revived so the human can continue the conversation.
   */
  async sendHumanMessage(
    agentId: string,
    message: string,
    idempotencyKey = makeId("input")
  ): Promise<{ ok: boolean; routedTo?: string; eventId?: string; revived?: boolean; error?: string }> {
    const text = message.trim();
    if (!text) return { ok: false, error: "Message is empty." };
    const result = this.store.atomic(() => {
      const key = eventKey("human-input", idempotencyKey);
      const existing = this.store.getInboxEventByDedupeKey(key);
      if (existing) return { ok: true, routedTo: existing.targetAgentId ?? this.rootAgentId, eventId: existing.id, revived: false };
      const target = this.store.getAgent(agentId);
      if (!target) return { ok: false, error: `Agent ${agentId} not found.` };
      const revived = this.reviveAgentForHuman(target);
      if (!isAgentActive(target.status)) {
        return { ok: false, error: `Agent ${agentId} is not active (status=${target.status}).` };
      }
      return { ok: true, ...this.enqueueHumanMessage(agentId, text, key), revived };
    });
    if (result.ok) this.drainInbox();
    return result;
  }

  /** Re-activate a completed/failed agent when a human chats with it. */
  private reviveAgentForHuman(node: AgentNode): boolean {
    if (node.status !== "completed" && node.status !== "failed") return false;
    this.resetAgentToIdle(node);
    return true;
  }

  private resetAgentToIdle(node: AgentNode): void {
    if (node.status === "completed" || node.status === "failed") this.disposeAdapter(node.id);
    node.status = "idle";
    node.updatedAt = nowIso();
    this.store.saveAgent(node);
  }

  /** All descendants (children, grandchildren, ...) of an agent, in BFS order. */
  listDescendants(agentId: string): AgentNode[] {
    const all = this.store.listAgents();
    const out: AgentNode[] = [];
    const queue = [agentId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const a of all) {
        if (a.parentId === cur && a.id !== agentId) {
          out.push(a);
          queue.push(a.id);
        }
      }
    }
    return out;
  }

  /**
   * Wait for dispatch and active turns to settle. Deferred inbox events remain
   * queued until their backoff elapses or the target can receive them.
   */
  async waitForIdle(): Promise<void> {
    while (this.inboxTask || this.runningTurns.size > 0) {
      await Promise.allSettled([...this.runningTurns.values()].map((turn) => turn.promise));
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  enqueueEvent(input: {
    source: InboxEvent["source"];
    targetAgentId: string | null;
    threadId: string;
    kind: InboxEvent["kind"];
    priority: InboxEvent["priority"];
    payload: Record<string, unknown>;
    dedupeKey?: string;
  }): string {
    const ev: InboxEvent = {
      id: makeId("ev"),
      source: input.source,
      targetAgentId: input.targetAgentId,
      threadId: input.threadId,
      kind: input.kind,
      priority: input.priority,
      payload: input.payload,
      dedupeKey: input.dedupeKey,
      status: "pending",
      createdAt: nowIso()
    };
    if (this.store.enqueueInbox(ev)) return ev.id;
    return this.store.getInboxEventByDedupeKey(input.dedupeKey!)!.id;
  }

  private drainInbox(): void {
    if (this.inboxTask || !this.started) return;
    this.inboxTask = Promise.resolve().then(async () => {
      try {
        while (this.started) {
          const now = Date.now();
          // Report batches need an exclusive turn. Pi acknowledges queueing before consumption.
          const busy = [...this.runningTurns].filter(([id, turn]) =>
            turn.exclusive || turn.controller.signal.aborted || turn.deadline <= now || this.adapters.get(id)?.canQueueInput?.() === false
          ).map(([id]) => id);
          const batch = this.store.claimInboxBatch(now, INBOX_LEASE_MS, busy, [...this.runningTurns.keys()]);
          if (!batch) break;
          try {
            await this.dispatchInboxBatch(batch.recipientId, batch.events);
          } catch (err) {
            this.store.atomic(() => {
              for (const ev of batch.events) this.persistInboxFailure(ev, err);
            });
            this.flushOutbox();
          }
        }
      } catch (err) {
        this.reportBackgroundError("Inbox drain failed", err);
      } finally {
        this.inboxTask = undefined;
      }
    });
  }

  private admitInboxEvent(agentId: string, ev: ClaimedInboxEvent): boolean {
    const target = this.store.getAgent(ev.targetAgentId ?? this.rootAgentId);
    const redirected = !target || !isAgentActive(target.status);
    const recipient = redirected && (ev.kind === "report" || ev.kind === "handback" ||
      (ev.source === "human" && ev.kind !== "approval_response")) ? this.rootAgentId : ev.targetAgentId ?? this.rootAgentId;
    if (recipient !== agentId) {
      this.store.deferUnstartedInboxEvent(ev.id, ev.attempts);
      return false;
    }
    const status = shouldRun({ status: this.store.getAgent(agentId)?.status, event: ev });
    if (status === "NORMAL_RUN") return true;
    if (status === "BLOCKED_WAIT") this.store.deferUnstartedInboxEvent(ev.id, ev.attempts);
    else if (ev.kind === "report") throw new TransientSessionError("Report recipient is unavailable");
    else this.store.finishInboxEvent(ev.id, ev.attempts, "done");
    return false;
  }

  private evaluateInboxCheck(targetId: string, ev: ClaimedInboxEvent): SettledCheck | false | undefined {
    const info = ev.source === "timer" && ev.kind === "timer"
      ? ev.payload.admissionCheck as { kind: TimerCheckKind; timerId: string; artifacts: string[] } | undefined
      : undefined;
    if (info) {
      const artifacts = info.artifacts.map((file) => [file, fileSignature(file)] as const);
      // An inaccessible artifact cannot be declared unchanged.
      if (artifacts.every((entry): entry is readonly [string, string | null] => entry[1] !== undefined)) {
        const key = eventKey("settled-check", targetId, info.timerId);
        const snapshot = computeAdmissionSnapshot({
          children: this.store.listAgents({ parentId: targetId }).map((child) =>
            [child.id, child.status, child.updatedAt, child.lastReport?.fingerprint ?? child.lastReport?.at ?? null]),
          inboxCount: this.store.countInboxWork(targetId),
          artifacts
        });
        const decision = shouldRun({ status: this.store.getAgent(targetId)?.status, event: ev, checkKind: info.kind, snapshot, lastSettledSnapshot: this.store.getKv<string>(key) });
        if (decision !== "NORMAL_RUN") return false;
        return { key, snapshot };
      }
    }
  }

  private formatInboxBatch(events: ClaimedInboxEvent[]): string {
    const nextHigher = new Map<string, string>();
    const latestProgress = new Map<string, string>();
    const foldedInto = new Map<string, number>();
    const hidden = new Set<string>();
    for (const ev of [...events].reverse()) {
      const source = reportSource(ev);
      if (!source) continue;
      const kind = ev.kind === "handback" ? "handback" : ev.payload.kind;
      if (kind === "progress") {
        const winner = nextHigher.get(source) ?? latestProgress.get(source);
        if (winner) {
          hidden.add(ev.id);
          foldedInto.set(winner, (foldedInto.get(winner) ?? 0) + 1);
        } else latestProgress.set(source, ev.id);
      } else if (["milestone", "ready", "blocked", "failed", "handback", "approval_request"].includes(String(kind))) {
        nextHigher.set(source, ev.id);
      }
    }
    return events.filter((ev) => !hidden.has(ev.id)).map((ev) => {
      const count = foldedInto.get(ev.id);
      return this.formatEventPrompt(ev) + (count ? `\n(+${count} earlier progress folded)` : "");
    }).join("\n\n");
  }

  private formatEventPrompt(ev: InboxEvent): string {
    const p = ev.payload;
    switch (ev.kind) {
      case "handback":
        return `[Handback from ${String(p.fromAgentId)}] Reason: ${String(p.reason)}\nOriginal message:\n${String(p.message)}`;
      case "report":
        return `[Child Report from ${String(p.fromAgentId)} | ${String(p.kind)}${p.progressClass ? ` / ${String(p.progressClass)}` : ""}]\n${
          p.repeatFuseTriggered ? "[Repeat fuse: forced replan required. The child has stalled. Change the plan or stop the repeated work.]\n" : ""
        }${String(p.summary)}${
          p.details ? `\nDetails: ${JSON.stringify(p.details)}` : ""
        }`;
      case "timer":
        return p.resumeWhen ? `[Resume Condition Met: ${String(p.resumeWhen)}]\n${String(p.message)}`
          : `[Timer Fired: ${String(p.label)}]\n${String(p.message)}`;
      case "approval_response":
        return `[Human Approval Response for ${String(p.approvalId)}]\nDecision: ${
          p.approved ? "APPROVED" : "REJECTED"
        }${p.note ? `\nNote: ${String(p.note)}` : ""}`;
      case "policy_change":
        return `[Global Policy Updated v${String(p.version)}]\n${String(p.instructions)}`;
      default:
        return String(p.text ?? JSON.stringify(p));
    }
  }

  private async ensureAdapter(node: AgentNode, signal: AbortSignal): Promise<AgentSessionAdapter> {
    const existing = this.adapters.get(node.id);
    if (existing) return existing;

    const policy = this.store.getLatestPolicy();
    const { prompt: memoryContext, digests: { past_messages: _pastMessages, ...digests } } =
      this.memory.buildContextEnvelope(this.memoryContextOptions(node, { includePastMessages: true }));

    const envBanner = [
      `## Runtime Identity`,
      `- Agent ID: ${node.id} (${node.name})`,
      `- Parent ID: ${node.parentId ?? "none (root)"}`,
      `- Depth: ${node.depth} / maxDepth ${node.budget.maxDepth}`,
      `- Lifecycle: ${node.lifecycle}`,
      node.workspace
        ? `- Workspace: ${node.workspace.workingDir} (gitWorktree=${node.workspace.isGitWorktree}, branch=${node.workspace.branch ?? "n/a"}, BUILD_DIR=${node.workspace.buildDir}, TMPDIR=${node.workspace.tmpDir})`
        : `- Workspace: none (orchestration mode)`,
      node.scopePatterns.length > 0 ? `- Write Scopes: ${node.scopePatterns.join(", ")}` : undefined,
      this.defaultSimImage ? `- Default CPU Sim Docker Image: ${this.defaultSimImage}` : undefined,
      policy.instructions ? `\n## Global Policy (v${policy.version})\n${policy.instructions}` : undefined,
      memoryContext ? `\n${memoryContext}` : undefined
    ]
      .filter(Boolean)
      .join("\n");

    const fullPrompt = `${node.systemPrompt}\n\n${envBanner}`;
    const cwd = node.workspace?.workingDir ?? process.cwd();

    assertClaudeEnvironmentAllowed();
    assertClaudeModelAllowed({ spec: node.model });
    const adapter = await this.adapterFactory.create({
      node,
      systemPrompt: fullPrompt,
      cwd,
      sessionsDir: this.sessionsDir,
      extensionFactories: [createAgentToolsExtension(node, this)],
      onTextDelta: (agentId, delta) => {
        this.config.onAgentTextDelta?.(agentId, delta);
      },
      onThinkingDelta: (agentId, delta) => {
        this.config.onAgentThinkingDelta?.(agentId, delta);
      },
      onThinkingEnd: (agentId, text) => {
        this.recordTraceEvent({
          kind: "thinking",
          agentId,
          text,
          timestamp: nowIso()
        });
      },
      onAssistantMessageEnd: (agentId, text) => {
        this.recordTraceEvent({
          kind: "assistant_text",
          agentId,
          text,
          timestamp: nowIso()
        });
        this.config.onAgentAssistantMessage?.(agentId, text);
      },
      onAssistantError: (agentId, errorMessage) => {
        this.recordTraceEvent({
          kind: "error",
          agentId,
          message: errorMessage,
          timestamp: nowIso()
        });
      },
      onUsage: (event) => {
        try {
          this.billing.recordRealtimeUsage(event);
        } catch {
          // Never interrupt agent execution on billing persistence error
        }
        this.config.onAgentUsage?.(event);
      },
      onToolActivity: (event) => {
        if (event.phase === "start") {
          this.recordTraceEvent({
            kind: "tool_start",
            agentId: event.agentId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
            argsSummary: event.argsSummary ?? formatToolArgsSummary(event.toolName, event.args),
            timestamp: event.timestamp
          });
        } else if (event.phase === "update") {
          this.recordTraceEvent({
            kind: "tool_update",
            agentId: event.agentId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            partialOutput: event.partialOutput ?? "",
            timestamp: event.timestamp
          });
        } else {
          this.recordTraceEvent({
            kind: "tool_end",
            agentId: event.agentId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: Boolean(event.isError),
            durationMs: event.durationMs,
            outputPreview: event.outputPreview ?? "",
            details: event.details,
            timestamp: event.timestamp
          });
        }
        this.config.onAgentToolActivity?.(event);
      }
    });

    if (signal.aborted) {
      adapter.dispose();
      signal.throwIfAborted();
    }
    const latest = this.store.getAgent(node.id);
    if (!latest || !isAgentActive(latest.status)) {
      adapter.dispose();
      throw new Error(`Agent ${node.id} is no longer active`);
    }
    if (adapter.sessionFile && adapter.sessionFile !== latest.sessionFile) {
      latest.sessionFile = adapter.sessionFile;
      latest.updatedAt = nowIso();
      this.store.saveAgent(latest);
    }

    this.adapterContextDigests.set(adapter, digests);
    this.adapters.set(node.id, adapter);
    return adapter;
  }

  private memoryContextOptions(node: AgentNode, { includePastMessages = false }: { includePastMessages?: boolean }) {
    const isOrchestrator = node.parentId === null || node.capabilities.canSpawnSub || node.capabilities.canRoute;
    return { agentId: node.id, isOrchestrator, pastMessages: isOrchestrator && includePastMessages ? this.store.listRecentDeliveredOutbox(8) : [] };
  }

  private async dispatchInboxBatch(agentId: string, batch: ClaimedInboxEvent[]): Promise<void> {
    const checks = new Map<string, SettledCheck>();
    let events = batch.filter((ev) => {
      if (!this.admitInboxEvent(agentId, ev) || this.expireRedundantWake(agentId, ev)) return false;
      const check = this.evaluateInboxCheck(agentId, ev);
      if (check === false) {
        this.store.finishInboxEvent(ev.id, ev.attempts, "done");
        return false;
      }
      if (check) checks.set(ev.id, check);
      return true;
    });
    if (!events.length) return;
    const node = this.store.getAgent(agentId)!;
    const setup = new AbortController();
    this.inboxSetupController = setup;
    const setupTimer = setTimeout(() => setup.abort(new TransientSessionError("Agent session setup timed out")),
      INBOX_LEASE_MS - TURN_LEASE_GRACE_MS);
    let adapter: AgentSessionAdapter;
    try {
      adapter = await raceWithAbort(this.ensureAdapter(node, setup.signal), setup.signal);
    } finally {
      clearTimeout(setupTimer);
      this.inboxSetupController = undefined;
    }
    if (!this.started) throw new TransientSessionError("Inbox dispatch interrupted by shutdown");
    const latest = this.store.getAgent(agentId);
    const active = this.runningTurns.get(agentId);
    const now = Date.now();
    if (active && active.deadline <= now) active.controller.abort(active.timeout);
    events = this.store.atomic(() => events.filter((ev) => {
      const current = this.store.getInboxEvent(ev.id);
      if (current?.status === "expired") return false;
      if (current?.status !== "processing" || current.attempts !== ev.attempts || (current.leaseUntil ?? 0) < now) {
        throw new TransientSessionError("Inbox batch lease is no longer owned");
      }
      if (!this.admitInboxEvent(agentId, ev) || this.expireRedundantWake(agentId, ev)) return false;
      const check = checks.get(ev.id);
      const checkInFlight = check && active && [...active.checks.values()].some(
        (pending) => pending.key === check.key && pending.snapshot === check.snapshot
      );
      if (active && (active.exclusive || ev.kind === "report" || active.controller.signal.aborted || adapter.canQueueInput?.() === false || checkInFlight)) {
        this.store.deferUnstartedInboxEvent(ev.id, ev.attempts, now);
        return false;
      }
      return true;
    }));
    if (!latest || !events.length) return;
    const ev = events[0];
    const budget = latest.budget.timeoutMs;
    const timeoutMs = Number.isFinite(budget) ? Math.max(1, Math.min(Math.trunc(budget), 2_147_483_647)) : INBOX_LEASE_MS;
    const deadline = active?.deadline ?? now + timeoutMs;
    this.store.atomic(() => {
      for (const event of events) {
        if (!this.renewTurnInboxLease(event, deadline, now)) throw new TransientSessionError("Inbox batch lease is no longer owned");
      }
    });
    const context = active ? undefined : this.memory.buildContextEnvelope(
      { ...this.memoryContextOptions(latest, { includePastMessages: false }), omitUnchanged: true },
      this.adapterContextDigests.get(adapter)
    );
    const message = this.formatInboxBatch(events) + (context?.changed && context.prompt ? `\n\n[Memory context update]\n${context.prompt}` : "");
    this.recordTraceEvent({
      kind: "prompt", agentId, text: message,
      source: ev.payload.fromParent === true ? "parent" : ev.source, timestamp: nowIso()
    });

    if (active) {
      active.events.set(ev.id, ev);
      for (const [id, check] of checks) active.checks.set(id, check);
      const mode = ev.payload.mode === "followUp" && ev.kind === "steer" ? "followUp"
        : ev.priority === "human" || ev.kind === "steer" || ev.kind === "policy_change" ? "steer" : "followUp";
      const signal = active.controller.signal;
      const work = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.toolTurn.run(active, () => adapter[mode](message, signal));
      });
      this.trackTurnWork(active, work);
      const input = raceWithAbort(work, signal).then((result) => {
        if (result?.assistantText.trim()) active.replies.set(ev.id, result.assistantText.trim());
      }).catch((error) => {
        if (signal.aborted) return; // The turn settles all attached events on cancellation.
        active.events.delete(ev.id);
        active.checks.delete(ev.id);
        this.handleInboxError(ev, error);
      }).finally(() => active.inputs.delete(input));
      active.inputs.add(input);
      return;
    }

    latest.status = "running";
    latest.inboxTurnId = makeId("turn");
    latest.updatedAt = nowIso();
    this.store.saveAgent(latest);
    const turn: RunningTurn = {
      controller: new AbortController(), deadline, timeout: new TurnTimeoutError(timeoutMs),
      agentId, reportOnly: events.every((event) => event.kind === "report"), exclusive: events.some((event) => event.kind === "report"),
      scopeFences: this.store.listActiveScopeLeases(undefined, now, agentId).map(({ id, leaseEpoch }) => ({ id, leaseEpoch })),
      releasedWriteLeases: [],
      checks, contextDigests: context?.digests,
      events: new Map(events.map((event) => [event.id, event])), replies: new Map(), inputs: new Set(), work: new Set(), promise: Promise.resolve()
    };
    this.runningTurns.set(agentId, turn);
    turn.promise = this.runTurn(latest, adapter, turn, ev.id, message)
      .catch((err) => this.reportBackgroundError(`Agent ${agentId} turn settlement failed`, err));
  }

  private expireRedundantWake(agentId: string, ev: ClaimedInboxEvent): boolean {
    if (agentId !== this.rootAgentId || ev.kind !== "timer" || typeof ev.payload.waitId !== "string") return false;
    return this.store.atomic(() => {
      const wait = this.store.getResumeWait(String(ev.payload.waitId));
      if (!wait?.metTurnId || !this.store.hasDeliveredTurnReport(wait.condition.target, wait.metTurnId)) return false;
      const current = this.store.getInboxEvent(ev.id);
      if (current?.status === "processing" && current.attempts === ev.attempts) {
        this.store.expireInboxEvent(current, "Source turn report already delivered");
        this.store.expireResumeWait(wait.id);
      }
      return true;
    });
  }

  private renewTurnInboxLease(ev: ClaimedInboxEvent, deadline: number, now: number): boolean {
    // Keep crash recovery bounded even if an agent has an hour-long turn budget.
    const until = Math.min(deadline + TURN_LEASE_GRACE_MS, now + this.turnLeaseMs);
    if (!this.store.extendInboxLease(ev.id, ev.attempts, until, now)) return false;
    ev.leaseUntil = Math.max(ev.leaseUntil, until);
    return true;
  }

  private trackTurnWork(turn: RunningTurn, work: Promise<unknown>): void {
    turn.work.add(work);
    const remove = () => { turn.work.delete(work); };
    void work.then(remove, remove);
  }

  private async runTurn(node: AgentNode, adapter: AgentSessionAdapter, turn: RunningTurn, primaryId: string, text: string): Promise<void> {
    const { controller, timeout } = turn;
    const timer = setTimeout(() => controller.abort(timeout), Math.max(0, turn.deadline - Date.now()));
    let failure: { reason: unknown } | undefined;
    try {
      const work = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return this.toolTurn.run(turn, () => turn.exclusive && adapter.promptReport
          ? adapter.promptReport(text, controller.signal) : adapter.prompt(text, controller.signal));
      });
      this.trackTurnWork(turn, work);
      const reply = (await raceWithAbort(work, controller.signal)).assistantText.trim();
      if (reply) turn.replies.set(primaryId, reply);
      while (turn.inputs.size) await Promise.allSettled(turn.inputs);
      controller.signal.throwIfAborted();
      if (Date.now() >= turn.deadline) throw timeout;
    } catch (reason) {
      failure = { reason };
      controller.abort(reason);
      await this.abortTurnAdapter(node.id, adapter, turn);
    } finally {
      clearTimeout(timer);
    }

    const nonTransientFailure = failure && !isTransientSessionError(failure.reason) ? failure : undefined;
    try {
      const settledSuccessfully = this.store.atomic(() => {
        const now = Date.now();
        const liveEvents = [...turn.events.values()].filter((ev) => this.store.getInboxEvent(ev.id)?.status !== "expired");
        if (!failure && liveEvents.some((ev) => {
          const current = this.store.getInboxEvent(ev.id);
          return current?.status !== "processing" || current.attempts !== ev.attempts || (current.leaseUntil ?? 0) < now;
        })) failure = { reason: new TransientSessionError("Inbox batch lease is no longer owned") };
        const replyWithoutPrimary = liveEvents.some((ev) => ev.id === primaryId) ? undefined : turn.replies.get(primaryId);
        let settled = false;
        for (const ev of liveEvents) {
          if (failure) {
            settled = this.persistInboxFailure(ev, failure.reason, node) || settled;
          } else if (this.store.finishInboxEvent(ev.id, ev.attempts, "done", undefined, now, node.id)) {
            settled = true;
            const check = turn.checks.get(ev.id);
            if (check) this.store.setKv(check.key, check.snapshot);
            const reply = turn.replies.get(ev.id) ?? (ev === liveEvents[0] ? replyWithoutPrimary : undefined);
            if (node.id === this.rootAgentId && reply) this.persistOutbox(node.id, "info", "SuperAgent", reply);
          }
        }
        if (!settled) return;
        const latest = this.store.getAgent(node.id);
        if (!latest) return;
        if (nonTransientFailure && !turn.reportOnly) {
          latest.lastReport = { kind: "failed", summary: String(nonTransientFailure.reason), at: nowIso() };
          if (latest.status === "running") {
            latest.status = latest.id === this.rootAgentId || latest.lifecycle === "always_on" ? "idle" : "failed";
          }
        } else if (latest.status === "running") {
          latest.status = !failure && latest.lifecycle === "ephemeral" ? "completed" : "idle";
        }
        if (adapter.sessionFile) latest.sessionFile = adapter.sessionFile;
        latest.updatedAt = nowIso();
        this.store.saveAgent(latest);
        if (latest.status === "completed" || latest.status === "failed") this.store.releaseAgentScopeLeases(node.id, turn.scopeFences);
        return !failure;
      });
      if (settledSuccessfully && turn.contextDigests) this.adapterContextDigests.set(adapter, turn.contextDigests);
      this.flushOutbox();
    } finally {
      if ((nonTransientFailure || this.store.getAgent(node.id)?.status === "stopped") && this.adapters.get(node.id) === adapter) {
        this.disposeAdapter(node.id);
      }
      this.runningTurns.delete(node.id);
      this.drainInbox();
      this.config.onAgentTurnComplete?.(node.id);
    }
  }

  private async abortTurnAdapter(agentId: string, adapter: AgentSessionAdapter, turn: RunningTurn): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const drained = await Promise.race([
        Promise.all([Promise.resolve().then(() => adapter.abort({ discardQueued: true })), Promise.allSettled(turn.work)])
          .then(() => true, () => false),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ABORT_GRACE_MS); })
      ]);
      if (!drained && this.adapters.get(agentId) === adapter) this.disposeAdapter(agentId);
    } finally {
      clearTimeout(timer);
    }
  }

  private disposeAdapter(agentId: string): void {
    const adapter = this.adapters.get(agentId);
    if (!adapter) return;
    this.adapters.delete(agentId);
    try { adapter.dispose(); } catch (err) { this.reportBackgroundError(`Agent ${agentId} adapter disposal failed`, err); }
  }

  private handleInboxError(ev: ClaimedInboxEvent, error: unknown): void {
    this.store.atomic(() => this.persistInboxFailure(ev, error));
    this.flushOutbox();
  }

  private persistInboxFailure(ev: ClaimedInboxEvent, error: unknown, node?: AgentNode): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = ev.kind === "report" || isTransientSessionError(error)
      ? this.store.retryInboxEvent(ev.id, ev.attempts, message)
      : this.store.finishInboxEvent(ev.id, ev.attempts, "failed", message) ? "failed" : undefined;
    if (outcome === "failed") {
      const summary = this.store.getInboxEvent(ev.id)?.error ?? message;
      if (node && this.store.getAgent(node.id)?.status === "stopped") return true;
      if (node?.parentId) {
        this.enqueueEvent({
          source: "agent", targetAgentId: node.parentId, threadId: node.parentId, kind: "report",
          priority: "normal", dedupeKey: eventKey("turn-failure", ev.id),
          payload: { fromAgentId: node.id, kind: "failed", summary, sourceTurnId: node.inboxTurnId }
        });
      } else {
        this.persistOutbox(node?.id ?? ev.targetAgentId ?? this.rootAgentId, "error", "Inbox delivery failed", summary);
      }
    }
    return outcome !== undefined;
  }

  private reportBackgroundError(title: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    try { this.emitOutbox(this.rootAgentId, "error", title, message); }
    catch { console.error(`${title}: ${message}`); }
  }

  private emitOutbox(agentId: string, level: OutboxLevel, title: string, body: string): OutboxMessage {
    const msg = this.persistOutbox(agentId, level, title, body);
    this.flushOutbox();
    return msg;
  }

  private persistOutbox(agentId: string, level: OutboxLevel, title: string, body: string): OutboxMessage {
    const msg: OutboxMessage = {
      id: makeId("out"),
      agentId,
      level,
      title,
      body,
      status: "pending",
      createdAt: nowIso()
    };
    this.store.enqueueOutbox(msg);
    return msg;
  }

  private flushOutbox(): void {
    if (!this.config.onOutbox) return;
    for (const msg of this.store.listPendingOutbox()) {
      this.config.onOutbox(msg);
      this.store.markOutboxDelivered(msg.id);
    }
  }

  async pollTimers(now = Date.now()): Promise<number> {
    try {
      for (const [agentId, turn] of this.runningTurns) {
        if (turn.controller.signal.aborted || turn.deadline <= now) continue;
        if (!this.store.renewAgentScopeLeases(agentId, turn.scopeFences, now)) {
          turn.controller.abort(new TransientSessionError("Scope lease fence is no longer current"));
          continue;
        }
        for (const ev of turn.events.values()) {
          if (this.store.getInboxEvent(ev.id)?.status === "expired") continue;
          const renewalDue = ev.leaseUntil < turn.deadline + TURN_LEASE_GRACE_MS && ev.leaseUntil - now <= this.turnLeaseMs / 2;
          if (renewalDue && !this.renewTurnInboxLease(ev, turn.deadline, now)) {
            turn.controller.abort(new TransientSessionError("Inbox turn lease is no longer owned"));
            break;
          }
        }
      }
      this.store.expireScopeLeases(now);
      this.store.requeueExpiredInboxLeases(now);
      return this.store.atomic(() => {
        const due = this.store.getDueTimers(new Date(now).toISOString());
        for (const timer of due) {
          const scheduledAt = timer.dueAt;
          const checkKind = timer.kind === "schedule" ? scheduledCheckKind(timer.label, timer.checkKind) : undefined;
          if (timer.kind === "schedule" && timer.intervalMs && timer.intervalMs > 0) {
            timer.dueAt = new Date(now + timer.intervalMs).toISOString();
          } else {
            timer.status = "fired";
          }
          this.store.saveTimer(timer);
          this.enqueueEvent({
            source: "timer", targetAgentId: timer.targetAgentId, threadId: timer.targetAgentId,
            kind: "timer", priority: "normal", dedupeKey: eventKey("timer", timer.id, scheduledAt),
            payload: {
              label: timer.label, ...timer.payload,
              admissionCheck: checkKind
                ? { kind: checkKind, timerId: timer.id, artifacts: timer.trackedArtifacts ?? [] }
                : undefined
            }
          });
        }
        let woken = 0;
        for (const wait of this.store.listPendingResumeWaits()) {
          const file = wait.condition.type === "file_changed" ? fileSignature(wait.condition.target) : undefined;
          if (file === null) this.store.resetResumeFileBaseline(wait.id);
          if (!evaluateResumeCondition(wait, now, file)) continue;
          if (wait.agentId === this.rootAgentId && wait.metTurnId &&
            this.store.hasDeliveredTurnReport(wait.condition.target, wait.metTurnId)) {
            this.store.expireResumeWait(wait.id);
            continue;
          }
          if (!this.store.markResumeWaitFired(wait.id, now)) continue;
          this.enqueueEvent({
            source: "timer", targetAgentId: wait.agentId, threadId: wait.agentId,
            kind: "timer", priority: "normal", dedupeKey: eventKey("resume-wait", wait.id),
            payload: { resumeWhen: `${wait.condition.type}:${wait.condition.target}`, message: wait.message, waitId: wait.id }
          });
          woken++;
        }
        return due.length + woken;
      });
    } finally {
      // A retry may be due even when no timer fired or a timer transaction failed.
      this.drainInbox();
    }
  }

  // =========================================================================
  // ToolHost implementation (invoked by dynamic agents & CLI)
  // =========================================================================

  async spawnAgent(parentId: string, req: SpawnAgentRequest): Promise<SpawnAgentResult> {
    const spec = req.model ?? (req.blueprintId ? this.registry.get(req.blueprintId)?.model : undefined);
    try {
      assertClaudeEnvironmentAllowed();
      assertClaudeModelAllowed({ spec });
      if (spec) await this.adapterFactory.validateModel?.(spec);
    } catch (error) {
      if (error instanceof ClaudeExclusionError) return { ok: false, error: error.message };
      throw error;
    }
    if (req.idempotencyKey === undefined) return this.spawnAgentOnce(parentId, req);
    const key = eventKey("spawn", parentId, req.idempotencyKey);
    const saved = this.getSpawnResult(key);
    if (saved) return saved;
    const pending = this.pendingSpawns.get(key);
    if (pending) return pending;
    const work = this.spawnAgentOnce(parentId, req, key);
    this.pendingSpawns.set(key, work);
    try {
      return await work;
    } finally {
      this.pendingSpawns.delete(key);
    }
  }

  private getSpawnResult(key: string): SpawnAgentResult | undefined {
    const saved = this.store.getKv<SpawnAgentResult>(key);
    if (!saved?.agent) return saved;
    return { ...saved, agent: this.store.getAgent(saved.agent.id) ?? saved.agent };
  }

  private async spawnAgentOnce(parentId: string, req: SpawnAgentRequest, key?: string): Promise<SpawnAgentResult> {
    const parent = this.store.getAgent(parentId);
    if (!parent) return { ok: false, error: `Parent agent ${parentId} not found.` };

    const bp = req.blueprintId ? this.registry.get(req.blueprintId) : undefined;
    if (req.blueprintId && !bp) {
      return { ok: false, error: `Blueprint '${req.blueprintId}' not found.` };
    }
    if (!bp && !req.systemPrompt) {
      return { ok: false, error: "Either blueprintId or ad-hoc systemPrompt must be provided." };
    }

    // Merge blueprint defaults with explicit request overrides
    const requestedCaps: Partial<Capabilities> = {
      ...(bp?.capabilities ?? {}),
      ...(req.capabilities ?? {}),
      workspaceMode: req.workspaceMode ?? req.capabilities?.workspaceMode ?? bp?.capabilities.workspaceMode ?? (req.workspacePath ? "isolated_worktree" : "none")
    };

    const spawningSuper = Boolean(requestedCaps.canSpawnSub || requestedCaps.canSpawnSuper);
    const activeAgents = this.store.listAgents({ activeOnly: true });
    const activeChildren = activeAgents.filter((a) => a.parentId === parent.id).length;

    const budgetCheck = validateSpawnBudget(
      parent,
      activeChildren,
      activeAgents.length,
      this.maxGlobalAgents,
      spawningSuper
    );
    if (!budgetCheck.ok) {
      return { ok: false, error: budgetCheck.reason };
    }

    const { capabilities, clamped } = attenuateCapabilities(parent, requestedCaps);
    const budget = attenuateBudget(parent.budget, {
      maxDepth: req.maxDepth ?? bp?.defaultBudget.maxDepth,
      maxChildren: req.maxChildren ?? bp?.defaultBudget.maxChildren,
      timeoutMs: req.timeoutMs ?? bp?.defaultBudget.timeoutMs
    });

    const agentId = makeId(spawningSuper ? "super" : "sub");
    const name = req.name ?? bp?.name ?? agentId;
    const scopePatterns = req.scopePatterns ?? [];

    // Dynamic workspace & worktree conflict check BEFORE creating worktree
    let workspace = undefined;
    let leaseRepoRoot: string | undefined;

    // Collect ancestor IDs so a Team Lead can delegate sub-scopes inside its own worktree
    // to child subagents without colliding with its own parent lease (siblings still block each other!).
    const ancestorIds: string[] = [];
    let cursor: AgentNode | undefined = parent;
    while (cursor) {
      ancestorIds.push(cursor.id);
      cursor = cursor.parentId ? this.store.getAgent(cursor.parentId) : undefined;
    }

    if (capabilities.workspaceMode === "inherit_parent") {
      if (!parent.workspace) {
        return {
          ok: false,
          error: `Parent agent ${parent.id} has no workspace to inherit for workspaceMode='inherit_parent'.`
        };
      }
      leaseRepoRoot = parent.workspace.repoRoot ?? parent.workspace.sourcePath;
      if (scopePatterns.length > 0) {
        const activeLeases = this.store.listActiveScopeLeases(leaseRepoRoot);
        const conflictReport = detectScopeConflicts(
          leaseRepoRoot,
          scopePatterns,
          "write",
          activeLeases,
          ancestorIds
        );
        if (conflictReport.hasWriteConflict) {
          return {
            ok: false,
            conflictReport,
            error: `Write scope conflict detected in ${leaseRepoRoot} with active agent(s): ${conflictReport.blockingConflicts
              .map((c) => `${c.lease.agentId} (${c.existingPattern})`)
              .join(", ")}`
          };
        }
      }
      workspace = { ...parent.workspace };
    } else if (req.workspacePath && capabilities.workspaceMode !== "none") {
      const resolvedPath = path.resolve(req.workspacePath);
      const repoRoot = (await detectGitRepoRoot(resolvedPath)) ?? resolvedPath;
      leaseRepoRoot = repoRoot;

      if (scopePatterns.length > 0 && capabilities.workspaceMode === "isolated_worktree") {
        const activeLeases = this.store.listActiveScopeLeases(repoRoot);
        const conflictReport = detectScopeConflicts(repoRoot, scopePatterns, "write", activeLeases);
        if (conflictReport.hasWriteConflict) {
          return {
            ok: false,
            conflictReport,
            error: `Write scope conflict detected in ${repoRoot} with active agent(s): ${conflictReport.blockingConflicts
              .map((c) => `${c.lease.agentId} (${c.existingPattern})`)
              .join(", ")}`
          };
        }
      }

      workspace = await this.worktrees.prepare({
        agentId,
        taskSlug: slugify(name, 20),
        sourcePath: resolvedPath,
        mode: capabilities.workspaceMode,
        baseRef: req.baseRef
      });
    }

    const systemPrompt = bp
      ? req.systemPrompt
        ? `${bp.systemPrompt}\n\n## Additional Role Instructions\n${req.systemPrompt}`
        : bp.systemPrompt
      : req.systemPrompt!;

    const now = nowIso();
    const node: AgentNode = {
      id: agentId,
      name,
      parentId: parent.id,
      rootId: parent.rootId,
      depth: parent.depth + 1,
      blueprintId: bp?.id ?? null,
      systemPrompt,
      lifecycle: req.lifecycle ?? bp?.defaultLifecycle ?? (spawningSuper ? "ticket" : "ephemeral"),
      status: "queued",
      capabilities,
      budget,
      workspace,
      scopePatterns,
      model: req.model ?? bp?.model,
      thinkingLevel: req.thinkingLevel ?? bp?.thinkingLevel,
      taskSummary: req.task,
      createdAt: now,
      updatedAt: now
    };

    const result = this.store.atomic<SpawnAgentResult>(() => {
      const saved = key === undefined ? undefined : this.getSpawnResult(key);
      if (saved) return saved;
      if (this.store.getAgent(parentId)?.status === "stopped") return { ok: false, error: `Agent ${parentId} is stopped.` };
      if (leaseRepoRoot && scopePatterns.length > 0 && capabilities.workspaceMode !== "shared_ro") {
        const fenceError = this.turnScopeFenceError(parentId);
        if (fenceError) return { ok: false, error: fenceError };
        const conflicts = detectScopeConflicts(leaseRepoRoot, scopePatterns, "write", this.store.listActiveScopeLeases(leaseRepoRoot),
          capabilities.workspaceMode === "inherit_parent" ? ancestorIds : undefined);
        if (conflicts.hasWriteConflict) return { ok: false, conflictReport: conflicts, error: `Write scope conflict detected in ${leaseRepoRoot}` };
      }
      this.store.saveAgent(node);
      if (leaseRepoRoot && scopePatterns.length > 0) {
        const lease: ScopeLease = {
          id: makeId("lease"),
          agentId: node.id,
          repoRoot: leaseRepoRoot,
          patterns: scopePatterns,
          mode: capabilities.workspaceMode === "shared_ro" ? "read" : "write",
          active: true,
          createdAt: now
        };
        this.store.saveScopeLease(lease);
      }
      this.enqueueEvent({
        source: "agent", targetAgentId: node.id, threadId: node.id, kind: "steer", priority: "normal",
        dedupeKey: eventKey("spawn-task", node.id), payload: { text: req.task, fromParent: true, fromAgentId: parentId }
      });
      const created: SpawnAgentResult = { ok: true, agent: node, clampedCapabilities: clamped.length ? clamped : undefined };
      if (key !== undefined) this.store.setKv(key, created);
      return created;
    });
    if (result.agent?.id !== node.id && workspace && capabilities.workspaceMode !== "inherit_parent") {
      await this.worktrees.cleanup(workspace, { removeBranch: true });
    }
    this.drainInbox();
    return result;
  }

  async steerAgent(
    fromAgentId: string,
    targetAgentId: string,
    message: string,
    mode: "steer" | "followUp" = "steer",
    idempotencyKey = makeId("steer")
  ): Promise<{ ok: boolean; error?: string }> {
    const dedupeKey = eventKey("steer", fromAgentId, idempotencyKey);
    const result = this.store.atomic(() => {
      if (this.store.getInboxEventByDedupeKey(dedupeKey)) return { ok: true };
      if (this.store.getAgent(fromAgentId)?.status === "stopped") return { ok: false, error: `Agent ${fromAgentId} is stopped.` };
      const target = this.store.getAgent(targetAgentId);
      if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
      if (target.status === "failed") this.resetAgentToIdle(target);
      if (!isAgentActive(target.status)) {
        return { ok: false, error: `Agent ${targetAgentId} is not active (status=${target.status}).` };
      }
      const human = fromAgentId === "human";
      this.enqueueEvent({
        source: human ? "human" : "agent", targetAgentId: target.id, threadId: target.id,
        kind: "steer", priority: human ? "human" : "normal", dedupeKey,
        payload: { text: `[Message from ${fromAgentId}]\n${message}`, mode, fromParent: !human, fromAgentId }
      });
      return { ok: true };
    });
    if (result.ok) this.drainInbox();
    return result;
  }

  async stopAgent(
    _fromAgentId: string,
    targetAgentId: string,
    reason: string
  ): Promise<{ ok: boolean; stoppedIds?: string[]; error?: string }> {
    const target = this.store.getAgent(targetAgentId);
    if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
    if (target.id === this.rootAgentId) {
      return { ok: false, error: "Cannot stop root SuperAgent; use shutdown instead." };
    }

    // Collect full subtree (BFS)
    const allAgents = this.store.listAgents();
    const toStop: AgentNode[] = [];
    const queue: AgentNode[] = [target];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      toStop.push(cur);
      for (const child of allAgents) {
        if (child.parentId === cur.id) {
          queue.push(child);
        }
      }
    }

    const stoppedIds = this.store.atomic(() => {
      const stopped: string[] = [];
      for (const node of toStop) {
        if (node.id !== targetAgentId && !isAgentActive(node.status)) continue;
        node.status = "stopped";
        node.updatedAt = nowIso();
        node.lastReport = { kind: "blocked", summary: `Stopped: ${reason}`, at: node.updatedAt };
        this.store.saveAgent(node);
        this.store.releaseAgentScopeLeases(node.id);
        stopped.push(node.id);
      }
      this.store.expireStoppedAgentWork(toStop.map((node) => node.id));
      return stopped;
    });
    await Promise.all(stoppedIds.map(async (id) => {
      const turn = this.runningTurns.get(id);
      if (turn) {
        turn.controller.abort(new TransientSessionError(`Agent ${id} stopped`));
        return;
      }
      const adapter = this.adapters.get(id);
      if (adapter) {
        this.adapters.delete(id);
        try { await adapter.abort({ discardQueued: true }); }
        catch (err) { this.reportBackgroundError(`Agent ${id} stop abort failed`, err); }
        finally { adapter.dispose(); }
      }
    }));
    return { ok: true, stoppedIds };
  }

  async pauseAgent(
    _fromAgentId: string,
    targetAgentId: string,
    reason: string
  ): Promise<{ ok: boolean; error?: string }> {
    const target = this.store.getAgent(targetAgentId);
    if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
    const adapter = this.adapters.get(target.id);
    if (adapter && adapter.isStreaming()) {
      await adapter.abort().catch(() => undefined);
    }
    target.status = "paused";
    target.lastReport = { kind: "progress", summary: `Paused: ${reason}`, at: nowIso() };
    target.updatedAt = nowIso();
    this.store.saveAgent(target);
    return { ok: true };
  }

  async resumeAgent(
    fromAgentId: string,
    targetAgentId: string,
    note?: string,
    idempotencyKey = makeId("resume")
  ): Promise<{ ok: boolean; error?: string }> {
    const dedupeKey = eventKey("resume", fromAgentId, idempotencyKey);
    const result = this.store.atomic(() => {
      if (this.store.getInboxEventByDedupeKey(dedupeKey)) return { ok: true };
      const target = this.store.getAgent(targetAgentId);
      if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
      this.resetAgentToIdle(target);
      this.enqueueEvent({
        source: "system", targetAgentId, threadId: targetAgentId,
        kind: "steer", priority: "normal", dedupeKey,
        payload: { text: note ? `[Resumed]\n${note}` : "[Resumed] Continue your task from your last checkpoint." }
      });
      return { ok: true };
    });
    if (result.ok) this.drainInbox();
    return result;
  }

  listAgents(_requesterId: string): AgentNode[] {
    return this.store.listAgents();
  }

  async handback(agentId: string, message: string, reason: string, idempotencyKey = makeId("handback")): Promise<{ ok: boolean; routedTo: string }> {
    const dedupeKey = eventKey("handback", agentId, idempotencyKey);
    const original = this.store.getInboxEventByDedupeKey(dedupeKey);
    if (original?.targetAgentId) return { ok: true, routedTo: original.targetAgentId };
    const node = this.store.getAgent(agentId);
    const parentId = node?.parentId ?? this.rootAgentId;
    if (node?.status === "stopped") return { ok: false, routedTo: parentId };
    this.enqueueEvent({
      source: "agent",
      targetAgentId: parentId,
      threadId: parentId,
      kind: "handback",
      priority: "human",
      dedupeKey,
      payload: { fromAgentId: agentId, message, reason }
    });
    void this.drainInbox();
    return { ok: true, routedTo: parentId };
  }

  async report(
    agentId: string,
    kind: "progress" | "milestone" | "ready" | "blocked" | "failed",
    summary: string,
    details?: Record<string, unknown>,
    idempotencyKey = makeId("report"),
    options: ProgressObservationOptions = {}
  ): Promise<ReportResult> {
    const key = eventKey("report", agentId, idempotencyKey);
    let completedDream = false;
    const result = this.store.atomic<ReportResult>(() => {
      const original = this.store.getInboxEventByDedupeKey(key)?.payload;
      if (original) return {
        ok: true,
        fingerprint: typeof original.fingerprint === "string" ? original.fingerprint : undefined,
        repeatFuseTriggered: original.repeatFuseTriggered === true
      };
      const previousResult = this.store.getKv<ReportResult | true>(key);
      if (previousResult) return previousResult === true ? { ok: true } : previousResult;
      if (this.turnScopeFenceError(agentId)) return { ok: false };
      const node = this.store.getAgent(agentId);
      if (!node || node.status === "stopped") return { ok: false };
      node.inboxTurnId ??= makeId("turn");

      const fingerprint = computeProgressFingerprint(kind, summary, details, options);
      const progress = observeProgress(fingerprint, options.progressClass, this.store.getLatestProgressObservation(agentId));
      this.store.addProgressObservation(agentId, options.progressClass, progress);
      const observation = { progressClass: options.progressClass, fingerprint, repeatFuseTriggered: progress.repeatFuseTriggered };
      const reportResult = { ok: true, fingerprint, repeatFuseTriggered: progress.repeatFuseTriggered };
      node.updatedAt = nowIso();
      node.lastReport = { kind, summary, details, ...observation, at: node.updatedAt };
      if (kind === "ready" && node.lifecycle !== "always_on") node.status = "completed";
      else if (kind === "failed") node.status = "failed";
      if (node.status === "completed" || node.status === "failed") {
        const dreamKey = `memoryDreamer:${agentId}`;
        if (this.store.getKv<boolean>(dreamKey)) {
          completedDream = node.status === "completed";
          this.store.setKv(dreamKey, false);
        }
      }
      this.store.saveAgent(node);
      if (node.status === "completed" || node.status === "failed") {
        this.store.releaseAgentScopeLeases(node.id, this.getScopeTurn(node.id)?.scopeFences);
      }

      if (node.parentId) {
        this.enqueueEvent({
          source: "agent", targetAgentId: node.parentId, threadId: node.parentId, kind: "report",
          priority: progress.repeatFuseTriggered || kind === "blocked" || kind === "failed" ? "human" : "normal", dedupeKey: key,
          payload: { fromAgentId: agentId, kind, summary, details, sourceTurnId: node.inboxTurnId, ...observation }
        });
      } else {
        this.store.setKv(key, reportResult);
      }
      if (node.capabilities.canTalkHuman || node.parentId === null) {
        const levels: Record<typeof kind, OutboxLevel> = {
          progress: "info", milestone: "milestone", ready: "ready", blocked: "attention", failed: "error"
        };
        if (progress.repeatFuseTriggered && !node.parentId) {
          this.persistOutbox(agentId, "attention", `[${node.name}] Forced replan required`, summary);
        } else {
          this.persistOutbox(agentId, levels[kind], `[${node.name}] ${kind}`, summary);
        }
      }
      return reportResult;
    });
    if (completedDream) this.scheduleMemorySync();
    this.drainInbox();
    this.flushOutbox();
    return result;
  }

  async requestApproval(
    agentId: string,
    action: string,
    reason: string,
    details: Record<string, unknown> = {},
    idempotencyKey?: string
  ): Promise<ApprovalRequest> {
    const key = idempotencyKey === undefined ? undefined : eventKey("approval-request", agentId, idempotencyKey);
    const req = this.store.atomic(() => {
      if (key !== undefined) {
        const id = this.store.getKv<string>(key);
        const existing = id && this.store.getApproval(id);
        if (existing) return existing;
      }
      const request: ApprovalRequest = {
        id: makeId("apr"), agentId, action, reason, details, status: "pending", createdAt: nowIso()
      };
      this.store.saveApproval(request);
      if (key !== undefined) this.store.setKv(key, request.id);
      const node = this.store.getAgent(agentId);
      if (node) {
        node.status = "waiting_approval";
        node.updatedAt = nowIso();
        this.store.saveAgent(node);
      }
      this.persistOutbox(agentId, "attention", `Approval required (${request.id}): ${action}`,
        `Agent: ${agentId}\nReason: ${reason}\nUse /approve ${request.id} [note] or /reject ${request.id} [note]`);
      return request;
    });
    this.flushOutbox();
    return req;
  }

  async resolveApproval(
    approvalId: string,
    approved: boolean,
    note?: string
  ): Promise<ApprovalResolution> {
    const result = this.store.atomic<ApprovalResolution>(() => {
      const req = this.store.getApproval(approvalId);
      if (!req) return { status: "not_found", ok: false, error: `Approval ${approvalId} not found.` };
      const decision = approved ? "approved" : "rejected";
      const key = eventKey("approval-response", approvalId);
      if (req.status === decision) {
        return { status: "duplicate", ok: true, eventId: this.store.getInboxEventByDedupeKey(key)?.id };
      }
      if (req.status !== "pending") {
        return { status: "closed", ok: false, error: `Approval ${approvalId} is already ${req.status}.` };
      }
      const node = this.store.getAgent(req.agentId);
      if (!node || !isAgentActive(node.status)) {
        req.status = "closed";
        req.resolvedAt = nowIso();
        this.store.saveApproval(req);
        return { status: "closed", ok: false, error: `Agent ${req.agentId} is no longer active.` };
      }
      req.status = decision;
      req.responseNote = note;
      req.resolvedAt = nowIso();
      this.store.saveApproval(req);
      if (node.status === "waiting_approval") {
        node.status = "idle";
        node.updatedAt = nowIso();
        this.store.saveAgent(node);
      }
      const eventId = this.enqueueEvent({
        source: "human", targetAgentId: req.agentId, threadId: req.agentId, kind: "approval_response",
        priority: "human", dedupeKey: key, payload: { approvalId: req.id, approved, note }
      });
      return { status: "delivered", ok: true, eventId };
    });
    if (result.ok) this.drainInbox();
    return result;
  }

  private getScopeTurn(agentId: string): RunningTurn | undefined {
    const caller = this.toolTurn.getStore();
    return caller?.agentId === agentId ? caller : this.runningTurns.get(agentId);
  }

  private turnScopeFenceError(agentId: string): string | undefined {
    const turn = this.getScopeTurn(agentId);
    if (turn && (this.runningTurns.get(agentId) !== turn || turn.controller.signal.aborted ||
      !this.store.scopeLeasesAreCurrent(agentId, turn.scopeFences))) {
      return "This turn no longer owns its scope lease epochs. Wait for a fresh turn before claiming or writing.";
    }
  }

  scopeWriteError(agentId: string): string | undefined {
    const error = this.turnScopeFenceError(agentId);
    if (error) return error;
    const scopes = new Set(this.store.getAgent(agentId)?.scopePatterns.map(normalizePattern));
    const now = Date.now();
    const lost = [...(this.getScopeTurn(agentId)?.releasedWriteLeases ?? [])];
    if (scopes.size) {
      for (const lease of this.store.listExpiredWriteScopeLeases(agentId, now)) {
        const patterns = lease.patterns.filter((pattern) => scopes.has(normalizePattern(pattern)));
        if (patterns.length) lost.push({ ...lease, patterns });
      }
    }
    if (!lost.length) return;
    const current = new Map<string, Set<string>>();
    for (const lease of this.store.listActiveScopeLeases(undefined, now, agentId)) {
      if (lease.mode !== "write") continue;
      const patterns = current.get(lease.repoRoot) ?? new Set<string>();
      for (const pattern of lease.patterns) patterns.add(normalizePattern(pattern));
      current.set(lease.repoRoot, patterns);
    }
    if (lost.some((lease) => lease.patterns.some((pattern) => !current.get(lease.repoRoot)?.has(normalizePattern(pattern))))) {
      return "A write scope lease expired or was released. Claim the affected scope again before writing.";
    }
  }

  claimScope(
    agentId: string,
    repoRoot: string,
    patterns: string[],
    mode: "write" | "read"
  ): { ok: boolean; lease?: PersistedScopeLease; conflicts?: ReturnType<typeof detectScopeConflicts>; error?: string } {
    const canonicalRoot = path.resolve(repoRoot);
    const result = this.store.atomic(() => {
      const error = this.turnScopeFenceError(agentId);
      if (error) return { ok: false as const, error };
      const activeLeases = this.store.listActiveScopeLeases(canonicalRoot);
      const conflicts = detectScopeConflicts(canonicalRoot, patterns, mode, activeLeases, agentId);
      if (conflicts.hasWriteConflict) return { ok: false as const, conflicts };

      const lease = this.store.saveScopeLease({
        id: makeId("lease"), agentId, repoRoot: canonicalRoot, patterns, mode, active: true, createdAt: nowIso()
      });
      if (!lease) return { ok: false as const, error: "Could not create a new scope lease" };
      const node = this.store.getAgent(agentId);
      if (node) {
        node.scopePatterns = Array.from(new Set([...node.scopePatterns, ...patterns]));
        node.updatedAt = nowIso();
        this.store.saveAgent(node);
      }
      return { ok: true as const, lease, conflicts };
    });
    if (result.ok) this.getScopeTurn(agentId)?.scopeFences.push({ id: result.lease.id, leaseEpoch: result.lease.leaseEpoch });
    return result;
  }

  releaseScope(agentId: string, fences?: ScopeLeaseFence[]): { released: number } {
    const turn = this.getScopeTurn(agentId);
    const expected = fences ?? turn?.scopeFences;
    const result = this.store.atomic(() => {
      if (this.turnScopeFenceError(agentId) || (expected && !this.store.scopeLeasesAreCurrent(agentId, expected))) {
        return { released: 0 };
      }
      if (turn && expected?.some((fence) => !turn.scopeFences.some((owned) => owned.id === fence.id && owned.leaseEpoch === fence.leaseEpoch))) {
        return { released: 0 };
      }
      const current = this.store.listActiveScopeLeases(undefined, Date.now(), agentId);
      const targetIds = expected ? new Set(expected.map(({ id }) => id)) : undefined;
      const targets = targetIds ? current.filter((lease) => targetIds.has(lease.id)) : current;
      const released = this.store.releaseAgentScopeLeases(agentId, expected);
      const node = this.store.getAgent(agentId);
      if (node && (released > 0 || expected === undefined)) {
        if (targetIds) {
          const releasedPatterns = new Set(targets.flatMap((lease) => lease.patterns.map(normalizePattern)));
          const stillHeld = new Set(current.filter((lease) => !targetIds.has(lease.id)).flatMap((lease) => lease.patterns.map(normalizePattern)));
          node.scopePatterns = node.scopePatterns.filter((pattern) => !releasedPatterns.has(normalizePattern(pattern)) || stillHeld.has(normalizePattern(pattern)));
        } else {
          node.scopePatterns = [];
        }
        node.updatedAt = nowIso();
        this.store.saveAgent(node);
      }
      return { released, writeLeases: targets.filter((lease) => lease.mode === "write") };
    });
    if (turn && result.released) {
      const ids = new Set(expected?.map(({ id }) => id));
      turn.scopeFences = turn.scopeFences.filter(({ id }) => !ids.has(id));
      turn.releasedWriteLeases.push(...(result.writeLeases ?? []));
    }
    return { released: result.released };
  }

  registerBlueprint(
    _agentId: string,
    input: Parameters<ToolHost["registerBlueprint"]>[1]
  ): Blueprint {
    return this.registry.register({
      ...input,
      persistToDisk: input.persistToDisk ?? true,
      source: "runtime"
    });
  }

  promoteAgentToBlueprint(
    _requesterId: string,
    targetAgentId: string,
    input: Parameters<ToolHost["promoteAgentToBlueprint"]>[2]
  ): Blueprint {
    const target = this.store.getAgent(targetAgentId);
    if (!target) {
      throw new Error(`Target agent ${targetAgentId} not found.`);
    }
    return this.registry.promoteFromNode(target, input);
  }

  listBlueprints(): Blueprint[] {
    return this.registry.list();
  }

  setTimer(agentId: string, input: Parameters<ToolHost["setTimer"]>[1]): TimerRecord {
    const timer: TimerRecord = {
      id: makeId("tmr"),
      kind: input.kind,
      targetAgentId: agentId,
      label: input.label,
      payload: { message: input.message },
      dueAt: new Date(Date.now() + input.delayMs).toISOString(),
      intervalMs: input.intervalMs,
      checkKind: input.checkKind,
      trackedArtifacts: input.trackedArtifacts && [...new Set(input.trackedArtifacts.map((file) =>
        path.resolve(this.store.getAgent(agentId)?.workspace?.workingDir ?? process.cwd(), file)))],
      status: "active",
      createdAt: nowIso()
    };
    this.store.saveTimer(timer);
    return timer;
  }

  cancelTimer(timerId: string): boolean {
    return this.store.cancelTimer(timerId);
  }

  waitCondition(agentId: string, resumeWhen: string, message: string, idempotencyKey = makeId("resume-wait")): ResumeWait {
    const id = eventKey("resume-wait-registration", agentId, idempotencyKey);
    return this.store.atomic(() => {
      const existing = this.store.getResumeWait(id);
      if (existing) return existing;
      const node = this.store.getAgent(agentId);
      if (!node || !isAgentActive(node.status)) throw new Error(`Cannot register a wait for inactive agent ${agentId}.`);
      const condition = parseResumeCondition(resumeWhen, node.workspace?.workingDir ?? process.cwd());
      const baseline = condition.type === "file_changed" ? fileSignature(condition.target) : null;
      if (baseline === undefined) throw new Error(`Cannot read file state for ${condition.target}.`);
      const target = condition.type === "agent_done" || condition.type === "agent_idle"
        ? this.store.getAgent(condition.target) : undefined;
      const conditionMet = isTerminalStatus(target?.status);
      const wait: ResumeWait = { id, agentId, condition, message, status: target?.status === "stopped" ? "expired" : "pending",
        createdAt: Date.now(), firedAt: null, baseline, conditionMet, metTurnId: conditionMet ? target?.inboxTurnId : undefined };
      this.store.insertResumeWait(wait);
      return wait;
    });
  }

  async updatePolicy(_agentId: string, instructions: string): Promise<{ version: number; notifiedAgents: number }> {
    const doc = this.store.savePolicy(instructions);
    this.memory.writeInstructions(`# User Instructions (Policy v${doc.version})\n\n${instructions}\n`);

    const active = this.store.listAgents({ activeOnly: true }).filter((a) => a.id !== this.rootAgentId);
    for (const agent of active) {
      this.enqueueEvent({
        source: "system",
        targetAgentId: agent.id,
        threadId: agent.id,
        kind: "policy_change",
        priority: "human",
        dedupeKey: eventKey("policy-change", String(doc.version), agent.id),
        payload: { version: doc.version, instructions: doc.instructions }
      });
    }
    if (active.length > 0) {
      void this.drainInbox();
    }
    return { version: doc.version, notifiedAgents: active.length };
  }

  readMemory(
    agentId: string,
    section: MemoryReadSection,
    topic?: string
  ): string {
    if (section === "past_messages") {
      const node = this.store.getAgent(agentId);
      if (!node) return "";
      return this.memoryContextOptions(node, { includePastMessages: true }).pastMessages.map((m) => `- [${m.createdAt}] (${m.level}) ${m.title}: ${m.body}`).join("\n");
    }
    if (section === "instructions") return this.memory.readInstructions();
    if (section === "progress") return this.memory.readAgentProgress(agentId);
    if (section === "user_notes") {
      if (!topic) {
        return this.memory
          .listUserNotes()
          .map((e) => `- ${e.slug}: ${e.summary}`)
          .join("\n");
      }
      return this.memory.readUserNote(topic) ?? "";
    }
    if (section === "tasks") {
      if (!topic) {
        return this.memory
          .listTaskProgressEntries()
          .map((e) => `- ${e.slug}: ${e.summary}`)
          .join("\n");
      }
      return this.memory.readAgentProgress(topic);
    }
    if (!topic) {
      return this.memory
        .listKnowledgeEntries()
        .map((e) => `- ${e.slug}: ${e.summary}`)
        .join("\n");
    }
    return this.memory.readKnowledge(topic) ?? "";
  }

  writeMemory(
    agentId: string,
    section: "instructions" | "user_notes" | "progress" | "knowledge",
    content: string,
    topic?: string
  ): { ok: boolean; key?: string; error?: string } {
    const node = this.store.getAgent(agentId);
    if (node) {
      const check = canWriteMemorySection(node, section as MemorySection);
      if (!check.ok) {
        return { ok: false, error: check.reason };
      }
    }
    let key: string;
    if (section === "instructions") {
      this.memory.writeInstructions(content);
      key = "instructions.md";
    } else if (section === "user_notes") {
      key = `user_notes/${this.memory.writeUserNote(topic ?? "general", content)}.md`;
    } else if (section === "progress") {
      this.memory.writeAgentProgress(agentId, content);
      key = `tasks/${agentId}.md`;
    } else {
      key = `knowledge/${this.memory.writeKnowledge(topic ?? "general", content)}.md`;
    }
    this.scheduleMemorySync();
    return { ok: true, key };
  }

  deleteMemory(
    agentId: string,
    section: "user_notes" | "knowledge",
    topic: string
  ): { ok: boolean; deleted?: boolean; error?: string } {
    const node = this.store.getAgent(agentId);
    if (node) {
      const check = canWriteMemorySection(node, section);
      if (!check.ok) {
        return { ok: false, error: check.reason };
      }
    }
    const deleted =
      section === "user_notes"
        ? this.memory.deleteUserNote(topic)
        : this.memory.deleteKnowledge(topic);
    if (deleted) this.scheduleMemorySync();
    return { ok: true, deleted };
  }

  private scheduleMemorySync(): void {
    if (this.config.memorySync?.autoPush === true) this.memoryGit.scheduleSync();
  }

  syncMemory(agentId: string, action: MemorySyncAction, message?: string): Promise<MemorySyncResult> {
    if (agentId !== this.rootAgentId) {
      return Promise.resolve({ ok: false, status: "error", branch: "", remoteUrl: "", detail: "Memory sync is root-only." });
    }
    if (action === "status") return this.memoryGit.status();
    if (action === "pull") return this.memoryGit.pull();
    return this.memoryGit.sync(message);
  }

  async triggerDream(
    requesterId: string,
    focus?: string
  ): Promise<{ ok: boolean; dreamerAgentId?: string; error?: string }> {
    const parentId = this.store.getAgent(requesterId) ? requesterId : this.rootAgentId;
    const digest = this.memory.buildDreamDigest(
      this.store.listAgents(),
      this.store.listRecentDeliveredOutbox(15)
    );

    const spawnRes = await this.spawnAgent(parentId, {
      name: "Memory Dreamer",
      lifecycle: "ephemeral",
      systemPrompt: `You are the background Memory Dreamer.
Review the provided digest of recent sessions, task progress, simulation experiments, and existing memory indices.
Your job:
1. Read relevant memory files via sa_memory_read where needed.
2. Consolidate recurring patterns (especially verified simulation/kernel findings from experiments.jsonl) into crisp knowledge entries via sa_memory_write(section='knowledge').
3. Capture stable user preferences/corrections in user_notes via sa_memory_write(section='user_notes').
4. Delete stale or duplicate entries via sa_memory_delete.
5. Keep every entry concise so the memory index stays lean. Call sa_report(kind='ready', summary='...') when finished.`,
      task: `${focus ? `Focus: ${focus}\n\n` : ""}${digest}`,
      capabilities: {
        canSpawnSuper: false,
        canSpawnSub: false,
        canRoute: false,
        canTalkHuman: false,
        canRegisterBlueprint: false,
        canUpdatePolicy: false,
        allowDockerSim: false,
        tools: ["read"],
        workspaceMode: "none"
      }
    });

    if (!spawnRes.ok || !spawnRes.agent) {
      return { ok: false, error: spawnRes.error ?? "Failed to spawn Memory Dreamer." };
    }

    this.store.setKv(`memoryDreamer:${spawnRes.agent.id}`, true);
    this.memory.appendDreamLog(
      focus ? `Triggered dreaming (focus: ${focus})` : "Triggered dreaming curation run",
      spawnRes.agent.id
    );
    return { ok: true, dreamerAgentId: spawnRes.agent.id };
  }

  async appendExperiment(
    agentId: string,
    input: Parameters<ToolHost["appendExperiment"]>[1]
  ): Promise<ExperimentRecord> {
    const node = this.store.getAgent(agentId);
    let commit: string | undefined;
    if (node?.workspace) {
      const status = await this.worktrees.getStatus(node.workspace);
      commit = status.headCommit;
    }
    return this.memory.appendExperiment({
      agentId,
      workspace: node?.workspace?.workingDir,
      commit,
      simImage: input.simImage ?? this.defaultSimImage,
      hypothesis: input.hypothesis,
      metrics: input.metrics,
      verified: input.verified,
      notes: input.notes
    });
  }

  queryExperiments(options?: { agentId?: string; limit?: number; verifiedOnly?: boolean }): ExperimentRecord[] {
    return this.memory.queryExperiments(options);
  }

  async runDockerSim(
    agentId: string,
    input: { command: string; image?: string; cpus?: number; memoryLimit?: string; timeoutMs?: number }
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const node = this.store.getAgent(agentId);
    if (!node?.workspace) {
      return { exitCode: 1, stdout: "", stderr: "Agent has no workspace bound for Docker simulation." };
    }
    const image = input.image ?? this.defaultSimImage;
    if (!image) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "No simulation Docker image configured. Set one via /sim <image> or pass image parameter."
      };
    }
    return runDockerSim(
      {
        image,
        workspace: node.workspace,
        command: input.command,
        cpus: input.cpus,
        memoryLimit: input.memoryLimit
      },
      input.timeoutMs
    );
  }
}
