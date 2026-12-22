import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  AgentLifecycle,
  AgentNode,
  ApprovalRequest,
  Blueprint,
  Capabilities,
  ExperimentRecord,
  PersistedScopeLease,
  ScopeLeaseFence,
  ThinkingLevel,
  TimerRecord,
  WorkspaceMode
} from "../core/model.js";
import type { ScopeConflictReport } from "../core/conflict.js";
import type { TimerCheckKind } from "../core/admission.js";
import { PROGRESS_CLASSES, type ProgressObservationOptions } from "../core/progress-fuse.js";
import type { ResumeWait } from "../core/resume-conditions.js";
import type { MemoryReadSection } from "../memory/memory.js";
import type { MemorySyncAction, MemorySyncResult } from "../memory/git-sync.js";

export type ReportResult = { ok: boolean; fingerprint?: string; repeatFuseTriggered?: boolean };

const idempotencyKey = Type.Optional(Type.String({ description: "Reuse the same key when retrying this operation." }));

export interface SpawnAgentRequest {
  idempotencyKey?: string;
  name?: string;
  blueprintId?: string;
  /** Ad-hoc system prompt (required if blueprintId is not provided, or appended if provided). */
  systemPrompt?: string;
  task: string;
  lifecycle?: AgentLifecycle;
  workspacePath?: string;
  workspaceMode?: WorkspaceMode;
  baseRef?: string;
  scopePatterns?: string[];
  capabilities?: Partial<Capabilities>;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  maxDepth?: number;
  maxChildren?: number;
  timeoutMs?: number;
}

export interface SpawnAgentResult {
  ok: boolean;
  agent?: AgentNode;
  clampedCapabilities?: string[];
  conflictReport?: ScopeConflictReport;
  error?: string;
}

export interface ToolHost {
  spawnAgent(parentId: string, req: SpawnAgentRequest): Promise<SpawnAgentResult>;
  steerAgent(fromAgentId: string, targetAgentId: string, message: string, mode?: "steer" | "followUp", idempotencyKey?: string): Promise<{ ok: boolean; error?: string }>;
  stopAgent(fromAgentId: string, targetAgentId: string, reason: string): Promise<{ ok: boolean; stoppedIds?: string[]; error?: string }>;
  pauseAgent(fromAgentId: string, targetAgentId: string, reason: string): Promise<{ ok: boolean; error?: string }>;
  resumeAgent(fromAgentId: string, targetAgentId: string, note?: string, idempotencyKey?: string): Promise<{ ok: boolean; error?: string }>;
  listAgents(requesterId: string): AgentNode[];
  handback(agentId: string, message: string, reason: string, idempotencyKey?: string): Promise<{ ok: boolean; routedTo: string }>;
  report(
    agentId: string,
    kind: "progress" | "milestone" | "ready" | "blocked" | "failed",
    summary: string,
    details?: Record<string, unknown>,
    idempotencyKey?: string,
    observation?: ProgressObservationOptions
  ): Promise<ReportResult>;
  requestApproval(
    agentId: string,
    action: string,
    reason: string,
    details?: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<ApprovalRequest>;
  claimScope(
    agentId: string,
    repoRoot: string,
    patterns: string[],
    mode: "write" | "read"
  ): { ok: boolean; lease?: PersistedScopeLease; conflicts?: ScopeConflictReport; error?: string };
  releaseScope(agentId: string, fences?: ScopeLeaseFence[]): { released: number };
  scopeWriteError(agentId: string): string | undefined;
  registerBlueprint(
    agentId: string,
    input: {
      id: string;
      name?: string;
      description?: string;
      systemPrompt: string;
      capabilities?: Partial<Capabilities>;
      defaultLifecycle?: AgentLifecycle;
      model?: string;
      thinkingLevel?: ThinkingLevel;
      tags?: string[];
      persistToDisk?: boolean;
    }
  ): Blueprint;
  promoteAgentToBlueprint(
    requesterId: string,
    targetAgentId: string,
    input: { id: string; name?: string; description?: string; tags?: string[]; persistToDisk?: boolean }
  ): Blueprint;
  listBlueprints(): Blueprint[];
  setTimer(
    agentId: string,
    input: {
      kind: "follow_up" | "schedule";
      delayMs: number;
      intervalMs?: number;
      label: string;
      message: string;
      checkKind?: TimerCheckKind;
      trackedArtifacts?: string[];
    }
  ): TimerRecord;
  cancelTimer(timerId: string): boolean;
  waitCondition(agentId: string, resumeWhen: string, message: string, idempotencyKey?: string): ResumeWait;
  updatePolicy(agentId: string, instructions: string): Promise<{ version: number; notifiedAgents: number }>;
  readMemory(
    agentId: string,
    section: MemoryReadSection,
    topic?: string
  ): string;
  writeMemory(
    agentId: string,
    section: "instructions" | "user_notes" | "progress" | "knowledge",
    content: string,
    topic?: string
  ): { ok: boolean; key?: string; error?: string };
  deleteMemory(
    agentId: string,
    section: "user_notes" | "knowledge",
    topic: string
  ): { ok: boolean; deleted?: boolean; error?: string };
  syncMemory(agentId: string, action: MemorySyncAction, message?: string): Promise<MemorySyncResult>;
  triggerDream(requesterId: string, focus?: string): Promise<{ ok: boolean; dreamerAgentId?: string; error?: string }>;
  appendExperiment(
    agentId: string,
    input: {
      hypothesis: string;
      metrics: Record<string, number | string | boolean>;
      verified: boolean;
      simImage?: string;
      notes?: string;
    }
  ): Promise<ExperimentRecord>;
  queryExperiments(options?: { agentId?: string; limit?: number; verifiedOnly?: boolean }): ExperimentRecord[];
  runDockerSim(
    agentId: string,
    input: { command: string; image?: string; cpus?: number; memoryLimit?: string; timeoutMs?: number }
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data
  };
}

/**
 * Dynamically builds a Pi ExtensionFactory that registers ONLY the meta-tools
 * permitted by the AgentNode's capabilities.
 */
export function createAgentToolsExtension(node: AgentNode, host: ToolHost): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("tool_call", (event) => {
      if (!["edit", "write", "bash", "powershell", "sa_sim_run"].includes(event.toolName)) return;
      const reason = host.scopeWriteError(node.id);
      if (reason) return { block: true, reason };
    });
    const caps = node.capabilities;

