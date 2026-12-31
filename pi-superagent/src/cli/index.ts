#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { OutboxMessage } from "../core/model.js";
import { assertClaudeEnvironmentAllowed } from "../core/claude-guard.js";
import { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { readMemorySyncConfig } from "../memory/git-sync.js";
import { PiSessionAdapterFactory } from "../runtime/pi-adapter.js";
import type { AgentTraceEvent, SessionAdapterFactory } from "../runtime/session-adapter.js";
import { executeSlashCommand, type CommandContext } from "./commands.js";
import { createPiModelService, type ModelService } from "./model-service.js";
import { restoreSessionSnapshot, saveSessionSnapshot, type SerializedTranscriptEntry, type TuiReloadSnapshot } from "./reload-state.js";
import { DEFAULT_SESSION_ID, formatSessions, SessionManager, type SessionLease, type SessionSelection } from "./session-manager.js";
import { createSuperAgentTui, type SuperAgentTuiController } from "./tui.js";

const ENTRY_POINT = fileURLToPath(import.meta.url);
const DEFAULT_BLUEPRINTS_DIR = path.resolve(path.dirname(ENTRY_POINT), "../../blueprints");
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".pi-superagent");

export function parseCliArgs(argv: string[]) {
  let baseDir = process.env.PI_SUPERAGENT_STATE_DIR ?? DEFAULT_STATE_DIR;
  let blueprintsDir = process.env.PI_SUPERAGENT_BLUEPRINTS_DIR ?? DEFAULT_BLUEPRINTS_DIR;
  let simImage = process.env.PI_SUPERAGENT_SIM_IMAGE;
  let plain = false;
  let selection: SessionSelection | undefined;
  let handoffToken: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const optionalValue = () => argv[i + 1] && !argv[i + 1].startsWith("-") ? argv[++i] : undefined;
    const value = () => {
      const next = optionalValue();
      if (next === undefined) throw new Error(`${arg} requires a value.`);
      return next;
    };
    const choose = (next: SessionSelection) => {
      if (selection) throw new Error("Use only one of --session, --new, --resume or --list-sessions.");
      return next;
    };
    switch (arg) {
      case "--state-dir": baseDir = value(); break;
      case "--blueprints-dir": blueprintsDir = value(); break;
      case "--sim-image": simImage = value(); break;
      case "--plain": plain = true; break;
      case "--session": case "-s": selection = choose({ mode: "open", id: value() }); break;
      case "--new": selection = choose({ mode: "new", id: optionalValue() }); break;
      case "--resume": case "-r": selection = choose({ mode: "resume", id: optionalValue() }); break;
      case "--list-sessions": case "-l": selection = choose({ mode: "list" }); break;
      case "--internal-session-handoff": handoffToken = value(); break;
      default: throw new Error(`Unknown argument '${arg}'.`);
    }
  }
  const selected: SessionSelection = selection ?? { mode: "auto" };
  if (handoffToken && (selected.mode !== "resume" || !selected.id)) throw new Error("Invalid session reload arguments.");
  return { baseDir: path.resolve(baseDir), blueprintsDir: path.resolve(blueprintsDir), simImage, plain, selection: selected, handoffToken };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createPlainCli(
  orchestrator: SuperAgentOrchestrator,
  ctx: CommandContext & { modelService: ModelService },
  lease: SessionLease,
  prepareRelaunch: (target?: string) => () => never,
  onShutdown: (relaunch?: () => never) => Promise<void>
) {
  const restored = restoreSessionSnapshot(orchestrator.store, lease.snapshotPath);
  let activeWindow = restored?.activeWindow ?? "global";
  if (activeWindow !== "global" && !orchestrator.store.getAgent(activeWindow)) activeWindow = "global";
  const windows = restored?.windows ?? {};
  const append = (id: string, entry: SerializedTranscriptEntry) => {
    const entries = windows[id] ??= [];
    entries.push(entry);
    if (entries.length > 500) entries.shift();
  };

  console.log(`pi-superagent [session:${lease.sessionId}] started (model=${ctx.modelService.getActiveModel().spec}, stateDir=${lease.stateDir}, blueprints=${ctx.blueprintsDir})`);
  if (orchestrator.getDefaultSimImage()) console.log(`Default CPU simulation Docker image: ${orchestrator.getDefaultSimImage()}`);
  console.log("Type any instruction, @agent_id <msg> to steer, or /help for commands.\n");
  if (restored) console.log(`↻ Restored [session:${lease.sessionId}] (window=${activeWindow})`);

  const prompt = () => activeWindow === "global" ? "superagent> " : `superagent[${activeWindow}]> `;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: prompt() });
  let stopping = false;
  const shutdown = async (relaunch?: () => never) => {
    if (stopping) return;
    stopping = true;
    rl.close();
    await onShutdown(relaunch);
  };
  rl.on("SIGINT", () => void shutdown());

  async function readInput() {
    rl.prompt();
    for await (const rawLine of rl) {
      if (stopping) break;
      const line = rawLine.trim();
      try {
        if (line.startsWith("/")) {
          ctx.activeWindow = activeWindow;
          const res = await executeSlashCommand(orchestrator, line, ctx);
          if (res.output) console.log(res.output);
          if (res.action === "exit") return await shutdown();
          if (res.action === "reload") return await shutdown(prepareRelaunch());
          if (typeof res.action === "object" && res.action.type === "resume") {
            return await shutdown(prepareRelaunch(res.action.sessionId));
          }
          if (typeof res.action === "object" && res.action.type === "focus") {
            activeWindow = res.action.target;
            rl.setPrompt(prompt());
          }
          if (res.action === "clear") console.clear();
        } else if (line) {
          if (activeWindow !== "global" && !line.startsWith("@")) {
            const res = await orchestrator.sendHumanMessage(activeWindow, line);
            console.log(res.ok ? `→ queued to [${res.routedTo}] (event ${res.eventId})` : `Error: ${res.error}`);
          } else {
            const routed = await orchestrator.handleHumanInput(line);
            console.log(`→ queued to [${routed.routedTo}] (event ${routed.eventId})`);
          }
        }
      } catch (error) {
        console.error(`Error: ${errorMessage(error)}`);
      }
      if (!stopping) rl.prompt();
    }
    return await shutdown();
  }

  const onTrace = (event: AgentTraceEvent) => {
    if (event.kind === "prompt") {
      const entry = { kind: "prompt", agentId: event.agentId, source: event.source, text: event.text } as const;
      append(event.agentId, entry);
      if (event.agentId === orchestrator.rootAgentId) append("global", entry);
    } else if (event.kind === "assistant_text") {
      append(event.agentId, { kind: "assistant", agentId: event.agentId, text: event.text });
    } else if (event.kind === "thinking") {
      append(event.agentId, { kind: "thinking", agentId: event.agentId, text: event.text });
    } else if (event.kind === "error") {
      append(event.agentId, { kind: "error", agentId: event.agentId, message: event.message });
    }
  };
  if (!windows[orchestrator.rootAgentId]) {
    for (const event of orchestrator.getAgentTrace(orchestrator.rootAgentId)) onTrace(event);
  }

  return {
    readInput,
    shutdown,
    onOutbox(msg: OutboxMessage) {
      console.log(`\n[${msg.level.toUpperCase()}] ${msg.title} (${msg.agentId})\n${msg.body}\n`);
      const { level, title, agentId, body } = msg;
      append("global", { kind: "outbox", level, title, agentId, body });
    },
    onTrace,
    snapshot(): TuiReloadSnapshot {
      return { ...restored, version: 1, savedAt: new Date().toISOString(), activeWindow,
        toolsExpanded: restored?.toolsExpanded ?? false, unreadCounts: restored?.unreadCounts ?? {}, windows };
    }
  };
}

