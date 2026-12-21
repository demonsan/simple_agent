import path from "node:path";
import type { SlashCommand } from "@earendil-works/pi-tui";
import type { AgentNode } from "../core/model.js";
import { TERMINAL_AGENT_STATUSES, type SuperAgentOrchestrator } from "../core/orchestrator.js";
import type { ModelService } from "./model-service.js";
import { assertSessionId, formatSessions, type SessionManager } from "./session-manager.js";

/** Legacy reload exit code recognized by bin/pi-superagent. */
export const RELOAD_EXIT_CODE = 75;

export interface CommandContext {
  stateDir?: string;
  blueprintsDir?: string;
  modelService?: ModelService;
  sessions?: { manager: SessionManager; sessionId: string };
  /** Currently focused window ("global" or an agent id). Used to scope /subagent. */
  activeWindow?: string;
}

/** Resolve the agent that owns the current window scope (global → root). */
export function resolveScopeAgentId(orchestrator: SuperAgentOrchestrator, activeWindow?: string): string {
  if (!activeWindow || activeWindow === "global" || activeWindow === "all") return orchestrator.rootAgentId;
  return orchestrator.store.getAgent(activeWindow) ? activeWindow : orchestrator.rootAgentId;
}

/** Resolve a user-typed agent reference by exact id, unique id prefix, or unique name. */
export function resolveAgentRef(
  orchestrator: SuperAgentOrchestrator,
  ref: string
): { ok: true; agent: AgentNode } | { ok: false; error: string } {
  const agents = orchestrator.listAgents("human");
  const exact = agents.find((a) => a.id === ref);
  if (exact) return { ok: true, agent: exact };
  const q = ref.toLowerCase();
  const byPrefix = agents.filter((a) => a.id.toLowerCase().startsWith(q));
  if (byPrefix.length === 1) return { ok: true, agent: byPrefix[0] };
  const byName = agents.filter((a) => a.name.toLowerCase() === q);
  if (byName.length === 1) return { ok: true, agent: byName[0] };
  const candidates = byPrefix.length > 1 ? byPrefix : byName;
  if (candidates.length > 1) {
    return { ok: false, error: `Ambiguous agent '${ref}': ${candidates.map((a) => a.id).join(", ")}` };
  }
  return { ok: false, error: `Agent '${ref}' not found. Use /subagent to list agents.` };
}

export interface SubagentListing {
  scopeId: string;
  /** Descendants of the scope agent. */
  scoped: AgentNode[];
  /** Other non-root agents not under the scope (shown when scoped is empty, or as "others"). */
  others: AgentNode[];
}

export function listSubagents(orchestrator: SuperAgentOrchestrator, activeWindow?: string): SubagentListing {
  const scopeId = resolveScopeAgentId(orchestrator, activeWindow);
  const scoped = orchestrator.listDescendants(scopeId);
  const scopedIds = new Set(scoped.map((a) => a.id));
  const others = orchestrator
    .listAgents("human")
    .filter((a) => a.id !== scopeId && a.id !== orchestrator.rootAgentId && !scopedIds.has(a.id));
  return { scopeId, scoped, others };
}

function formatSubagentRow(a: AgentNode, scopeDepth = 0): string {
  const indent = "  ".repeat(Math.max(0, a.depth - scopeDepth - 1));
  const task = a.taskSummary.replace(/\s+/g, " ").slice(0, 70);
  return `  ${indent}- ${a.id} (${a.name}) <${a.status}> parent=${a.parentId ?? "-"}${task ? ` | ${task}` : ""}`;
}

export function renderSubagentList(orchestrator: SuperAgentOrchestrator, activeWindow?: string): string {
  const { scopeId, scoped, others } = listSubagents(orchestrator, activeWindow);
  const scopeNode = orchestrator.store.getAgent(scopeId);
  const scopeLabel = scopeId === orchestrator.rootAgentId ? `${scopeId} (Global)` : `${scopeId} (${scopeNode?.name ?? "?"})`;
  const scopeDepth = scopeNode?.depth ?? 0;
  const lines: string[] = [];
  if (scoped.length > 0) {
    lines.push(`Subagents of ${scopeLabel} (${scoped.length}):`);
    for (const a of scoped) lines.push(formatSubagentRow(a, scopeDepth));
  } else {
    lines.push(`${scopeLabel} has no subagents.`);
  }
  if (others.length > 0) {
    lines.push(scoped.length > 0 ? `Other agents (${others.length}):` : `All other active/recent agents (${others.length}):`);
    for (const a of others) lines.push(formatSubagentRow(a, a.depth - 1));
  } else if (scoped.length === 0) {
    lines.push("No other subagents exist yet.");
  }
  lines.push("Use /subagent <id> to switch into its window, or /subagent <id> <message> to message it directly.");
  return lines.join("\n");
}

