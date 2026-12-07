#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { AgentNode, OutboxMessage } from "../core/model.js";
import { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { PiSessionAdapterFactory } from "../runtime/pi-adapter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BLUEPRINTS_DIR = path.resolve(__dirname, "../../blueprints");
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".pi-superagent");

function parseCliArgs(argv: string[]): { stateDir: string; blueprintsDir: string; simImage?: string } {
  let stateDir = process.env.PI_SUPERAGENT_STATE_DIR ?? DEFAULT_STATE_DIR;
  let blueprintsDir = process.env.PI_SUPERAGENT_BLUEPRINTS_DIR ?? DEFAULT_BLUEPRINTS_DIR;
  let simImage = process.env.PI_SUPERAGENT_SIM_IMAGE;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = path.resolve(argv[++i]);
    } else if (arg === "--blueprints-dir" && argv[i + 1]) {
      blueprintsDir = path.resolve(argv[++i]);
    } else if (arg === "--sim-image" && argv[i + 1]) {
      simImage = argv[++i];
    }
  }
  return { stateDir, blueprintsDir, simImage };
}

function renderTree(agents: AgentNode[]): string {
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
        lines.push(`${indent}${isLast ? "   " : "│  "}   ↳ [${node.lastReport.kind}] ${node.lastReport.summary.slice(0, 120)}`);
      }
      visit(node.id, indent + (parentId === null ? "  " : isLast ? "   " : "│  "));
    });
  };
  visit(null, "");
  return lines.join("\n");
}

function formatOutbox(msg: OutboxMessage): string {
  const tag = msg.level.toUpperCase();
  return `\n[${tag}] ${msg.title} (${msg.agentId})\n${msg.body}\n`;
}