export async function runCli(
  argv: string[],
  dependencies: { adapterFactory?: SessionAdapterFactory; createModelService?: typeof createPiModelService } = {}
): Promise<void> {
  assertClaudeEnvironmentAllowed();
  const opts = parseCliArgs(argv);
  const manager = new SessionManager(opts.baseDir);
  const lease = manager.select(opts.selection, opts.handoffToken);
  if (!lease) {
    console.log(formatSessions(manager.list()));
    return;
  }

  const owned = new Set([lease]);
  const release = (session: SessionLease) => {
    manager.release(session);
    owned.delete(session);
  };
  process.once("exit", () => {
    for (const session of owned) {
      try { release(session); } catch (error) { console.error(`Could not release ${session.sessionId}: ${errorMessage(error)}`); }
    }
  });

  // Reserve the target before shutting down. execve retains its PID, so a reload
  // has no gap in lock ownership and does not repeat --new or automatic allocation.
  const prepareRelaunch = (target?: string): (() => never) => {
    const execve = process.execve;
    if (!execve) throw new Error("Session reload requires process.execve on this platform.");
    const next = target ? manager.acquire(target, "resume") : lease;
    owned.add(next);
    return () => {
      if (next !== lease) release(lease);
      const args = [process.execPath, ...process.execArgv, process.argv[1], "--state-dir", opts.baseDir,
        "--blueprints-dir", opts.blueprintsDir, "--resume", next.sessionId, "--internal-session-handoff", next.token];
      if (opts.plain) args.push("--plain");
      if (opts.simImage) args.push("--sim-image", opts.simImage);
      execve(args[0], args, process.env);
      throw new Error("Could not reload the session.");
    };
  };

  let tui: SuperAgentTuiController | undefined;
  let plain: ReturnType<typeof createPlainCli> | undefined;
  const memorySync = await readMemorySyncConfig(lease.stateDir).catch((error: unknown) => {
    console.error(`Memory sync disabled: ${errorMessage(error)}`);
    return undefined;
  });
  const orchestrator = new SuperAgentOrchestrator({
    stateDir: lease.stateDir,
    memorySync,
    dbPath: lease.dbPath,
    blueprintsDir: opts.blueprintsDir,
    writableBlueprintsDir: path.join(lease.stateDir, "blueprint-overrides"),
    importPiSuiteUsage: lease.sessionId === DEFAULT_SESSION_ID && opts.baseDir === DEFAULT_STATE_DIR,
    defaultSimImage: opts.simImage,
    onOutbox: (msg) => (tui ?? plain)?.onOutbox(msg),
    onAgentTextDelta: (id, delta) => tui?.onAgentTextDelta(id, delta),
    onAgentThinkingDelta: (id, delta) => tui?.onAgentThinkingDelta(id, delta),
    onAgentAssistantMessage: (id, text) => tui?.onAgentAssistantMessage(id, text),
    onAgentToolActivity: (event) => {
      if (tui) tui.onAgentToolActivity(event);
      else if (event.phase === "start") console.log(`  ▶ [${event.agentId}] ${event.toolName}${event.argsSummary ? `: ${event.argsSummary}` : ""}`);
      else if (event.phase === "end" && event.isError) console.log(`  ✗ [${event.agentId}] ${event.toolName} failed${event.outputPreview ? ` — ${event.outputPreview.split(/\r?\n/)[0]}` : ""}`);
    },
    onAgentTraceEvent: (event) => {
      tui?.onAgentTraceEvent(event);
      plain?.onTrace(event);
    },
    onAgentTurnComplete: (agentId) => {
      if (agentId !== orchestrator.rootAgentId) return;
      try { persist(); } catch (error) { console.error(`Could not persist session '${lease.sessionId}': ${errorMessage(error)}`); }
    }
  }, dependencies.adapterFactory ?? new PiSessionAdapterFactory());

  const persist = () => {
    const snapshot = (tui ?? plain)?.snapshot();
    if (snapshot) saveSessionSnapshot(lease.snapshotPath, snapshot);
    manager.saveMetadata(lease, orchestrator.store.getAgent(orchestrator.rootAgentId)?.sessionFile);
  };
  const onShutdown = async (relaunch?: () => never) => {
    try {
      await orchestrator.stop(persist);
      if (relaunch) relaunch();
      release(lease);
      process.exit(0);
    } catch (error) {
      console.error(`Error closing session '${lease.sessionId}': ${errorMessage(error)}`);
      process.exit(1);
    }
  };
  let shutdownRequested = false;
  const shutdown = () => {
    const ui = tui ?? plain;
    if (ui) void ui.shutdown();
    else shutdownRequested = true;
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await orchestrator.start(async () => {
      const modelService = await (dependencies.createModelService ?? createPiModelService)(orchestrator, process.cwd());
      manager.saveMetadata(lease, orchestrator.store.getAgent(orchestrator.rootAgentId)?.sessionFile);
      const uiOptions = { stateDir: lease.stateDir, blueprintsDir: opts.blueprintsDir, modelService,
        sessions: { manager, sessionId: lease.sessionId } };
      if (!opts.plain && process.stdin.isTTY && process.stdout.isTTY) {
        tui = createSuperAgentTui(orchestrator, { ...uiOptions, snapshotPath: lease.snapshotPath, prepareRelaunch, onShutdown });
        await tui.start();
      } else {
        plain = createPlainCli(orchestrator, uiOptions, lease, prepareRelaunch, onShutdown);
      }
    });
  } catch (error) {
    await orchestrator.stop().finally(() => release(lease));
    throw error;
  }
  if (shutdownRequested) await (tui ?? plain)?.shutdown();
  else await plain?.readInput();
}

if (process.argv[1] && path.resolve(process.argv[1]) === ENTRY_POINT) {
  void runCli(process.argv.slice(2)).catch((error) => {
    console.error(`Error: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