/** Statuses hidden from the default /tree view (use /tree --all or /prune). */
export const TREE_HIDDEN_STATUSES: ReadonlySet<AgentNode["status"]> = new Set(["completed", "stopped"]);

export function renderTree(agents: AgentNode[], options?: { all?: boolean }): string {
  let hiddenCount = 0;
  if (!options?.all) {
    // Hide completed/stopped agents, but keep any that still have a visible descendant (no orphans).
    const byId = new Map(agents.map((a) => [a.id, a]));
    const keep = new Set<string>();
    for (const a of agents) {
      if (a.parentId !== null && TREE_HIDDEN_STATUSES.has(a.status)) continue;
      let cur: AgentNode | undefined = a;
      while (cur && !keep.has(cur.id)) {
        keep.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
    hiddenCount = agents.length - keep.size;
    agents = agents.filter((a) => keep.has(a.id));
  }
  const footer =
    hiddenCount > 0 ? `(+${hiddenCount} completed/stopped hidden; use /tree --all or /prune)` : undefined;
  if (agents.length === 0) return footer ? `(no agents)\n${footer}` : "(no agents)";
  const byParent = new Map<string | null, AgentNode[]>();
  for (const a of agents) {
    const list = byParent.get(a.parentId) ?? [];
    list.push(a);
    byParent.set(a.parentId, list);
  }

  const lines: string[] = [];
  const visit = (parentId: string | null, indent: string) => {
    const children = byParent.get(parentId) ?? [];
    children.forEach((node, idx) => {
      const isLast = idx === children.length - 1;
      const branchChar = parentId === null ? "" : isLast ? "└─ " : "├─ ";
      const ws = node.workspace
        ? ` [wt:${node.workspace.branch ?? path.basename(node.workspace.workingDir)}]`
        : "";
      const scopes = node.scopePatterns.length > 0 ? ` scopes=${node.scopePatterns.join(",")}` : "";
      lines.push(
        `${indent}${branchChar}${node.id} (${node.name}) <${node.status}|${node.lifecycle}>${ws}${scopes}`
      );
      if (node.lastReport) {
        lines.push(
          `${indent}${isLast ? "   " : "│  "}   ↳ [${node.lastReport.kind}] ${node.lastReport.summary.slice(0, 120)}`
        );
      }
      visit(node.id, indent + (parentId === null ? "  " : isLast ? "   " : "│  "));
    });
  };
  visit(null, "");
  if (footer) lines.push(footer);
  return lines.join("\n");
}

export function renderPruneResult(res: { prunedIds: string[]; error?: string }, target?: string): string {
  if (res.error) return `Error: ${res.error}`;
  if (res.prunedIds.length === 0) {
    return target ? `Nothing pruned for ${target}.` : "No expired (completed/stopped/failed) agents to prune.";
  }
  return `Pruned ${res.prunedIds.length} expired agent(s): ${res.prunedIds.join(", ")}`;
}

export function renderStatus(orchestrator: SuperAgentOrchestrator, ctx?: CommandContext): string {
  const agents = orchestrator.listAgents("human");
  const counts = new Map<string, number>();
  for (const a of agents) {
    counts.set(a.status, (counts.get(a.status) ?? 0) + 1);
  }
  const statusBreakdown =
    counts.size > 0
      ? Array.from(counts.entries())
          .map(([status, count]) => `${status}:${count}`)
          .join(", ")
      : "none";

  const activeModel = ctx?.modelService?.getActiveModel();
  const modelText = activeModel
    ? `${activeModel.spec}${activeModel.source !== "unset" ? ` (${activeModel.source})` : ""}`
    : (orchestrator.store.getKv<string>("defaultModel") ?? "(pi default)");

  const pendingApprovals = orchestrator.store.listApprovals("pending").length;
  const activeLeases = orchestrator.store.listActiveScopeLeases().length;
  const activeTimers = orchestrator.store.listTimers(true).length;
  const policy = orchestrator.store.getLatestPolicy();
  const simImage = orchestrator.getDefaultSimImage() ?? "(not set)";

  const lines = [
    `Model:      ${modelText}`,
    `Agents:     ${agents.length} total (${statusBreakdown})`,
    `Approvals:  ${pendingApprovals} pending`,
    `Leases:     ${activeLeases} active`,
    `Timers:     ${activeTimers} active`,
    `Policy:     v${policy.version}`,
    `Sim Image:  ${simImage}`
  ];
  if (ctx?.stateDir) lines.push(`State Dir:  ${ctx.stateDir}`);
  if (ctx?.blueprintsDir) lines.push(`Blueprints: ${ctx.blueprintsDir}`);
  return lines.join("\n");
}

export function renderModelList(modelService?: ModelService): string {
  if (!modelService) {
    return "Pi Runtime model registry is not initialized.";
  }
  const active = modelService.getActiveModel();
  const models = modelService.listAvailableModels();
  const lines: string[] = [
    `Active model: ${active.spec} (${active.source})`
  ];
  if (models.length === 0) {
    lines.push("No available models found in Pi Runtime registry.");
    return lines.join("\n");
  }
  lines.push(`Available Pi Runtime models (${models.length}):`);
  for (const m of models) {
    const isCurrent = m.spec.toLowerCase() === active.spec.toLowerCase();
    const marker = isCurrent ? "●" : " ";
    const label = m.name && m.name !== m.id ? `${m.spec} — ${m.name}` : m.spec;
    lines.push(`  ${marker} ${label}${isCurrent ? " (active)" : ""}`);
  }
  lines.push("Use /model <provider/modelId or modelId> to switch.");
  return lines.join("\n");
}

export function helpText(): string {
  return [
    "Commands (use Tab for autocomplete):",
    "  <message>                       Send instruction to focused window (or Root SuperAgent in Global Feed)",
    "  @<agent_id> <message>           Steer any specific active agent from any window",
    "  /status                         Show orchestrator status, active model, agents & approvals",
    "  /model [list|<model>]           Select or inspect active Pi Runtime model",
    "  /panel                          Open Global Task Panel overlay (shortcut: Ctrl+P)",
    "  /focus <global|all|agent_id>    Switch active window & view live Pi Runtime execution trace",
    "  /switch [global|all|agent_id]   Switch active window (or open interactive selector if omitted)",
    "  /subagent[s] [id] [message]     List subagents of focused window / switch into one / message it directly",
    "  /tree [--all]                   Show live SuperAgent / Subagent tree (--all includes completed/stopped)",
    "  /prune [agent_id]               Remove expired (completed/stopped/failed) agents (aliases: /clean, /cleanup)",
    "  /leases                         Show active path scope leases across workspaces",
    "  /blueprints [reload]            List dynamically registered blueprints (or hot-reload)",
    "  /approvals                      List pending deferred human approvals",
    "  /approve <id> [note]            Approve a pending deferred action and resume the agent",
    "  /reject <id> [note]             Reject a pending deferred action",
    "  /pause <agent_id> [reason]      Pause an active agent (preemption)",
    "  /resume-agent <agent_id> [note] Resume a paused agent",
    "  /stop <agent_id> [reason]       Stop an agent and cascade-stop its subtree",
    "  /policy [new instructions]      View or broadcast a global policy update to all active agents",
    "  /sim [docker_image]             View or set default CPU simulation Docker image",
    "  /memory [section]               Inspect 5-layer memory (instructions|notes|knowledge|tasks|past)",
    "  /memory-sync [pull|status]      Sync configured memory backup (alias: /memsync)",
    "  /dream [focus]                  Trigger background Dreaming memory curation & synthesis",
    "  /ledger [limit]                 View recent kernel simulation/optimization experiments",
    "  /billing [today|daily|month|agents|sync]  View daily/monthly token cost & agent efficiency (aliases: /cost, /usage)",
    "  /sessions                       List sessions and mark the current one with *",
    "  /resume <id>                    Save this session and switch to an exited session",
    "  /reload                         Hot-reload pi-superagent CLI, UI & blueprints in place",
    "  /clear                          Clear current window transcript view",
    "  /help                           Show this help",
    "  /exit                           Gracefully shut down"
  ].join("\n");
}

export function buildSlashCommands(
  orchestrator: SuperAgentOrchestrator,
  modelService?: ModelService,
  getActiveWindow?: () => string,
  sessions?: CommandContext["sessions"]
): SlashCommand[] {
  const subagentCompletions = (argText: string) => {
    // Only complete the first argument (agent id); once a message is being typed, stop.
    if (/\s/.test(argText)) return null;
    const q = argText.toLowerCase();
    const { scopeId, scoped, others } = listSubagents(orchestrator, getActiveWindow?.());
    const match = (a: AgentNode) => a.id.toLowerCase().startsWith(q) || a.name.toLowerCase().includes(q);
    const items = [
      ...scoped.filter(match).map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.name} <${a.status}> (child of ${a.parentId ?? scopeId})`
      })),
      ...others.filter(match).map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.name} <${a.status}> parent=${a.parentId ?? "-"}`
      }))
    ];
    return items.length > 0 ? items : null;
  };

  const agentCompletions = (prefix: string) =>
    orchestrator
      .listAgents("human")
      .filter((a) => a.id.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.name} <${a.status}>`
      }));

  const terminalAgentCompletions = (prefix: string) => {
    const items = orchestrator
      .listAgents("human")
      .filter(
        (a) =>
          a.id !== orchestrator.rootAgentId &&
          TERMINAL_AGENT_STATUSES.has(a.status) &&
          a.id.toLowerCase().startsWith(prefix.toLowerCase())
      )
      .map((a) => ({ value: a.id, label: a.id, description: `${a.name} <${a.status}>` }));
    return items.length > 0 ? items : null;
  };

  const approvalCompletions = (prefix: string) =>
    orchestrator.store
      .listApprovals("pending")
      .filter((a) => a.id.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.agentId}: ${a.action}`
      }));

  const modelCompletions = (prefix: string) => {
    const q = prefix.toLowerCase();
    const models = modelService?.listAvailableModels() ?? [];
    const activeSpec = modelService?.getActiveModel().spec.toLowerCase();
    const items = models
      .filter(
        (m) =>
          m.spec.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q)
      )
      .map((m) => ({
        value: m.spec,
        label: m.spec,
        description: `${m.name}${m.spec.toLowerCase() === activeSpec ? " (active)" : ""}`
      }));
    if ("list".startsWith(q)) {
      items.push({ value: "list", label: "list", description: "List all available Pi Runtime models" });
    }
    return items;
  };

  const focusCompletions = (prefix: string) => {
    const items = [
      { value: "global", label: "global", description: "Global unified feed (Root SuperAgent)" },
      { value: "all", label: "all", description: "Alias for global unified feed" },
      ...agentCompletions("")
    ];
    return items.filter((i) => i.value.toLowerCase().startsWith(prefix.toLowerCase()));
  };

  const billingCompletions = (prefix: string) => {
    const subcommands = [
      { value: "today", label: "today", description: "Today's spend, by-model, by-agent & 7-day trend" },
      { value: "daily", label: "daily", description: "Daily billing report [YYYY-MM-DD]" },
      { value: "month", label: "month", description: "Monthly billing report [YYYY-MM]" },
      { value: "monthly", label: "monthly", description: "Monthly billing report & history" },
      { value: "agents", label: "agents", description: "Per-agent token & cost efficiency [today|month|all]" },
      { value: "sync", label: "sync", description: "Backfill usage from session JSONL & pi-agent-suite" }
    ];
    const q = prefix.toLowerCase();
    return subcommands.filter((s) => s.value.startsWith(q));
  };

  return [
    { name: "help", description: "Show available commands and shortcuts" },
    { name: "status", description: "Show orchestrator status, model, agents & approvals" },
    {
      name: "model",
      description: "Select or inspect active Pi Runtime model",
      argumentHint: "[list|<provider/model>]",
      getArgumentCompletions: modelCompletions
    },
    {
      name: "subagent",
      description: "List subagents of focused SuperAgent, switch into one, or message it directly",
      argumentHint: "[subagent_id] [message]",
      getArgumentCompletions: subagentCompletions
    },
    {
      name: "subagents",
      description: "Alias of /subagent",
      argumentHint: "[subagent_id] [message]",
      getArgumentCompletions: subagentCompletions
    },
    {
      name: "tree",
      description: "Show live SuperAgent / Subagent tree (hides completed/stopped)",
      argumentHint: "[--all]",
      getArgumentCompletions: (prefix) =>
        "--all".startsWith(prefix.toLowerCase())
          ? [{ value: "--all", label: "--all", description: "Include completed/stopped agents" }]
          : []
    },
    ...(["prune", "clean", "cleanup"] as const).map((name) => ({
      name,
      description:
        name === "prune"
          ? "Remove expired (completed/stopped/failed) agents from tabs, /tree & state"
          : "Alias of /prune",
      argumentHint: "[agent_id]",
      getArgumentCompletions: terminalAgentCompletions
    })),
    { name: "panel", description: "Open Global Task Panel overlay (Ctrl+P)" },
    {
      name: "focus",
      description: "Switch active window to global/all or a specific agent",
      argumentHint: "<global|all|agent_id>",
      getArgumentCompletions: focusCompletions
    },
    {
      name: "switch",
      description: "Switch active window to an agent (or open interactive selector)",
      argumentHint: "[global|all|agent_id]",
      getArgumentCompletions: focusCompletions
    },
    { name: "leases", description: "Show active path scope leases across workspaces" },
    {
      name: "blueprints",
      description: "List registered blueprints (or reload from disk)",
      argumentHint: "[reload]",
      getArgumentCompletions: (prefix) =>
        "reload".startsWith(prefix.toLowerCase())
          ? [{ value: "reload", label: "reload", description: "Hot-reload blueprints/*.md from disk" }]
          : []
    },
    { name: "approvals", description: "List pending deferred human approvals" },
    {
      name: "approve",
      description: "Approve a pending deferred action",
      argumentHint: "<approval_id> [note]",
      getArgumentCompletions: approvalCompletions
    },
    {
      name: "reject",
      description: "Reject a pending deferred action",
      argumentHint: "<approval_id> [note]",
      getArgumentCompletions: approvalCompletions
    },
    {
      name: "pause",
      description: "Pause an active agent (preemption)",
      argumentHint: "<agent_id> [reason]",
      getArgumentCompletions: agentCompletions
    },
    {
      name: "resume-agent",
      description: "Resume a paused agent",
      argumentHint: "<agent_id> [note]",
      getArgumentCompletions: agentCompletions
    },
    {
      name: "stop",
      description: "Stop an agent and cascade-stop its subtree",
      argumentHint: "<agent_id> [reason]",
      getArgumentCompletions: agentCompletions
    },
    { name: "policy", description: "View or broadcast global policy instructions", argumentHint: "[instructions]" },
    { name: "sim", description: "View or set default CPU simulation Docker image", argumentHint: "[image]" },
    {
      name: "memory",
      description: "Inspect 5-layer memory",
      argumentHint: "[instructions|notes|knowledge|tasks|past]",
      getArgumentCompletions: (prefix) =>
        ["instructions", "notes", "knowledge", "tasks", "past"]
          .filter((s) => s.startsWith(prefix.toLowerCase()))
          .map((s) => ({ value: s, label: s }))
    },
    ...["memory-sync", "memsync"].map((name) => ({
      name,
      description: "Sync configured memory backup",
      argumentHint: "[pull|status]",
      getArgumentCompletions: (prefix: string) => ["pull", "status"].filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value }))
    })),
    { name: "dream", description: "Trigger background Dreaming memory curation", argumentHint: "[focus]" },
    { name: "ledger", description: "View recent experiment ledger entries", argumentHint: "[limit]" },
    ...(["billing", "cost", "usage"] as const).map((name) => ({
      name,
      description:
        name === "billing"
          ? "View daily/monthly token cost, per-agent efficiency & sync usage"
          : "Alias of /billing",
      argumentHint: "[today|daily|month|monthly|agents|sync]",
      getArgumentCompletions: billingCompletions
    })),
    { name: "sessions", description: "List sessions and show which one is current" },
    {
      name: "resume",
      description: "Switch to an exited session",
      argumentHint: "<session_id>",
      getArgumentCompletions: (prefix) => (sessions?.manager.list() ?? [])
        .filter((session) => session.status === "exited" && session.sessionId.startsWith(prefix))
        .map((session) => ({ value: session.sessionId, label: session.sessionId, description: session.lastPromptPreview }))
    },
    { name: "reload", description: "Hot-reload pi-superagent CLI, UI & blueprints in place" },
    { name: "clear", description: "Clear current window output buffer" },
    { name: "exit", description: "Gracefully shut down pi-superagent" }
  ];
}