function printHelp(): void {
  console.log(`
Commands:
  <message>                       Send jumping instruction to Root SuperAgent
  @<agent_id> <message>           Steer a specific active agent directly
  /tree                           Show live dynamic SuperAgent / Subagent tree
  /leases                         Show active path scope leases across workspaces
  /blueprints [reload]            List dynamically registered blueprints (or hot-reload from disk)
  /approvals                      List pending deferred human approvals
  /approve <id> [note]            Approve a pending deferred action and resume the agent
  /reject <id> [note]             Reject a pending deferred action
  /pause <agent_id> [reason]      Pause an active agent (preemption)
  /resume <agent_id> [note]       Resume a paused agent
  /stop <agent_id> [reason]       Stop an agent and cascade-stop its subtree
  /policy [new instructions]      View or broadcast a global policy update to all active agents
  /sim [docker_image]             View or set default CPU simulation Docker image
  /ledger [limit]                 View recent kernel simulation/optimization experiments
  /memory [section]               Inspect memory (instructions|notes|knowledge|tasks|past)
  /dream [focus]                  Trigger background Dreaming memory curation & synthesis
  /help                           Show this help
  /exit                           Gracefully shut down
`);
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  let rl: readline.Interface | undefined;

  const printAsync = (text: string) => {
    if (rl) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
      process.stdout.write(`${text}\n`);
      rl.prompt(true);
    } else {
      console.log(text);
    }
  };

  const orchestrator = new SuperAgentOrchestrator(
    {
      stateDir: opts.stateDir,
      blueprintsDir: opts.blueprintsDir,
      defaultSimImage: opts.simImage,
      onOutbox: (msg) => printAsync(formatOutbox(msg)),
      onAgentToolActivity: (agentId, toolName, phase) => {
        if (phase === "start") {
          printAsync(`  · [${agentId}] calling tool: ${toolName}`);
        }
      }
    },
    new PiSessionAdapterFactory()
  );

  await orchestrator.start();

  console.log(`pi-superagent started (stateDir=${opts.stateDir}, blueprints=${opts.blueprintsDir})`);
  if (orchestrator.getDefaultSimImage()) {
    console.log(`Default CPU simulation Docker image: ${orchestrator.getDefaultSimImage()}`);
  }
  console.log("Type any instruction, @agent_id <msg> to steer, or /help for commands.\n");

  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "superagent> "
  });

  rl.prompt();

  rl.on("line", async (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      rl?.prompt();
      return;
    }

    try {
      if (line === "/exit" || line === "/quit") {
        console.log("Shutting down pi-superagent...");
        await orchestrator.stop();
        rl?.close();
        process.exit(0);
      } else if (line === "/help") {
        printHelp();
      } else if (line === "/tree") {
        console.log(renderTree(orchestrator.listAgents("human")));
      } else if (line === "/leases") {
        const leases = orchestrator.store.listActiveScopeLeases();
        if (leases.length === 0) {
          console.log("(no active scope leases)");
        } else {
          for (const l of leases) {
            console.log(`- ${l.id} | agent=${l.agentId} | mode=${l.mode} | repo=${l.repoRoot} | patterns=${l.patterns.join(", ")}`);
          }
        }
      } else if (line === "/blueprints" || line === "/blueprints reload") {
        if (line.endsWith("reload")) {
          const loaded = orchestrator.registry.reloadFromDir();
          console.log(`Reloaded ${loaded.length} blueprint(s) from disk.`);
        }
        const bps = orchestrator.listBlueprints();
        for (const b of bps) {
          console.log(
            `- ${b.id} (v${b.version}, ${b.source}, lifecycle=${b.defaultLifecycle}, super=${b.capabilities.canSpawnSuper}, sub=${b.capabilities.canSpawnSub}): ${b.description}`
          );
        }
      } else if (line === "/approvals") {
        const pending = orchestrator.store.listApprovals("pending");
        if (pending.length === 0) {
          console.log("(no pending approvals)");
        } else {
          for (const a of pending) {
            console.log(`- ${a.id} | agent=${a.agentId} | action=${a.action} | reason=${a.reason}`);
          }
        }
      } else if (line.startsWith("/approve ") || line.startsWith("/reject ")) {
        const isApprove = line.startsWith("/approve ");
        const rest = line.slice(isApprove ? 9 : 8).trim();
        const [id, ...noteParts] = rest.split(/\s+/);
        const res = await orchestrator.resolveApproval(id, isApprove, noteParts.join(" ") || undefined);
        console.log(res.ok ? `Approval ${id} ${isApprove ? "approved" : "rejected"}.` : `Error: ${res.error}`);
      } else if (line.startsWith("/pause ")) {
        const [id, ...reasonParts] = line.slice(7).trim().split(/\s+/);
        const res = await orchestrator.pauseAgent("human", id, reasonParts.join(" ") || "Paused by human");
        console.log(res.ok ? `Paused ${id}.` : `Error: ${res.error}`);
      } else if (line.startsWith("/resume ")) {
        const [id, ...noteParts] = line.slice(8).trim().split(/\s+/);
        const res = await orchestrator.resumeAgent("human", id, noteParts.join(" ") || undefined);
        console.log(res.ok ? `Resumed ${id}.` : `Error: ${res.error}`);
      } else if (line.startsWith("/stop ")) {
        const [id, ...reasonParts] = line.slice(6).trim().split(/\s+/);
        const res = await orchestrator.stopAgent("human", id, reasonParts.join(" ") || "Stopped by human");
        console.log(res.ok ? `Stopped subtree: ${res.stoppedIds?.join(", ")}` : `Error: ${res.error}`);
      } else if (line === "/policy" || line.startsWith("/policy ")) {
        const text = line.slice(7).trim();
        if (!text) {
          const doc = orchestrator.store.getLatestPolicy();
          console.log(`Policy v${doc.version} (${doc.updatedAt}):\n${doc.instructions || "(empty)"}`);
        } else {
          const res = await orchestrator.updatePolicy("human", text);
          console.log(`Policy updated to v${res.version}, broadcast to ${res.notifiedAgents} active agent(s).`);
        }
      } else if (line === "/sim" || line.startsWith("/sim ")) {
        const image = line.slice(4).trim();
        if (!image) {
          console.log(`Default CPU sim Docker image: ${orchestrator.getDefaultSimImage() ?? "(not set)"}`);
        } else {
          orchestrator.setDefaultSimImage(image);
          console.log(`Default CPU sim Docker image set to: ${image}`);
        }
      } else if (line === "/ledger" || line.startsWith("/ledger ")) {
        const limit = Number(line.slice(7).trim()) || 10;
        const rows = orchestrator.queryExperiments({ limit });
        if (rows.length === 0) {
          console.log("(no experiment records)");
        } else {
          for (const r of rows) {
            console.log(
              `- [${r.timestamp}] ${r.id} (${r.agentId}) verified=${r.verified} | ${r.hypothesis} | metrics=${JSON.stringify(r.metrics)}`
            );
          }
        }
      } else if (line === "/memory" || line.startsWith("/memory ")) {
        const sub = line.slice(7).trim() || "all";
        if (sub === "all" || sub === "instructions") {
          console.log("=== Instructions ===");
          console.log(orchestrator.memory.readInstructions().trim() || "(empty)");
        }
        if (sub === "all" || sub === "notes") {
          const notes = orchestrator.memory.listUserNotes();
          console.log("\n=== User Notes Index ===");
          console.log(notes.length ? notes.map((n) => `- ${n.slug}: ${n.summary}`).join("\n") : "(none)");
        }
        if (sub === "all" || sub === "knowledge") {
          const kb = orchestrator.memory.listKnowledgeEntries();
          console.log("\n=== Knowledge Index ===");
          console.log(kb.length ? kb.map((k) => `- ${k.slug}: ${k.summary}`).join("\n") : "(none)");
        }
        if (sub === "all" || sub === "tasks") {
          const tasks = orchestrator.memory.listTaskProgressEntries();
          console.log("\n=== Task Progress Index ===");
          console.log(tasks.length ? tasks.map((t) => `- ${t.slug}: ${t.summary}`).join("\n") : "(none)");
        }
        if (sub === "past") {
          const past = orchestrator.store.listRecentDeliveredOutbox(10);
          console.log("=== Recent Delivered Outbox Messages ===");
          console.log(
            past.length
              ? past.map((m) => `- [${m.createdAt}] (${m.level}) ${m.title}: ${m.body.slice(0, 120)}`).join("\n")
              : "(none)"
          );
        }
      } else if (line === "/dream" || line.startsWith("/dream ")) {
        const focus = line.slice(6).trim() || undefined;
        const res = await orchestrator.triggerDream("root", focus);
        console.log(
          res.ok ? `Dreaming started (agent ${res.dreamerAgentId}).` : `Error: ${res.error}`
        );
      } else {
        const routed = await orchestrator.handleHumanInput(line);
        console.log(`→ queued to [${routed.routedTo}] (event ${routed.eventId})`);
      }
    } catch (err) {
      console.error("Error:", err instanceof Error ? err.message : String(err));
    }

    rl?.prompt();
  });

  process.on("SIGINT", async () => {
    console.log("\nShutting down pi-superagent...");
    await orchestrator.stop();
    process.exit(0);
  });
}

void main();
