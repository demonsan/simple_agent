#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { OutboxMessage } from "../core/model.js";
import { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { PiSessionAdapterFactory } from "../runtime/pi-adapter.js";
import { executeSlashCommand } from "./commands.js";
import { createSuperAgentTui, type SuperAgentTuiController } from "./tui.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BLUEPRINTS_DIR = path.resolve(__dirname, "../../blueprints");
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".pi-superagent");

function parseCliArgs(argv: string[]): {
  stateDir: string;
  blueprintsDir: string;
  simImage?: string;
  plain: boolean;
} {
  let stateDir = process.env.PI_SUPERAGENT_STATE_DIR ?? DEFAULT_STATE_DIR;
  let blueprintsDir = process.env.PI_SUPERAGENT_BLUEPRINTS_DIR ?? DEFAULT_BLUEPRINTS_DIR;
  let simImage = process.env.PI_SUPERAGENT_SIM_IMAGE;
  let plain = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = path.resolve(argv[++i]);
    } else if (arg === "--blueprints-dir" && argv[i + 1]) {
      blueprintsDir = path.resolve(argv[++i]);
    } else if (arg === "--sim-image" && argv[i + 1]) {
      simImage = argv[++i];
    } else if (arg === "--plain") {
      plain = true;
    }
  }
  return { stateDir, blueprintsDir, simImage, plain };
}

function formatOutboxPlain(msg: OutboxMessage): string {
  const tag = msg.level.toUpperCase();
  return `\n[${tag}] ${msg.title} (${msg.agentId})\n${msg.body}\n`;
}

async function runPlainCli(
  orchestrator: SuperAgentOrchestrator,
  opts: { stateDir: string; blueprintsDir: string }
): Promise<void> {
  console.log(`pi-superagent started (stateDir=${opts.stateDir}, blueprints=${opts.blueprintsDir})`);
  if (orchestrator.getDefaultSimImage()) {
    console.log(`Default CPU simulation Docker image: ${orchestrator.getDefaultSimImage()}`);
  }
  console.log("Type any instruction, @agent_id <msg> to steer, or /help for commands.\n");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "superagent> "
  });

  rl.prompt();

  rl.on("line", async (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      rl.prompt();
      return;
    }

    try {
      if (line.startsWith("/")) {
        const res = await executeSlashCommand(orchestrator, line);
        if (res.output) console.log(res.output);
        if (res.action === "exit") {
          console.log("Shutting down pi-superagent...");
          await orchestrator.stop();
          rl.close();
          process.exit(0);
        }
      } else {
        const routed = await orchestrator.handleHumanInput(line);
        console.log(`→ queued to [${routed.routedTo}] (event ${routed.eventId})`);
      }
    } catch (err) {
      console.error("Error:", err instanceof Error ? err.message : String(err));
    }

    rl.prompt();
  });

  process.on("SIGINT", async () => {
    console.log("\nShutting down pi-superagent...");
    await orchestrator.stop();
    process.exit(0);
  });
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const useTui = Boolean(!opts.plain && process.stdin.isTTY && process.stdout.isTTY);

  let tuiController: SuperAgentTuiController | undefined;

  const orchestrator = new SuperAgentOrchestrator(
    {
      stateDir: opts.stateDir,
      blueprintsDir: opts.blueprintsDir,
      defaultSimImage: opts.simImage,
      onOutbox: (msg) => {
        if (tuiController) {
          tuiController.onOutbox(msg);
        } else {
          process.stdout.write(`${formatOutboxPlain(msg)}\n`);
        }
      },
      onAgentTextDelta: (agentId, delta) => {
        tuiController?.onAgentTextDelta(agentId, delta);
      },
      onAgentToolActivity: (agentId, toolName, phase) => {
        if (tuiController) {
          tuiController.onAgentToolActivity(agentId, toolName, phase);
        } else if (phase === "start") {
          process.stdout.write(`  · [${agentId}] calling tool: ${toolName}\n`);
        }
      }
    },
    new PiSessionAdapterFactory()
  );

  await orchestrator.start();

  if (useTui) {
    tuiController = createSuperAgentTui(orchestrator, {
      stateDir: opts.stateDir,
      blueprintsDir: opts.blueprintsDir,
      onShutdown: async () => {
        await orchestrator.stop();
      }
    });
    await tuiController.start();
  } else {
    await runPlainCli(orchestrator, opts);
  }
}

void main();