    // 1. Always available: inspect tree, report, handback, memory, ledger, scope, approval
    pi.registerTool({
      name: "sa_list_agents",
      label: "List Agents",
      description: "List all active and recent AgentNodes in the dynamic tree with status, workspace, and scopes.",
      parameters: Type.Object({}),
      execute: async () => {
        const agents = host.listAgents(node.id).map((a) => ({
          id: a.id,
          name: a.name,
          parentId: a.parentId,
          depth: a.depth,
          blueprintId: a.blueprintId,
          lifecycle: a.lifecycle,
          status: a.status,
          taskSummary: a.taskSummary,
          workspace: a.workspace
            ? {
                workingDir: a.workspace.workingDir,
                branch: a.workspace.branch,
                isGitWorktree: a.workspace.isGitWorktree
              }
            : undefined,
          scopePatterns: a.scopePatterns,
          lastReport: a.lastReport
        }));
        return jsonResult({ agents });
      }
    });

    pi.registerTool({
      name: "sa_report",
      label: "Report Status",
      description:
        "Report progress, milestone, ready, blocked, or failed status up to your parent SuperAgent (or human outbox if authorized).",
      parameters: Type.Object({
        kind: Type.Union([
          Type.Literal("progress"),
          Type.Literal("milestone"),
          Type.Literal("ready"),
          Type.Literal("blocked"),
          Type.Literal("failed")
        ]),
        summary: Type.String({ description: "Concise summary of the outcome or current state." }),
        details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        progressClass: Type.Optional(Type.Union(PROGRESS_CLASSES.map((value) => Type.Literal(value)))),
        fingerprintKeys: Type.Optional(Type.Array(Type.String(), { description: "Select stable top-level details keys for repeat detection. The summary is always included." })),
        idempotencyKey
      }),
      execute: async (id, params) => {
        const { progressClass, fingerprintKeys } = params;
        const res = await host.report(node.id, params.kind, params.summary, params.details, params.idempotencyKey ?? id, { progressClass, fingerprintKeys });
        return jsonResult(res);
      }
    });

    pi.registerTool({
      name: "sa_handback",
      label: "Handback Message",
      description:
        "Hand back an out-of-scope human instruction or unrelated task to your parent/root SuperAgent for re-routing.",
      parameters: Type.Object({
        message: Type.String({ description: "The instruction or request that belongs outside your scope." }),
        reason: Type.String({ description: "Why this is outside your current task scope." }),
        idempotencyKey
      }),
      execute: async (id, params) => {
        const res = await host.handback(node.id, params.message, params.reason, params.idempotencyKey ?? id);
        return jsonResult(res);
      }
    });

