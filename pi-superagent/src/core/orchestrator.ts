import fs from "node:fs";
import path from "node:path";
import {
  attenuateBudget,
  attenuateCapabilities,
  validateSpawnBudget
} from "./capabilities.js";
import { detectScopeConflicts } from "./conflict.js";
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
  type ScopeLease,
  type TimerRecord
} from "./model.js";
import { BlueprintRegistry } from "./registry.js";
import { canWriteMemorySection, MemoryStore, type MemorySection } from "../memory/memory.js";
import { detectGitRepoRoot, runDockerSim, WorktreeManager } from "../resources/worktree.js";
import type {
  AgentSessionAdapter,
  AgentToolActivityEvent,
  AgentTraceEvent,
  SessionAdapterFactory
} from "../runtime/session-adapter.js";
import { formatToolArgsSummary, replayTraceFromSessionFile } from "../runtime/trace.js";
import { SuperAgentStore } from "../store/sqlite.js";
import {
  createAgentToolsExtension,
  type SpawnAgentRequest,
  type SpawnAgentResult,
  type ToolHost
} from "../tools/agent-tools.js";

const MAX_TRACE_EVENTS_PER_AGENT = 200;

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

export interface OrchestratorConfig {
  stateDir: string;
  blueprintsDir?: string;
  defaultSimImage?: string;
  maxGlobalAgents?: number;
  timerPollIntervalMs?: number;
  onOutbox?: (msg: OutboxMessage) => void;
  onAgentTextDelta?: (agentId: string, delta: string) => void;
  onAgentThinkingDelta?: (agentId: string, delta: string) => void;
  onAgentAssistantMessage?: (agentId: string, text: string) => void;
  onAgentToolActivity?: (event: AgentToolActivityEvent) => void;
  onAgentTraceEvent?: (event: AgentTraceEvent) => void;
}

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

  private readonly sessionsDir: string;
  private readonly maxGlobalAgents: number;
  private readonly timerPollIntervalMs: number;
  private readonly adapters = new Map<string, AgentSessionAdapter>();
  private readonly runningTurns = new Map<string, Promise<void>>();
  private readonly traceBuffers = new Map<string, AgentTraceEvent[]>();
  private defaultSimImage?: string;
  private timerHandle?: NodeJS.Timeout;
  private inboxRunning = false;
  private started = false;
  readonly rootAgentId = "root";

  constructor(
    private readonly config: OrchestratorConfig,
    private readonly adapterFactory: SessionAdapterFactory
  ) {
    fs.mkdirSync(config.stateDir, { recursive: true });
    this.sessionsDir = path.join(config.stateDir, "sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });

    this.store = new SuperAgentStore(path.join(config.stateDir, "superagent.sqlite"));
    this.registry = new BlueprintRegistry(this.store, config.blueprintsDir);
    this.worktrees = new WorktreeManager(config.stateDir);
    this.memory = new MemoryStore(config.stateDir);
    this.maxGlobalAgents = config.maxGlobalAgents ?? 16;
    this.timerPollIntervalMs = config.timerPollIntervalMs ?? 2000;
    this.defaultSimImage = config.defaultSimImage ?? this.store.getKv<string>("defaultSimImage");
  }

  async start(): Promise<AgentNode> {
    if (this.started) {
      return this.store.getAgent(this.rootAgentId)!;
    }
    this.started = true;

    // 1. Load declarative blueprints from disk
    this.registry.reloadFromDir();

    // 2. Requeue any inbox events interrupted mid-processing before a crash/restart
    this.store.requeueProcessingInboxEvents();

    // 3. Ensure Root SuperAgent exists
    let root = this.store.getAgent(this.rootAgentId);
    if (!root) {
      const rootBp = this.registry.get("root-superagent");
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
    }

    // 3b. Auto-prune expired agents so restarts/reloads stay clean:
    //     stopped agents immediately; completed/failed ones once older than STARTUP_PRUNE_AGE_MS.
    this.pruneStartupExpired();

    // 4. Mark previously running agents as idle on cold restart and enqueue recovery notices
    for (const agent of this.store.listAgents({ activeOnly: true })) {
      if (agent.status === "running") {
        agent.status = "idle";
        agent.updatedAt = nowIso();
        this.store.saveAgent(agent);
        if (agent.id !== this.rootAgentId) {
          this.enqueueEvent({
            source: "system",
            targetAgentId: agent.id,
            threadId: agent.id,
            kind: "message",
            priority: "normal",
            payload: {
              text: "[Recovery] Host restarted. Check your workspace, git status, and progress.md before continuing."
            }
          });
        }
      }
    }

    // 5. Start timer poller
    this.timerHandle = setInterval(() => {
      void this.pollTimers();
    }, this.timerPollIntervalMs);
    this.timerHandle.unref();

    // 6. Flush any pending outbox & inbox
    this.flushOutbox();
    void this.drainInbox();

    return root;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
    for (const adapter of this.adapters.values()) {
      await adapter.abort().catch(() => undefined);
      adapter.dispose();
    }
    this.adapters.clear();
    this.store.close();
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
  async handleHumanInput(rawText: string): Promise<{ routedTo: string; eventId: string }> {
    const trimmed = rawText.trim();
    const directMatch = trimmed.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);

    let targetAgentId = this.rootAgentId;
    let text = trimmed;

    if (directMatch) {
      const candidateId = directMatch[1];
      const target = this.store.getAgent(candidateId);
      if (target) {
        // Explicit human chat with a finished subagent re-opens its Pi session conversation
        this.reviveAgentForHuman(target);
        if (isAgentActive(target.status)) {
          targetAgentId = target.id;
          text = directMatch[2].trim();
        }
      }
    }

    const eventId = this.enqueueEvent({
      source: "human",
      targetAgentId,
      threadId: targetAgentId,
      kind: targetAgentId === this.rootAgentId ? "message" : "steer",
      priority: "human",
      payload: { text }
    });

    void this.drainInbox();
    return { routedTo: targetAgentId, eventId };
  }

  /**
   * Send a human chat message directly to a specific agent (SuperAgent or Subagent).
   * Unlike the `@id` fallback in handleHumanInput, this never silently reroutes to root:
   * finished (completed/failed) agents are revived so the human can continue the conversation.
   */
  async sendHumanMessage(
    agentId: string,
    message: string
  ): Promise<{ ok: boolean; routedTo?: string; eventId?: string; revived?: boolean; error?: string }> {
    const text = message.trim();
    if (!text) return { ok: false, error: "Message is empty." };
    const target = this.store.getAgent(agentId);
    if (!target) return { ok: false, error: `Agent ${agentId} not found.` };
    const revived = this.reviveAgentForHuman(target);
    if (!isAgentActive(target.status)) {
      return { ok: false, error: `Agent ${agentId} is not active (status=${target.status}).` };
    }
    const res = await this.handleHumanInput(`@${target.id} ${text}`);
    return { ok: true, routedTo: res.routedTo, eventId: res.eventId, revived };
  }

  /** Re-activate a completed/failed (non-root) agent when a human explicitly chats with it. */
  private reviveAgentForHuman(node: AgentNode): boolean {
    if (node.id === this.rootAgentId) return false;
    if (node.status !== "completed" && node.status !== "failed") return false;
    node.status = "idle";
    node.updatedAt = nowIso();
    this.store.saveAgent(node);
    return true;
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
   * Wait until all currently queued inbox events and active agent turns settle.
   * Useful for deterministic tests and graceful shutdown.
   */
  async waitForIdle(): Promise<void> {
    while (this.inboxRunning || this.runningTurns.size > 0) {
      await Promise.allSettled(Array.from(this.runningTurns.values()));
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
    this.store.enqueueInbox(ev);
    return ev.id;
  }

  private async drainInbox(): Promise<void> {
    if (this.inboxRunning || !this.started) return;
    this.inboxRunning = true;
    try {
      while (this.started) {
        const ev = this.store.claimNextInboxEvent();
        if (!ev) break;
        try {
          await this.dispatchInboxEvent(ev);
          this.store.finishInboxEvent(ev.id, "done");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.store.finishInboxEvent(ev.id, "failed", message);
          this.emitOutbox(ev.targetAgentId ?? this.rootAgentId, "error", "Inbox dispatch error", message);
        }
      }
    } finally {
      this.inboxRunning = false;
    }
  }

  private async dispatchInboxEvent(ev: InboxEvent): Promise<void> {
    const targetId = ev.targetAgentId ?? this.rootAgentId;
    const node = this.store.getAgent(targetId);
    if (!node || !isAgentActive(node.status)) {
      // Fallback to root if target stopped/completed and a human or handback arrived
      if (targetId !== this.rootAgentId && (ev.source === "human" || ev.kind === "handback")) {
        await this.deliverToAgent(this.rootAgentId, this.formatEventPrompt(ev), "steer", ev.source);
      }
      return;
    }

    if (node.status === "paused" && ev.source !== "human") {
      return;
    }
    if (node.status === "waiting_approval" && ev.kind !== "approval_response" && ev.source !== "human") {
      return;
    }

    const mode = ev.priority === "human" || ev.kind === "steer" || ev.kind === "policy_change"
      ? "steer"
      : "followUp";

    await this.deliverToAgent(node.id, this.formatEventPrompt(ev), mode, ev.source);
  }

  private formatEventPrompt(ev: InboxEvent): string {
    const p = ev.payload;
    switch (ev.kind) {
      case "handback":
        return `[Handback from ${String(p.fromAgentId)}] Reason: ${String(p.reason)}\nOriginal message:\n${String(p.message)}`;
      case "report":
        return `[Child Report from ${String(p.fromAgentId)} | ${String(p.kind)}]\n${String(p.summary)}${
          p.details ? `\nDetails: ${JSON.stringify(p.details)}` : ""
        }`;
      case "timer":
        return `[Timer Fired: ${String(p.label)}]\n${String(p.message)}`;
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

  private async ensureAdapter(node: AgentNode): Promise<AgentSessionAdapter> {
    const existing = this.adapters.get(node.id);
    if (existing) return existing;

    const policy = this.store.getLatestPolicy();
    const isOrchestrator = node.parentId === null || node.capabilities.canSpawnSub || node.capabilities.canRoute;
    const pastMessages = isOrchestrator ? this.store.listRecentDeliveredOutbox(8) : [];
    const memoryContext = this.memory.buildContextPrompt({
      agentId: node.id,
      isOrchestrator,
      pastMessages
    });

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

    if (adapter.sessionFile && adapter.sessionFile !== node.sessionFile) {
      node.sessionFile = adapter.sessionFile;
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
    }

    this.adapters.set(node.id, adapter);
    return adapter;
  }

  private async deliverToAgent(
    agentId: string,
    message: string,
    mode: "steer" | "followUp" = "steer",
    source: "human" | "parent" | "system" | "timer" | "agent" = "system"
  ): Promise<void> {
    const node = this.store.getAgent(agentId);
    if (!node) return;
    const adapter = await this.ensureAdapter(node);

    this.recordTraceEvent({
      kind: "prompt",
      agentId,
      text: message,
      source,
      timestamp: nowIso()
    });

    // If the agent is already mid-run, use Pi's native steer/followUp without blocking the dispatcher
    if (adapter.isStreaming()) {
      if (mode === "steer") {
        await adapter.steer(message);
      } else {
        await adapter.followUp(message);
      }
      return;
    }

    // Launch turn asynchronously so multiple Agent Teams run in parallel!
    node.status = "running";
    node.updatedAt = nowIso();
    this.store.saveAgent(node);

    const turnPromise = (async () => {
      try {
        const res = await adapter.prompt(message);
        const latest = this.store.getAgent(agentId);
        if (!latest) return;

        // If the agent did not transition itself to waiting_approval/completed/stopped/paused, mark idle
        if (latest.status === "running") {
          latest.status = latest.lifecycle === "ephemeral" ? "completed" : "idle";
          latest.updatedAt = nowIso();
          this.store.saveAgent(latest);
        }

        // If root superagent answered directly without calling sa_report, deliver its reply to Outbox
        if (agentId === this.rootAgentId && res.assistantText.trim()) {
          this.emitOutbox(agentId, "info", "SuperAgent", res.assistantText.trim());
        }

        // Release leases if ephemeral agent finished
        if (latest.status === "completed") {
          this.store.releaseAgentScopeLeases(agentId);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const latest = this.store.getAgent(agentId);
        if (latest && isAgentActive(latest.status)) {
          latest.status = "failed";
          latest.lastReport = { kind: "failed", summary: errMsg, at: nowIso() };
          latest.updatedAt = nowIso();
          this.store.saveAgent(latest);
          this.store.releaseAgentScopeLeases(agentId);
        }
        if (node.parentId) {
          this.enqueueEvent({
            source: "agent",
            targetAgentId: node.parentId,
            threadId: node.parentId,
            kind: "report",
            priority: "normal",
            payload: { fromAgentId: agentId, kind: "failed", summary: errMsg }
          });
          void this.drainInbox();
        } else {
          this.emitOutbox(agentId, "error", `Agent ${agentId} failed`, errMsg);
        }
      } finally {
        this.runningTurns.delete(agentId);
      }
    })();

    this.runningTurns.set(agentId, turnPromise);
  }

  private emitOutbox(agentId: string, level: OutboxLevel, title: string, body: string): OutboxMessage {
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
    this.flushOutbox();
    return msg;
  }

  private flushOutbox(): void {
    if (!this.config.onOutbox) return;
    for (const msg of this.store.listPendingOutbox()) {
      this.config.onOutbox(msg);
      this.store.markOutboxDelivered(msg.id);
    }
  }

  async pollTimers(): Promise<number> {
    const now = nowIso();
    const due = this.store.getDueTimers(now);
    for (const timer of due) {
      if (timer.kind === "schedule" && timer.intervalMs && timer.intervalMs > 0) {
        timer.dueAt = new Date(Date.now() + timer.intervalMs).toISOString();
        this.store.saveTimer(timer);
      } else {
        timer.status = "fired";
        this.store.saveTimer(timer);
      }

      this.enqueueEvent({
        source: "timer",
        targetAgentId: timer.targetAgentId,
        threadId: timer.targetAgentId,
        kind: "timer",
        priority: "normal",
        payload: { label: timer.label, ...timer.payload }
      });
    }
    if (due.length > 0) {
      void this.drainInbox();
    }
    return due.length;
  }

  // =========================================================================
  // ToolHost implementation (invoked by dynamic agents & CLI)
  // =========================================================================

  async spawnAgent(parentId: string, req: SpawnAgentRequest): Promise<SpawnAgentResult> {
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

    this.store.atomic(() => {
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
    });

    // Dispatch initial task asynchronously (parallel execution!)
    await this.deliverToAgent(node.id, req.task, "steer", "parent");

    return {
      ok: true,
      agent: this.store.getAgent(node.id) ?? node,
      clampedCapabilities: clamped.length > 0 ? clamped : undefined
    };
  }

  async steerAgent(
    fromAgentId: string,
    targetAgentId: string,
    message: string,
    mode: "steer" | "followUp" = "steer"
  ): Promise<{ ok: boolean; error?: string }> {
    const target = this.store.getAgent(targetAgentId);
    if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
    if (!isAgentActive(target.status)) {
      return { ok: false, error: `Agent ${targetAgentId} is not active (status=${target.status}).` };
    }
    const formatted = `[Message from ${fromAgentId}]\n${message}`;
    await this.deliverToAgent(target.id, formatted, mode, fromAgentId === "human" ? "human" : "parent");
    return { ok: true };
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
        if (child.parentId === cur.id && isAgentActive(child.status)) {
          queue.push(child);
        }
      }
    }

    const stoppedIds: string[] = [];
    for (const node of toStop) {
      const adapter = this.adapters.get(node.id);
      if (adapter) {
        await adapter.abort().catch(() => undefined);
        adapter.dispose();
        this.adapters.delete(node.id);
      }
      node.status = "stopped";
      node.lastReport = { kind: "blocked", summary: `Stopped: ${reason}`, at: nowIso() };
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
      this.store.releaseAgentScopeLeases(node.id);
      stoppedIds.push(node.id);
    }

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
    _fromAgentId: string,
    targetAgentId: string,
    note?: string
  ): Promise<{ ok: boolean; error?: string }> {
    const target = this.store.getAgent(targetAgentId);
    if (!target) return { ok: false, error: `Agent ${targetAgentId} not found.` };
    target.status = "idle";
    target.updatedAt = nowIso();
    this.store.saveAgent(target);
    await this.deliverToAgent(
      target.id,
      note ? `[Resumed]\n${note}` : "[Resumed] Continue your task from your last checkpoint.",
      "steer"
    );
    return { ok: true };
  }

  listAgents(_requesterId: string): AgentNode[] {
    return this.store.listAgents();
  }

  async handback(agentId: string, message: string, reason: string): Promise<{ ok: boolean; routedTo: string }> {
    const node = this.store.getAgent(agentId);
    const parentId = node?.parentId ?? this.rootAgentId;
    this.enqueueEvent({
      source: "agent",
      targetAgentId: parentId,
      threadId: parentId,
      kind: "handback",
      priority: "human",
      payload: { fromAgentId: agentId, message, reason }
    });
    void this.drainInbox();
    return { ok: true, routedTo: parentId };
  }

  async report(
    agentId: string,
    kind: "progress" | "milestone" | "ready" | "blocked" | "failed",
    summary: string,
    details?: Record<string, unknown>
  ): Promise<{ ok: boolean }> {
    const node = this.store.getAgent(agentId);
    if (!node) return { ok: false };

    node.lastReport = { kind, summary, details, at: nowIso() };
    if (kind === "ready" && node.lifecycle !== "always_on") {
      node.status = "completed";
      this.store.releaseAgentScopeLeases(node.id);
    } else if (kind === "failed") {
      node.status = "failed";
      this.store.releaseAgentScopeLeases(node.id);
    }
    node.updatedAt = nowIso();
    this.store.saveAgent(node);

    // Bubble up to parent SuperAgent if this is a child node
    if (node.parentId) {
      this.enqueueEvent({
        source: "agent",
        targetAgentId: node.parentId,
        threadId: node.parentId,
        kind: "report",
        priority: kind === "blocked" || kind === "failed" ? "human" : "normal",
        payload: { fromAgentId: agentId, kind, summary, details }
      });
      void this.drainInbox();
    }

    // Emit to Human Outbox if authorized or if high-signal attention
    if (node.capabilities.canTalkHuman || node.parentId === null) {
      const levelMap: Record<typeof kind, OutboxLevel> = {
        progress: "info",
        milestone: "milestone",
        ready: "ready",
        blocked: "attention",
        failed: "error"
      };
      this.emitOutbox(agentId, levelMap[kind], `[${node.name}] ${kind}`, summary);
    }

    return { ok: true };
  }

  async requestApproval(
    agentId: string,
    action: string,
    reason: string,
    details: Record<string, unknown> = {}
  ): Promise<ApprovalRequest> {
    const req: ApprovalRequest = {
      id: makeId("apr"),
      agentId,
      action,
      reason,
      details,
      status: "pending",
      createdAt: nowIso()
    };
    this.store.saveApproval(req);

    const node = this.store.getAgent(agentId);
    if (node) {
      node.status = "waiting_approval";
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
    }

    this.emitOutbox(
      agentId,
      "attention",
      `Approval required (${req.id}): ${action}`,
      `Agent: ${agentId}\nReason: ${reason}\nUse /approve ${req.id} [note] or /reject ${req.id} [note]`
    );

    return req;
  }

  async resolveApproval(
    approvalId: string,
    approved: boolean,
    note?: string
  ): Promise<{ ok: boolean; error?: string }> {
    const req = this.store.getApproval(approvalId);
    if (!req) return { ok: false, error: `Approval ${approvalId} not found.` };
    if (req.status !== "pending") {
      return { ok: false, error: `Approval ${approvalId} is already ${req.status}.` };
    }

    req.status = approved ? "approved" : "rejected";
    req.responseNote = note;
    req.resolvedAt = nowIso();
    this.store.saveApproval(req);

    const node = this.store.getAgent(req.agentId);
    if (node && node.status === "waiting_approval") {
      node.status = "idle";
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
    }

    this.enqueueEvent({
      source: "human",
      targetAgentId: req.agentId,
      threadId: req.agentId,
      kind: "approval_response",
      priority: "human",
      payload: { approvalId: req.id, approved, note }
    });
    void this.drainInbox();

    return { ok: true };
  }

  claimScope(
    agentId: string,
    repoRoot: string,
    patterns: string[],
    mode: "write" | "read"
  ): { ok: boolean; lease?: ScopeLease; conflicts?: ReturnType<typeof detectScopeConflicts> } {
    const canonicalRoot = path.resolve(repoRoot);
    const activeLeases = this.store.listActiveScopeLeases(canonicalRoot);
    const conflicts = detectScopeConflicts(canonicalRoot, patterns, mode, activeLeases, agentId);
    if (conflicts.hasWriteConflict) {
      return { ok: false, conflicts };
    }

    const lease: ScopeLease = {
      id: makeId("lease"),
      agentId,
      repoRoot: canonicalRoot,
      patterns,
      mode,
      active: true,
      createdAt: nowIso()
    };
    this.store.saveScopeLease(lease);

    const node = this.store.getAgent(agentId);
    if (node) {
      node.scopePatterns = Array.from(new Set([...node.scopePatterns, ...patterns]));
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
    }

    return { ok: true, lease, conflicts };
  }

  releaseScope(agentId: string): { released: number } {
    const released = this.store.releaseAgentScopeLeases(agentId);
    const node = this.store.getAgent(agentId);
    if (node) {
      node.scopePatterns = [];
      node.updatedAt = nowIso();
      this.store.saveAgent(node);
    }
    return { released };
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
      status: "active",
      createdAt: nowIso()
    };
    this.store.saveTimer(timer);
    return timer;
  }

  cancelTimer(timerId: string): boolean {
    return this.store.cancelTimer(timerId);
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
    section: "instructions" | "user_notes" | "progress" | "knowledge" | "tasks",
    topic?: string
  ): string {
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
    if (section === "instructions") {
      this.memory.writeInstructions(content);
      return { ok: true, key: "instructions.md" };
    }
    if (section === "user_notes") {
      const saved = this.memory.writeUserNote(topic ?? "general", content);
      return { ok: true, key: `user_notes/${saved}.md` };
    }
    if (section === "progress") {
      this.memory.writeAgentProgress(agentId, content);
      return { ok: true, key: `tasks/${agentId}.md` };
    }
    const savedTopic = this.memory.writeKnowledge(topic ?? "general", content);
    return { ok: true, key: `knowledge/${savedTopic}.md` };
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
    return { ok: true, deleted };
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