export interface CommandResult {
  output?: string;
  action?:
    | "exit"
    | "reload"
    | "open_panel"
    | "open_model_selector"
    | "clear"
    | "pruned"
    | { type: "focus"; target: string }
    | { type: "resume"; sessionId: string }
    | { type: "open_subagent_selector"; scopeId: string; agentIds: string[] }
    | { type: "sent"; target: string; text: string };
}

export async function executeSlashCommand(
  orchestrator: SuperAgentOrchestrator,
  rawLine: string,
  ctx?: CommandContext
): Promise<CommandResult> {
  const line = rawLine.trim();

  if (line === "/exit" || line === "/quit") {
    return { action: "exit" };
  }
  if (line === "/reload") {
    return { output: "Reloading pi-superagent...", action: "reload" };
  }
  if (line === "/sessions" || line === "/resume") {
    const sessions = ctx?.sessions;
    return { output: sessions ? formatSessions(sessions.manager.list(), sessions.sessionId) : "Session switching is unavailable." };
  }
  if (ctx?.sessions && /^\/resume\s/.test(line)) {
    const { manager, sessionId } = ctx.sessions;
    const target = line.slice("/resume".length).trim();
    const selected = manager.list().find((session) => session.sessionId === target);
    if (selected) {
      if (target === sessionId) return { output: `Session '${target}' is already current.` };
      if (selected.status === "running") return { output: `Session '${target}' is already running (PID ${selected.pid}).` };
      return { action: { type: "resume", sessionId: target } };
    }
    // Preserve /resume <agent_id> [note] where it cannot be mistaken for a session.
    if (!orchestrator.store.getAgent(target.split(/\s+/)[0])) {
      try { assertSessionId(target); } catch (error) { return { output: (error as Error).message }; }
      return { output: `Session '${target}' does not exist. Use /sessions to see available sessions.` };
    }
  }
  if (line === "/panel" || line === "/switch") {
    return { action: "open_panel" };
  }
  if (line.startsWith("/switch ")) {
    const rawTarget = line.slice(8).trim();
    if (!rawTarget) return { action: "open_panel" };
    const target = rawTarget.toLowerCase() === "all" ? "global" : rawTarget;
    return { action: { type: "focus", target } };
  }
  if (line === "/clear") {
    return { action: "clear" };
  }
  if (line === "/status") {
    return { output: renderStatus(orchestrator, ctx) };
  }
  if (line === "/model" || line.startsWith("/model ")) {
    const arg = line.slice(6).trim();
    if (!arg) {
      return {
        output: renderModelList(ctx?.modelService),
        action: "open_model_selector"
      };
    }
    if (arg === "list") {
      return { output: renderModelList(ctx?.modelService) };
    }
    if (!ctx?.modelService) {
      return { output: "Error: Pi Runtime model registry is not available." };
    }
    const res = await ctx.modelService.selectModel(arg);
    if (!res.ok) {
      return { output: `Error: ${res.error}` };
    }
    return {
      output: `Active model set to ${res.model.spec} (${res.model.name}). New agent sessions (or /reload) will use this model.`
    };
  }
  if (line === "/focus" || line.startsWith("/focus ")) {
    const rawTarget = line.slice(6).trim();
    if (!rawTarget) return { output: "Usage: /focus <global|all|agent_id>" };
    const target = rawTarget.toLowerCase() === "all" ? "global" : rawTarget;
    return { action: { type: "focus", target } };
  }
  const subMatch = line.match(/^\/subagents?(?:\s+([\s\S]*))?$/);
  if (subMatch) {
    const rest = (subMatch[1] ?? "").trim();
    if (!rest) {
      const { scopeId, scoped, others } = listSubagents(orchestrator, ctx?.activeWindow);
      const agentIds = [...scoped, ...others].map((a) => a.id);
      return {
        output: renderSubagentList(orchestrator, ctx?.activeWindow),
        action: agentIds.length > 0 ? { type: "open_subagent_selector", scopeId, agentIds } : undefined
      };
    }
    const spaceIdx = rest.search(/\s/);
    const ref = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    const message = spaceIdx === -1 ? "" : rest.slice(spaceIdx).trim();
    const resolved = resolveAgentRef(orchestrator, ref.replace(/^@/, ""));
    if (!resolved.ok) return { output: `Error: ${resolved.error}` };
    const agent = resolved.agent;
    if (!message) {
      return {
        output: `Switched to ${agent.id} (${agent.name}) <${agent.status}>. Messages typed now go directly to this agent.`,
        action: { type: "focus", target: agent.id }
      };
    }
    const res = await orchestrator.sendHumanMessage(agent.id, message);
    if (!res.ok) return { output: `Error: ${res.error}` };
    return {
      output: `→ Sent to ${agent.id} (${agent.name})${res.revived ? " [re-opened finished agent]" : ""}. Use /subagent ${agent.id} to view its live trace.`,
      action: { type: "sent", target: agent.id, text: message }
    };
  }
  if (line === "/help") {
    return { output: helpText() };
  }
  const treeMatch = line.match(/^\/tree(?:\s+(.*))?$/);
  if (treeMatch) {
    const arg = (treeMatch[1] ?? "").trim();
    const all = arg === "--all" || arg === "-a" || arg === "all";
    return { output: renderTree(orchestrator.listAgents("human"), { all }) };
  }
  const pruneMatch = line.match(/^\/(?:prune|clean|cleanup)(?:\s+(.*))?$/);
  if (pruneMatch) {
    const ref = (pruneMatch[1] ?? "").trim().replace(/^@/, "");
    if (!ref || ref === "--all" || ref === "all") {
      return { output: renderPruneResult(orchestrator.pruneAgents()), action: "pruned" };
    }
    const resolved = resolveAgentRef(orchestrator, ref);
    if (!resolved.ok) return { output: `Error: ${resolved.error}` };
    const res = orchestrator.pruneAgents({ agentId: resolved.agent.id });
    return { output: renderPruneResult(res, resolved.agent.id), action: res.error ? undefined : "pruned" };
  }
  if (line === "/leases") {
    const leases = orchestrator.store.listActiveScopeLeases();
    if (leases.length === 0) return { output: "(no active scope leases)" };
    return {
      output: leases
        .map(
          (l) =>
            `- ${l.id} | agent=${l.agentId} | mode=${l.mode} | repo=${l.repoRoot} | patterns=${l.patterns.join(", ")}`
        )
        .join("\n")
    };
  }
  if (line === "/blueprints" || line === "/blueprints reload") {
    const out: string[] = [];
    if (line.endsWith("reload")) {
      const loaded = orchestrator.registry.reloadFromDir();
      out.push(`Reloaded ${loaded.length} blueprint(s) from disk.`);
    }
    const bps = orchestrator.listBlueprints();
    for (const b of bps) {
      out.push(
        `- ${b.id} (v${b.version}, ${b.source}, lifecycle=${b.defaultLifecycle}, super=${b.capabilities.canSpawnSuper}, sub=${b.capabilities.canSpawnSub}): ${b.description}`
      );
    }
    return { output: out.join("\n") || "(no blueprints)" };
  }
  if (line === "/approvals") {
    const pending = orchestrator.store.listApprovals("pending");
    if (pending.length === 0) return { output: "(no pending approvals)" };
    return {
      output: pending
        .map((a) => `- ${a.id} | agent=${a.agentId} | action=${a.action} | reason=${a.reason}`)
        .join("\n")
    };
  }
  if (line.startsWith("/approve ") || line.startsWith("/reject ")) {
    const isApprove = line.startsWith("/approve ");
    const rest = line.slice(isApprove ? 9 : 8).trim();
    const [id, ...noteParts] = rest.split(/\s+/);
    const res = await orchestrator.resolveApproval(id, isApprove, noteParts.join(" ") || undefined);
    if (res.status === "duplicate") return { output: `Approval ${id} was already ${isApprove ? "approved" : "rejected"}.` };
    if (!res.ok) return { output: `Error: ${res.error}` };
    return { output: `Approval ${id} ${isApprove ? "approved" : "rejected"}.` };
  }
  if (line.startsWith("/pause ")) {
    const [id, ...reasonParts] = line.slice(7).trim().split(/\s+/);
    const res = await orchestrator.pauseAgent("human", id, reasonParts.join(" ") || "Paused by human");
    return { output: res.ok ? `Paused ${id}.` : `Error: ${res.error}` };
  }
  if (/^\/resume(?:-agent)?\s/.test(line)) {
    const [, id, ...noteParts] = line.split(/\s+/);
    const res = await orchestrator.resumeAgent("human", id, noteParts.join(" ") || undefined);
    return { output: res.ok ? `Resumed ${id}.` : `Error: ${res.error}` };
  }
  if (line.startsWith("/stop ")) {
    const [id, ...reasonParts] = line.slice(6).trim().split(/\s+/);
    const res = await orchestrator.stopAgent("human", id, reasonParts.join(" ") || "Stopped by human");
    return {
      output: res.ok ? `Stopped subtree: ${res.stoppedIds?.join(", ")}` : `Error: ${res.error}`
    };
  }
  if (line === "/policy" || line.startsWith("/policy ")) {
    const text = line.slice(7).trim();
    if (!text) {
      const doc = orchestrator.store.getLatestPolicy();
      return { output: `Policy v${doc.version} (${doc.updatedAt}):\n${doc.instructions || "(empty)"}` };
    }
    const res = await orchestrator.updatePolicy("human", text);
    return { output: `Policy updated to v${res.version}, broadcast to ${res.notifiedAgents} active agent(s).` };
  }
  if (line === "/sim" || line.startsWith("/sim ")) {
    const image = line.slice(4).trim();
    if (!image) {
      return { output: `Default CPU sim Docker image: ${orchestrator.getDefaultSimImage() ?? "(not set)"}` };
    }
    orchestrator.setDefaultSimImage(image);
    return { output: `Default CPU sim Docker image set to: ${image}` };
  }
  const memorySync = /^\/(?:memory-sync|memsync)(?:\s+(.*))?$/.exec(line);
  if (memorySync) {
    const action = memorySync[1]?.trim() || "sync";
    if (action !== "sync" && action !== "pull" && action !== "status") {
      return { output: "Usage: /memory-sync [pull|status]" };
    }
    const res = await orchestrator.syncMemory(orchestrator.rootAgentId, action);
    return { output: `Memory sync: ${res.status}${res.commit ? ` (${res.commit})` : ""}. ${res.detail ?? ""}`.trim() };
  }
  if (line === "/memory" || line.startsWith("/memory ")) {
    const sub = line.slice(7).trim() || "all";
    const out: string[] = [];
    if (sub === "all" || sub === "instructions") {
      out.push("=== Instructions ===", orchestrator.memory.readInstructions().trim() || "(empty)");
    }
    if (sub === "all" || sub === "notes") {
      const notes = orchestrator.memory.listUserNotes();
      out.push(
        "\n=== User Notes Index ===",
        notes.length ? notes.map((n) => `- ${n.slug}: ${n.summary}`).join("\n") : "(none)"
      );
    }
    if (sub === "all" || sub === "knowledge") {
      const kb = orchestrator.memory.listKnowledgeEntries();
      out.push(
        "\n=== Knowledge Index ===",
        kb.length ? kb.map((k) => `- ${k.slug}: ${k.summary}`).join("\n") : "(none)"
      );
    }
    if (sub === "all" || sub === "tasks") {
      const tasks = orchestrator.memory.listTaskProgressEntries();
      out.push(
        "\n=== Task Progress Index ===",
        tasks.length ? tasks.map((t) => `- ${t.slug}: ${t.summary}`).join("\n") : "(none)"
      );
    }
    if (sub === "past") {
      const past = orchestrator.store.listRecentDeliveredOutbox(10);
      out.push(
        "=== Recent Delivered Outbox Messages ===",
        past.length
          ? past.map((m) => `- [${m.createdAt}] (${m.level}) ${m.title}: ${m.body.slice(0, 120)}`).join("\n")
          : "(none)"
      );
    }
    return { output: out.join("\n") };
  }
  if (line === "/dream" || line.startsWith("/dream ")) {
    const focus = line.slice(6).trim() || undefined;
    const res = await orchestrator.triggerDream("root", focus);
    return {
      output: res.ok ? `Dreaming started (agent ${res.dreamerAgentId}).` : `Error: ${res.error}`
    };
  }
  if (line === "/ledger" || line.startsWith("/ledger ")) {
    const limit = Number(line.slice(7).trim()) || 10;
    const rows = orchestrator.queryExperiments({ limit });
    if (rows.length === 0) return { output: "(no experiment records)" };
    return {
      output: rows
        .map(
          (r) =>
            `- [${r.timestamp}] ${r.id} (${r.agentId}) verified=${r.verified} | ${r.hypothesis} | metrics=${JSON.stringify(r.metrics)}`
        )
        .join("\n")
    };
  }
  const billingMatch = line.match(/^\/(?:billing|cost|usage)(?:\s+(.*))?$/);
  if (billingMatch) {
    const argsStr = (billingMatch[1] ?? "").trim();
    const parts = argsStr ? argsStr.split(/\s+/) : [];
    const sub = (parts[0] ?? "today").toLowerCase();
    const arg2 = parts[1];

    if (sub === "sync") {
      const res = await orchestrator.billing.syncAll();
      return {
        output:
          `Billing sync complete: imported ${res.totalImported} new record(s) ` +
          `(${res.sessionImported} from ${res.scannedFiles} session file(s), ${res.piSuiteImported} from pi-agent-suite subagents).`
      };
    }
    if (sub === "today" || sub === "daily") {
      if (arg2 && !/^\d{4}-\d{2}-\d{2}$/.test(arg2)) {
        return { output: `Invalid date '${arg2}'. Expected format: YYYY-MM-DD.` };
      }
      return { output: orchestrator.billing.formatDaily(arg2) };
    }
    if (sub === "month" || sub === "monthly") {
      if (arg2 && !/^\d{4}-\d{2}$/.test(arg2)) {
        return { output: `Invalid month '${arg2}'. Expected format: YYYY-MM.` };
      }
      return { output: orchestrator.billing.formatMonthly(arg2) };
    }
    if (sub === "agents" || sub === "agent") {
      const scopeRaw = (arg2 ?? "today").toLowerCase();
      if (scopeRaw !== "today" && scopeRaw !== "month" && scopeRaw !== "all") {
        return { output: `Invalid scope '${arg2}'. Use: today, month, or all.` };
      }
      return { output: orchestrator.billing.formatAgents(scopeRaw) };
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(sub)) {
      return { output: orchestrator.billing.formatDaily(sub) };
    }
    if (/^\d{4}-\d{2}$/.test(sub)) {
      return { output: orchestrator.billing.formatMonthly(sub) };
    }
    return {
      output:
        `Unknown /billing subcommand '${sub}'. Usage:\n` +
        `  /billing [today|daily [YYYY-MM-DD]]\n` +
        `  /billing month [YYYY-MM] | monthly\n` +
        `  /billing agents [today|month|all]\n` +
        `  /billing sync`
    };
  }

  return { output: `Unknown command: ${line}. Type /help for available commands.` };
}