    pi.registerTool({
      name: "sa_request_approval",
      label: "Request Human Approval (Deferred)",
      description:
        "Defer a high-risk or ambiguous action for human approval. Suspends this agent without blocking other parallel teams.",
      parameters: Type.Object({
        action: Type.String({ description: "Short name of the action requiring approval." }),
        reason: Type.String({ description: "Why human approval or clarification is required." }),
        details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        idempotencyKey
      }),
      execute: async (id, params) => {
        const req = await host.requestApproval(node.id, params.action, params.reason, params.details, params.idempotencyKey ?? id);
        return jsonResult({
          approvalId: req.id,
          status: req.status,
          note: req.status === "pending"
            ? "This agent is now waiting_approval. Stop acting on the deferred action until the human responds."
            : `This approval request is already ${req.status}.`
        });
      }
    });

    pi.registerTool({
      name: "sa_claim_scope",
      label: "Claim Path Scope Lease",
      description:
        "Claim write or read ownership over file glob patterns in a repo to prevent work conflicts with parallel agents.",
      parameters: Type.Object({
        repoRoot: Type.String({ description: "Absolute path to the repository or workspace root." }),
        patterns: Type.Array(Type.String(), { description: "Relative glob patterns, e.g. ['kernels/gemm/**']." }),
        mode: Type.Union([Type.Literal("write"), Type.Literal("read")])
      }),
      execute: async (_id, params) => {
        const res = host.claimScope(node.id, params.repoRoot, params.patterns, params.mode);
        return jsonResult(res);
      }
    });

    pi.registerTool({
      name: "sa_release_scope",
      label: "Release Scope Leases",
      description: "Release this turn's path scope leases, or specify the exact lease IDs and epochs to release.",
      parameters: Type.Object({
        leases: Type.Optional(Type.Array(Type.Object({ id: Type.String(), leaseEpoch: Type.Integer({ minimum: 1 }) })))
      }),
      execute: async (_id, params) => jsonResult(host.releaseScope(node.id, params.leases))
    });

    pi.registerTool({
      name: "sa_memory_read",
      label: "Read Memory",
      description:
        "Read Claude-style 5-layer always-on memory: global instructions, user_notes, knowledge, own progress, or any task progress file (omit topic to list the summary index).",
      parameters: Type.Object({
        section: Type.Union([
          Type.Literal("instructions"),
          Type.Literal("user_notes"),
          Type.Literal("progress"),
          Type.Literal("knowledge"),
          Type.Literal("tasks"),
          Type.Literal("past_messages")
        ]),
        topic: Type.Optional(
          Type.String({ description: "Slug/topic for user_notes, knowledge, or agentId for tasks (omit to read index)." })
        )
      }),
      execute: async (_id, params) => {
        const content = host.readMemory(node.id, params.section, params.topic);
        return jsonResult({ section: params.section, topic: params.topic, content });
      }
    });

    pi.registerTool({
      name: "sa_memory_write",
      label: "Write Memory",
      description:
        "Persist progress checkpoints, curated knowledge, or (if authorized) user_notes/instructions across runs and compactions.",
      parameters: Type.Object({
        section: Type.Union([
          Type.Literal("instructions"),
          Type.Literal("user_notes"),
          Type.Literal("progress"),
          Type.Literal("knowledge")
        ]),
        content: Type.String(),
        topic: Type.Optional(Type.String({ description: "Required when section is 'user_notes' or 'knowledge'." }))
      }),
      execute: async (_id, params) => {
        const res = host.writeMemory(node.id, params.section, params.content, params.topic);
        return jsonResult(res);
      }
    });

    pi.registerTool({
      name: "sa_memory_delete",
      label: "Delete Outdated Memory",
      description: "Delete an obsolete user_notes or knowledge entry during curation/dreaming (requires write permission).",
      parameters: Type.Object({
        section: Type.Union([Type.Literal("user_notes"), Type.Literal("knowledge")]),
        topic: Type.String()
      }),
      execute: async (_id, params) => {
        return jsonResult(host.deleteMemory(node.id, params.section, params.topic));
      }
    });

