import path from "node:path";
import type { SlashCommand } from "@earendil-works/pi-tui";
import type { AgentNode } from "../core/model.js";
import type { SuperAgentOrchestrator } from "../core/orchestrator.js";

export function renderTree(agents: AgentNode[]): string {
  if (agents.length === 0) return "(no agents)";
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
  return lines.join("\n");
}

export function helpText(): string {
  return [
    "Commands (use Tab for autocomplete):",
    "  <message>                       Send instruction to focused window (or Root SuperAgent in Global Feed)",
    "  @<agent_id> <message>           Steer any specific active agent from any window",
    "  /panel                          Open Global Task Panel overlay (shortcut: Ctrl+P)",
    "  /focus <global|agent_id>        Switch active window (shortcuts: Ctrl+N / Ctrl+B / Alt+1..9)",
    "  /tree                           Show live dynamic SuperAgent / Subagent tree",
    "  /leases                         Show active path scope leases across workspaces",
    "  /blueprints [reload]            List dynamically registered blueprints (or hot-reload)",
    "  /approvals                      List pending deferred human approvals",
    "  /approve <id> [note]            Approve a pending deferred action and resume the agent",
    "  /reject <id> [note]             Reject a pending deferred action",
    "  /pause <agent_id> [reason]      Pause an active agent (preemption)",
    "  /resume <agent_id> [note]       Resume a paused agent",
    "  /stop <agent_id> [reason]       Stop an agent and cascade-stop its subtree",
    "  /policy [new instructions]      View or broadcast a global policy update to all active agents",
    "  /sim [docker_image]             View or set default CPU simulation Docker image",
    "  /memory [section]               Inspect 5-layer memory (instructions|notes|knowledge|tasks|past)",
    "  /dream [focus]                  Trigger background Dreaming memory curation & synthesis",
    "  /ledger [limit]                 View recent kernel simulation/optimization experiments",
    "  /clear                          Clear current window log buffer",
    "  /help                           Show this help",
    "  /exit                           Gracefully shut down"
  ].join("\n");
}

export function buildSlashCommands(orchestrator: SuperAgentOrchestrator): SlashCommand[] {
  const agentCompletions = (prefix: string) =>
    orchestrator
      .listAgents("human")
      .filter((a) => a.id.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.name} <${a.status}>`
      }));

  const approvalCompletions = (prefix: string) =>
    orchestrator.store
      .listApprovals("pending")
      .filter((a) => a.id.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((a) => ({
        value: a.id,
        label: a.id,
        description: `${a.agentId}: ${a.action}`
      }));

  return [
    { name: "panel", description: "Open Global Task Panel overlay (Ctrl+P)" },
    {
      name: "focus",
      description: "Switch active window to global or a specific agent",
      argumentHint: "<global|agent_id>",
      getArgumentCompletions: (prefix) => {
        const items = [
          { value: "global", label: "global", description: "Global unified feed (Root SuperAgent)" },
          ...agentCompletions("")
        ];
        return items.filter((i) => i.value.toLowerCase().startsWith(prefix.toLowerCase()));
      }
    },
    { name: "tree", description: "Show live dynamic SuperAgent / Subagent tree" },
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
      name: "resume",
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
    { name: "dream", description: "Trigger background Dreaming memory curation", argumentHint: "[focus]" },
    { name: "ledger", description: "View recent experiment ledger entries", argumentHint: "[limit]" },
    { name: "clear", description: "Clear current window output buffer" },
    { name: "help", description: "Show available commands and shortcuts" },
    { name: "exit", description: "Gracefully shut down pi-superagent" }
  ];
}

export interface CommandResult {
  output?: string;
  action?: "exit" | "open_panel" | "clear" | { type: "focus"; target: string };
}

export async function executeSlashCommand(
  orchestrator: SuperAgentOrchestrator,
  rawLine: string
): Promise<CommandResult> {
  const line = rawLine.trim();

  if (line === "/exit" || line === "/quit") {
    return { action: "exit" };
  }
  if (line === "/panel" || line === "/switch") {
    return { action: "open_panel" };
  }
  if (line === "/clear") {
    return { action: "clear" };
  }
  if (line.startsWith("/focus ")) {
    const target = line.slice(7).trim();
    if (!target) return { output: "Usage: /focus <global|agent_id>" };
    return { action: { type: "focus", target } };
  }
  if (line === "/help") {
    return { output: helpText() };
  }
  if (line === "/tree") {
    return { output: renderTree(orchestrator.listAgents("human")) };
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
    return {
      output: res.ok ? `Approval ${id} ${isApprove ? "approved" : "rejected"}.` : `Error: ${res.error}`
    };
  }
  if (line.startsWith("/pause ")) {
    const [id, ...reasonParts] = line.slice(7).trim().split(/\s+/);
    const res = await orchestrator.pauseAgent("human", id, reasonParts.join(" ") || "Paused by human");
    return { output: res.ok ? `Paused ${id}.` : `Error: ${res.error}` };
  }
  if (line.startsWith("/resume ")) {
    const [id, ...noteParts] = line.slice(8).trim().split(/\s+/);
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

  return { output: `Unknown command: ${line}. Type /help for available commands.` };
}
