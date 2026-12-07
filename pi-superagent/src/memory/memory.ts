import fs from "node:fs";
import path from "node:path";
import type { ExperimentRecord } from "../core/model.js";
import { makeId, nowIso, slugify } from "../core/ids.js";

/**
 * Layered Always-On Memory Store:
 * - instructions.md: global persistent user instructions
 * - knowledge/<topic>.md: curated cross-session domain & simulation knowledge
 * - agents/<agentId>/progress.md: per-agent progress checkpoint (survives compaction & restart)
 * - experiments.jsonl: append-only structured ledger of simulation/optimization runs
 */
export class MemoryStore {
  private readonly rootDir: string;
  private readonly knowledgeDir: string;
  private readonly agentsDir: string;
  private readonly instructionsFile: string;
  private readonly ledgerFile: string;

  constructor(stateDir: string) {
    this.rootDir = path.join(stateDir, "memory");
    this.knowledgeDir = path.join(this.rootDir, "knowledge");
    this.agentsDir = path.join(this.rootDir, "agents");
    this.instructionsFile = path.join(this.rootDir, "instructions.md");
    this.ledgerFile = path.join(this.rootDir, "experiments.jsonl");

    fs.mkdirSync(this.knowledgeDir, { recursive: true });
    fs.mkdirSync(this.agentsDir, { recursive: true });
    if (!fs.existsSync(this.instructionsFile)) {
      fs.writeFileSync(this.instructionsFile, "# User Instructions\n\n", "utf8");
    }
  }

  readInstructions(): string {
    return fs.existsSync(this.instructionsFile) ? fs.readFileSync(this.instructionsFile, "utf8") : "";
  }

  writeInstructions(content: string): void {
    fs.writeFileSync(this.instructionsFile, content, "utf8");
  }

  listKnowledgeTopics(): string[] {
    if (!fs.existsSync(this.knowledgeDir)) return [];
    return fs
      .readdirSync(this.knowledgeDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
  }

  readKnowledge(topic: string): string | undefined {
    const file = path.join(this.knowledgeDir, `${slugify(topic, 64)}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  writeKnowledge(topic: string, content: string): string {
    const safe = slugify(topic, 64);
    const file = path.join(this.knowledgeDir, `${safe}.md`);
    fs.writeFileSync(file, content, "utf8");
    return safe;
  }

  readAgentProgress(agentId: string): string {
    const file = path.join(this.agentsDir, agentId, "progress.md");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }

  writeAgentProgress(agentId: string, content: string): void {
    const dir = path.join(this.agentsDir, agentId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "progress.md"), content, "utf8");
  }

  appendExperiment(
    input: Omit<ExperimentRecord, "id" | "timestamp"> & { id?: string; timestamp?: string }
  ): ExperimentRecord {
    const record: ExperimentRecord = {
      id: input.id ?? makeId("exp"),
      timestamp: input.timestamp ?? nowIso(),
      agentId: input.agentId,
      workspace: input.workspace,
      commit: input.commit,
      simImage: input.simImage,
      hypothesis: input.hypothesis,
      metrics: input.metrics,
      verified: input.verified,
      notes: input.notes
    };
    fs.appendFileSync(this.ledgerFile, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  queryExperiments(options?: { agentId?: string; limit?: number; verifiedOnly?: boolean }): ExperimentRecord[] {
    if (!fs.existsSync(this.ledgerFile)) return [];
    const lines = fs
      .readFileSync(this.ledgerFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    let records = lines
      .map((l) => {
        try {
          return JSON.parse(l) as ExperimentRecord;
        } catch {
          return undefined;
        }
      })
      .filter((r): r is ExperimentRecord => r !== undefined);

    if (options?.agentId) {
      records = records.filter((r) => r.agentId === options.agentId);
    }
    if (options?.verifiedOnly) {
      records = records.filter((r) => r.verified);
    }
    records.reverse(); // newest first
    const limit = options?.limit ?? 20;
    return records.slice(0, limit);
  }
}