    if (node.parentId === null) {
      pi.registerTool({
        name: "sa_memory_sync",
        label: "Sync Memory Backup",
        description: "Sync, pull, or inspect the configured memory backup. Root only. Never selects a new remote.",
        parameters: Type.Object({
          action: Type.Optional(Type.Union([Type.Literal("sync"), Type.Literal("pull"), Type.Literal("status")])),
          message: Type.Optional(Type.String({ description: "Optional commit message for sync." }))
        }),
        execute: async (_id, params) => jsonResult(await host.syncMemory(node.id, params.action ?? "sync", params.message))
      });
    }

    if (caps.canSpawnSub || caps.canUpdatePolicy) {
      pi.registerTool({
        name: "sa_memory_dream",
        label: "Trigger Memory Dreaming",
        description:
          "Spawn a background Dreamer agent to review recent sessions, task progress, and experiments.jsonl, then curate/deduplicate user_notes and knowledge.",
        parameters: Type.Object({
          focus: Type.Optional(Type.String({ description: "Optional focus area for memory consolidation." }))
        }),
        execute: async (_id, params) => {
          return jsonResult(await host.triggerDream(node.id, params.focus));
        }
      });
    }

    pi.registerTool({
      name: "sa_ledger_append",
      label: "Append Experiment Ledger",
      description: "Record a structured kernel simulation or optimization experiment into experiments.jsonl.",
      parameters: Type.Object({
        hypothesis: Type.String(),
        metrics: Type.Record(Type.String(), Type.Union([Type.Number(), Type.String(), Type.Boolean()])),
        verified: Type.Boolean(),
        simImage: Type.Optional(Type.String()),
        notes: Type.Optional(Type.String())
      }),
      execute: async (_id, params) => {
        const rec = await host.appendExperiment(node.id, params);
        return jsonResult(rec);
      }
    });

    pi.registerTool({
      name: "sa_ledger_query",
      label: "Query Experiment Ledger",
      description: "Read recent kernel simulation/optimization experiments to avoid repeating failed approaches.",
      parameters: Type.Object({
        agentId: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
        verifiedOnly: Type.Optional(Type.Boolean())
      }),
      execute: async (_id, params) => {
        return jsonResult({ experiments: host.queryExperiments(params) });
      }
    });

    pi.registerTool({
      name: "sa_timer_set",
      label: "Set Timer",
      description: "Schedule a follow-up or recurring timer that wakes this agent later via the Event Inbox.",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("follow_up"), Type.Literal("schedule")]),
        delayMs: Type.Number({ description: "Delay in milliseconds until the timer fires." }),
        intervalMs: Type.Optional(Type.Number({ description: "Recurrence interval in ms for schedule timers." })),
        label: Type.String(),
        message: Type.String(),
        checkKind: Type.Optional(Type.Union([Type.Literal("heartbeat"), Type.Literal("monitor")])),
        trackedArtifacts: Type.Optional(Type.Array(Type.String(), { description: "File paths to watch for changes. Relative paths are resolved in your workspace." }))
      }),
      execute: async (_id, params) => jsonResult(host.setTimer(node.id, params))
    });

    pi.registerTool({
      name: "sa_wait_condition",
      label: "Wait for Condition",
      description: "Register a one-time wakeup. This tool returns immediately so you can end your current turn.",
      parameters: Type.Object({
        resumeWhen: Type.String({ description: "agent_done:<agentId>, agent_idle:<agentId>, file_changed:<path>, or resume_at:<ISO or milliseconds>" }),
        message: Type.String(),
        idempotencyKey
      }),
      execute: async (id, params) => jsonResult(host.waitCondition(node.id, params.resumeWhen, params.message, params.idempotencyKey ?? id))
    });

    pi.registerTool({
      name: "sa_timer_cancel",
      label: "Cancel Timer",
      description: "Cancel an active timer by ID.",
      parameters: Type.Object({ timerId: Type.String() }),
      execute: async (_id, params) => jsonResult({ cancelled: host.cancelTimer(params.timerId) })
    });

    // 2. Dynamic Agent Spawning & Team Control (if canSpawnSub or canSpawnSuper)
    if (caps.canSpawnSub || caps.canSpawnSuper) {
      pi.registerTool({
        name: "sa_spawn_agent",
        label: "Spawn Dynamic Agent",
        description:
          "Dynamically spawn a new SuperAgent (canSpawnSub=true) or Subagent from a registered blueprint OR an ad-hoc prompt+capabilities spec, with optional isolated git worktree and path scope leases.",
        parameters: Type.Object({
          name: Type.Optional(Type.String()),
          blueprintId: Type.Optional(Type.String({ description: "Registered blueprint ID to instantiate." })),
          systemPrompt: Type.Optional(
            Type.String({ description: "Ad-hoc role prompt (or extra instructions appended to blueprint)." })
          ),
          task: Type.String({ description: "Concrete initial task/objective for the spawned agent." }),
          idempotencyKey,
          lifecycle: Type.Optional(
            Type.Union([Type.Literal("always_on"), Type.Literal("ticket"), Type.Literal("ephemeral")])
          ),
          workspacePath: Type.Optional(
            Type.String({ description: "Dynamic local directory or git repo path for this agent." })
          ),
          workspaceMode: Type.Optional(
            Type.Union([
              Type.Literal("none"),
              Type.Literal("shared_ro"),
              Type.Literal("inherit_parent"),
              Type.Literal("isolated_worktree")
            ])
          ),
          baseRef: Type.Optional(Type.String({ description: "Git base ref/branch for isolated_worktree." })),
          scopePatterns: Type.Optional(
            Type.Array(Type.String(), { description: "Write-scope file globs to lease (checked for conflicts)." })
          ),
          capabilities: Type.Optional(
            Type.Object({
              canSpawnSuper: Type.Optional(Type.Boolean()),
              canSpawnSub: Type.Optional(Type.Boolean()),
              canRoute: Type.Optional(Type.Boolean()),
              canTalkHuman: Type.Optional(Type.Boolean()),
              canRegisterBlueprint: Type.Optional(Type.Boolean()),
              allowDockerSim: Type.Optional(Type.Boolean()),
              enableMcp: Type.Optional(Type.Boolean()),
              additionalExtensionPaths: Type.Optional(Type.Array(Type.String())),
              tools: Type.Optional(Type.Array(Type.String())),
              workspaceMode: Type.Optional(
                Type.Union([
                  Type.Literal("none"),
                  Type.Literal("shared_ro"),
                  Type.Literal("inherit_parent"),
                  Type.Literal("isolated_worktree")
                ])
              )
            })
          ),
          model: Type.Optional(Type.String()),
          thinkingLevel: Type.Optional(
            Type.Union([
              Type.Literal("off"),
              Type.Literal("minimal"),
              Type.Literal("low"),
              Type.Literal("medium"),
              Type.Literal("high"),
              Type.Literal("xhigh")
            ])
          )
        }),
        execute: async (id, params) => {
          const res = await host.spawnAgent(node.id, { ...params, idempotencyKey: params.idempotencyKey ?? id });
          return jsonResult(res);
        }
      });

      pi.registerTool({
        name: "sa_steer_agent",
        label: "Steer / Message Agent",
        description:
          "Inject a steering message (interrupts after current tool call) or follow-up message into an active agent. Revives failed agents and rejects stopped agents.",
        parameters: Type.Object({
          targetAgentId: Type.String(),
          message: Type.String(),
          mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
          idempotencyKey
        }),
        execute: async (id, params) => {
          const res = await host.steerAgent(node.id, params.targetAgentId, params.message, params.mode, params.idempotencyKey ?? id);
          return jsonResult(res);
        }
      });

      pi.registerTool({
        name: "sa_stop_agent",
        label: "Stop Agent Subtree",
        description: "Stop an agent and cascade-stop all its descendants, releasing all scope leases.",
        parameters: Type.Object({
          targetAgentId: Type.String(),
          reason: Type.String()
        }),
        execute: async (_id, params) => {
          return jsonResult(await host.stopAgent(node.id, params.targetAgentId, params.reason));
        }
      });

      pi.registerTool({
        name: "sa_pause_agent",
        label: "Pause Agent",
        description: "Pause an active agent (for preemption) so it can be resumed later.",
        parameters: Type.Object({
          targetAgentId: Type.String(),
          reason: Type.String()
        }),
        execute: async (_id, params) => {
          return jsonResult(await host.pauseAgent(node.id, params.targetAgentId, params.reason));
        }
      });

      pi.registerTool({
        name: "sa_resume_agent",
        label: "Resume Agent",
        description: "Resume a paused agent with an optional note.",
        parameters: Type.Object({
          targetAgentId: Type.String(),
          note: Type.Optional(Type.String()),
          idempotencyKey
        }),
        execute: async (id, params) => {
          return jsonResult(await host.resumeAgent(node.id, params.targetAgentId, params.note, params.idempotencyKey ?? id));
        }
      });
    }

    // 3. Dynamic Blueprint Registry (if canRegisterBlueprint)
    pi.registerTool({
      name: "sa_blueprint_list",
      label: "List Blueprints",
      description: "List all available dynamically registered SuperAgent and Subagent blueprints.",
      parameters: Type.Object({}),
      execute: async () => {
        const list = host.listBlueprints().map((b) => ({
          id: b.id,
          name: b.name,
          description: b.description,
          defaultLifecycle: b.defaultLifecycle,
          capabilities: b.capabilities,
          tags: b.tags,
          source: b.source,
          version: b.version
        }));
        return jsonResult({ blueprints: list });
      }
    });

    if (caps.canRegisterBlueprint) {
      pi.registerTool({
        name: "sa_blueprint_register",
        label: "Register Dynamic Blueprint",
        description:
          "Dynamically register a new reusable SuperAgent or Subagent blueprint at runtime (optionally persisted to blueprints/).",
        parameters: Type.Object({
          id: Type.String(),
          name: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          systemPrompt: Type.String(),
          defaultLifecycle: Type.Optional(
            Type.Union([Type.Literal("always_on"), Type.Literal("ticket"), Type.Literal("ephemeral")])
          ),
          capabilities: Type.Optional(
            Type.Object({
              canSpawnSuper: Type.Optional(Type.Boolean()),
              canSpawnSub: Type.Optional(Type.Boolean()),
              canRoute: Type.Optional(Type.Boolean()),
              canTalkHuman: Type.Optional(Type.Boolean()),
              canRegisterBlueprint: Type.Optional(Type.Boolean()),
              allowDockerSim: Type.Optional(Type.Boolean()),
              enableMcp: Type.Optional(Type.Boolean()),
              additionalExtensionPaths: Type.Optional(Type.Array(Type.String())),
              tools: Type.Optional(Type.Array(Type.String())),
              workspaceMode: Type.Optional(
                Type.Union([
                  Type.Literal("none"),
                  Type.Literal("shared_ro"),
                  Type.Literal("inherit_parent"),
                  Type.Literal("isolated_worktree")
                ])
              )
            })
          ),
          model: Type.Optional(Type.String()),
          tags: Type.Optional(Type.Array(Type.String())),
          persistToDisk: Type.Optional(Type.Boolean())
        }),
        execute: async (_id, params) => {
          const bp = host.registerBlueprint(node.id, params);
          return jsonResult({ ok: true, blueprint: bp });
        }
      });

      pi.registerTool({
        name: "sa_blueprint_promote",
        label: "Promote Agent to Blueprint",
        description: "Promote an existing successful ad-hoc agent into a reusable registered blueprint.",
        parameters: Type.Object({
          targetAgentId: Type.String(),
          id: Type.String(),
          name: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          tags: Type.Optional(Type.Array(Type.String())),
          persistToDisk: Type.Optional(Type.Boolean())
        }),
        execute: async (_id, params) => {
          const bp = host.promoteAgentToBlueprint(node.id, params.targetAgentId, params);
          return jsonResult({ ok: true, blueprint: bp });
        }
      });
    }

    // 4. Policy broadcast (if canUpdatePolicy)
    if (caps.canUpdatePolicy) {
      pi.registerTool({
        name: "sa_policy_update",
        label: "Update Global Policy",
        description:
          "Update global policy instructions and broadcast a PolicyNotice to all active agents (for cross-task human directives).",
        parameters: Type.Object({
          instructions: Type.String()
        }),
        execute: async (_id, params) => {
          return jsonResult(await host.updatePolicy(node.id, params.instructions));
        }
      });
    }

    // 5. Worktree-isolated CPU Docker Simulation (if allowDockerSim)
    if (caps.allowDockerSim) {
      pi.registerTool({
        name: "sa_sim_run",
        label: "Run CPU Docker Simulation",
        description:
          "Run a command inside the configured CPU simulation Docker image mounted strictly to this agent's isolated worktree and build directory.",
        parameters: Type.Object({
          command: Type.String({ description: "Shell command to execute inside the simulation container." }),
          image: Type.Optional(Type.String({ description: "Override default simulation Docker image." })),
          cpus: Type.Optional(Type.Number({ description: "Optional CPU core limit." })),
          memoryLimit: Type.Optional(Type.String({ description: "Optional memory limit, e.g. '32g'." })),
          timeoutMs: Type.Optional(Type.Number({ description: "Timeout in ms (default 600000)." }))
        }),
        execute: async (_id, params) => {
          const res = await host.runDockerSim(node.id, params);
          return jsonResult(res);
        }
      });
    }
  };
}
