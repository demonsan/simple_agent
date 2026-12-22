import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentNode, ExperimentRecord, OutboxMessage } from "../core/model.js";
import { makeId, nowIso, slugify } from "../core/ids.js";

export type MemorySection = "instructions" | "user_notes" | "knowledge" | "progress" | "tasks";
export type MemoryReadSection = MemorySection | "past_messages";
export const DEFAULT_CONTEXT_ENVELOPE_BYTES = 8192;

type ContextOptions = { agentId: string; isOrchestrator: boolean; pastMessages?: OutboxMessage[] };
type ContextSection = { key: MemoryReadSection; heading: string; body: string };

export function computeContextDigests(sections: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(sections).map(([key, body]) => [key, createHash("sha256").update(body).digest("hex")]));
}

export function formatRecentMessages(messages: OutboxMessage[]): string {
  return messages.map((m) => `- [${m.createdAt}] (${m.level}) ${m.title}: ${m.body.replace(/\s+/g, " ").slice(0, 160)}`).join("\n");
}

function trimToBytes(value: string, budget: number): string {
  const bytes = Buffer.from(value);
  let end = Math.min(bytes.length, budget);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  const prefix = bytes.subarray(0, end).toString("utf8");
  const line = prefix.lastIndexOf("\n");
  return (line >= prefix.length * 0.75 ? prefix.slice(0, line) : prefix).trimEnd();
}

export interface MemoryIndexEntry {
  slug: string;
  summary: string;
  updatedAt: string;
}

export interface DreamLogRecord {
  id: string;
  timestamp: string;
  summary: string;
  dreamerAgentId?: string;
}

function extractOneLineSummary(content: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("---"));
  if (lines.length === 0) return "(empty)";
  // Prefer first heading or first non-empty line, stripped of markdown prefix
  const first = lines[0].replace(/^#+\s*/, "").trim();
  const second = lines[1] && lines[0].startsWith("#") ? lines[1].replace(/^[-*]\s*/, "").trim() : "";
  const combined = second && first.length < 40 ? `${first} — ${second}` : first;
  return combined.length > 140 ? `${combined.slice(0, 137)}...` : combined;
}

/**
 * Check whether an AgentNode is allowed to mutate a given memory section.
 * Anti-pollution boundary inspired by Claude Managed Agents:
 * - `instructions`: only root or agents with `canUpdatePolicy`
 * - `user_notes`: only root, agents with `canTalkHuman`/`canUpdatePolicy`, or Dreamer agents
 * - `knowledge`: any agent with tools (except strictly read-only? allowed for all active workers to share findings)
 * - `progress`: any agent (writes only to its own tasks/<agentId>.md)
 */
export function canWriteMemorySection(node: AgentNode, section: MemorySection): { ok: boolean; reason?: string } {
  const isDreamer = node.blueprintId === "memory-dreamer" || node.name.toLowerCase().includes("dreamer");
  if (section === "instructions") {
    if (node.parentId === null || node.capabilities.canUpdatePolicy) return { ok: true };
    return { ok: false, reason: "Only root or policy-authorized agents may modify global instructions.md." };
  }
  if (section === "user_notes") {
    if (node.parentId === null || node.capabilities.canTalkHuman || node.capabilities.canUpdatePolicy || isDreamer) {
      return { ok: true };
    }
    return { ok: false, reason: "Only SuperAgents with human access or the Dreamer may modify user_notes." };
  }
  if (section === "tasks") {
    return { ok: false, reason: "Use section='progress' to update your own task progress file." };
  }
  return { ok: true };
}

/**
 * Claude-style 5-Layer Always-On Memory Store:
 * 1. instructions.md          — always loaded at the start of every run
 * 2. user_notes/*.md + INDEX  — user preferences, corrections, workflow habits (index loaded, details on demand)
 * 3. knowledge/*.md  + INDEX  — curated technical / simulation / kernel knowledge (index loaded, details on demand)
 * 4. tasks/<id>.md   + INDEX  — per-agent task progress checkpoints (index loaded for orchestrators)
 * 5. past_messages            — recent Outbox messages (passed in from SQLite to prevent repetition)
 * + experiments.jsonl         — structured kernel simulation/optimization ledger
 * + dream_log.jsonl           — audit trail of background Dreaming curation runs
 */
export class MemoryStore {
  readonly rootDir: string;
  private readonly userNotesDir: string;
  private readonly knowledgeDir: string;
  private readonly tasksDir: string;
  private readonly instructionsFile: string;
  private readonly ledgerFile: string;
  private readonly dreamLogFile: string;

  constructor(stateDir: string) {
    this.rootDir = path.join(stateDir, "memory");
    this.userNotesDir = path.join(this.rootDir, "user_notes");
    this.knowledgeDir = path.join(this.rootDir, "knowledge");
    this.tasksDir = path.join(this.rootDir, "tasks");
    this.instructionsFile = path.join(this.rootDir, "instructions.md");
    this.ledgerFile = path.join(this.rootDir, "experiments.jsonl");
    this.dreamLogFile = path.join(this.rootDir, "dream_log.jsonl");

    fs.mkdirSync(this.userNotesDir, { recursive: true });
    fs.mkdirSync(this.knowledgeDir, { recursive: true });
    fs.mkdirSync(this.tasksDir, { recursive: true });
    if (!fs.existsSync(this.instructionsFile)) {
      fs.writeFileSync(this.instructionsFile, "# User Instructions\n\n", "utf8");
    }
  }

  // ---- Layer 1: User Instructions ----

  readInstructions(): string {
    return fs.existsSync(this.instructionsFile) ? fs.readFileSync(this.instructionsFile, "utf8") : "";
  }

  writeInstructions(content: string): void {
    fs.writeFileSync(this.instructionsFile, content, "utf8");
  }

  // ---- Layer 2: User Notes (with INDEX.md) ----

  listUserNotes(): MemoryIndexEntry[] {
    return this.scanDirEntries(this.userNotesDir);
  }

  readUserNote(topic: string): string | undefined {
    const file = path.join(this.userNotesDir, `${slugify(topic, 64)}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  writeUserNote(topic: string, content: string): string {
    const safe = slugify(topic, 64);
    fs.writeFileSync(path.join(this.userNotesDir, `${safe}.md`), content, "utf8");
    this.rebuildIndex(this.userNotesDir, "User Notes Index");
    return safe;
  }

  deleteUserNote(topic: string): boolean {
    const file = path.join(this.userNotesDir, `${slugify(topic, 64)}.md`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.rebuildIndex(this.userNotesDir, "User Notes Index");
    return true;
  }

  // ---- Layer 3: Knowledge Base (with INDEX.md) ----

  listKnowledgeTopics(): string[] {
    return this.scanDirEntries(this.knowledgeDir).map((e) => e.slug);
  }

  listKnowledgeEntries(): MemoryIndexEntry[] {
    return this.scanDirEntries(this.knowledgeDir);
  }

  readKnowledge(topic: string): string | undefined {
    const file = path.join(this.knowledgeDir, `${slugify(topic, 64)}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  writeKnowledge(topic: string, content: string): string {
    const safe = slugify(topic, 64);
    fs.writeFileSync(path.join(this.knowledgeDir, `${safe}.md`), content, "utf8");
    this.rebuildIndex(this.knowledgeDir, "Knowledge Index");
    return safe;
  }

  deleteKnowledge(topic: string): boolean {
    const file = path.join(this.knowledgeDir, `${slugify(topic, 64)}.md`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.rebuildIndex(this.knowledgeDir, "Knowledge Index");
    return true;
  }

  // ---- Layer 4: Task Progress (per-agent + global INDEX.md) ----

  readAgentProgress(agentId: string): string {
    const file = path.join(this.tasksDir, `${agentId}.md`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }

  writeAgentProgress(agentId: string, content: string): void {
    fs.writeFileSync(path.join(this.tasksDir, `${agentId}.md`), content, "utf8");
    this.rebuildIndex(this.tasksDir, "Task Progress Index");
  }

  listTaskProgressEntries(): MemoryIndexEntry[] {
    return this.scanDirEntries(this.tasksDir);
  }

  // ---- Context Assembly (lean overhead for prompt caching) ----

  private contextSections(options: ContextOptions): ContextSection[] {
    const index = (entries: MemoryIndexEntry[]) => entries.map((e) => `- ${e.slug}: ${e.summary}`).join("\n");
    const sections: ContextSection[] = [
      { key: "instructions", heading: "Persistent User Instructions", body: this.readInstructions().trim() },
      { key: "user_notes", heading: "User Notes Index (pull details with sa_memory_read section='user_notes')", body: index(this.listUserNotes()) },
      { key: "knowledge", heading: "Knowledge Index (pull details with sa_memory_read section='knowledge')", body: index(this.listKnowledgeEntries()) }
    ];
    if (options.isOrchestrator) {
      sections.push(
        { key: "tasks", heading: "Task Progress Index (pull details with sa_memory_read section='tasks' topic='<agentId>')", body: index(this.listTaskProgressEntries()) },
        { key: "past_messages", heading: "Recent Messages Sent to Human (do not repeat these)", body: formatRecentMessages(options.pastMessages ?? []) }
      );
    }
    sections.push({ key: "progress", heading: "Your Saved Progress Checkpoint", body: this.readAgentProgress(options.agentId).trim() });
    return sections;
  }

  computeContextDigests(options: ContextOptions): Record<string, string> {
    return this.digestSections(this.contextSections(options));
  }

  private digestSections(sections: ContextSection[]): Record<string, string> {
    return computeContextDigests(Object.fromEntries(sections.filter(({ body }) => body).map(({ key, body }) => [key, body])));
  }

  buildContextPrompt(options: ContextOptions & { previousDigests?: Record<string, string> }, previousDigests = options.previousDigests): string {
    return this.buildContextEnvelope(options, previousDigests).prompt;
  }

  buildContextEnvelope(options: ContextOptions & { omitUnchanged?: boolean }, previousDigests?: Record<string, string>): { prompt: string; digests: Record<string, string>; changed: boolean } {
    const sections = this.contextSections(options);
    const digests = this.digestSections(sections);
    let changed = false;
    const parts = sections.flatMap(({ key, heading, body }) => {
      const digest = digests[key];
      const prior = previousDigests?.[key];
      if (digest === prior && (!digest || options.omitUnchanged)) return [];
      if (digest !== prior) changed = true;
      const fixed = `## ${heading}\n`;
      if (!digest || digest === prior) {
        return [{ fixed: fixed + (digest ? `[unchanged digest:${digest.slice(0, 8)}]` : "[removed]"), body: "", pointer: "" }];
      }
      return [{ fixed, body, pointer: `[truncated; read the rest with sa_memory_read section='${key}']` }];
    });
    const bytes = Buffer.byteLength;
    const full = parts.map(({ fixed, body }) => fixed + body).join("\n\n");
    if (bytes(full) <= DEFAULT_CONTEXT_ENVELOPE_BYTES) return { prompt: full, digests, changed };

    // Reserve headers and recovery pointers before dividing preview space among changed sections.
    let remaining = DEFAULT_CONTEXT_ENVELOPE_BYTES -
      parts.reduce((total, { fixed, pointer }) => total + bytes(fixed) + bytes(pointer) + (pointer ? 1 : 0), 0) -
      Math.max(0, parts.length - 1) * 2;
    const allocations = new Map<typeof parts[number], number>();
    const growing = parts.filter(({ body }) => body).sort((a, b) => bytes(a.body) - bytes(b.body));
    for (const [i, part] of growing.entries()) {
      const allowance = Math.floor(remaining / (growing.length - i));
      const length = bytes(part.body);
      allocations.set(part, Math.min(allowance, length));
      remaining -= Math.min(allowance, length);
      if (length <= allowance) remaining += bytes(part.pointer) + 1;
    }
    const prompt = parts.map((part) => {
      const allowance = allocations.get(part) ?? 0;
      if (bytes(part.body) <= allowance) return part.fixed + part.body;
      const preview = trimToBytes(part.body, allowance);
      return part.fixed + (preview ? preview + "\n" : "") + part.pointer;
    }).join("\n\n");
    return { prompt, digests, changed };
  }

  // ---- Dreaming Support (curate, deduplicate, synthesize across sessions) ----

  buildDreamDigest(agents: AgentNode[], pastMessages: OutboxMessage[]): string {
    const notes = this.listUserNotes();
    const knowledge = this.listKnowledgeEntries();
    const tasks = this.listTaskProgressEntries();
    const recentExperiments = this.queryExperiments({ limit: 30 });
    const recentDream = this.listDreamLogs(3);

    return [
      `# Dreaming Input Digest (${nowIso()})`,
      `## Existing User Notes (${notes.length})`,
      notes.map((n) => `- ${n.slug}: ${n.summary}`).join("\n") || "(none)",
      `\n## Existing Knowledge (${knowledge.length})`,
      knowledge.map((k) => `- ${k.slug}: ${k.summary}`).join("\n") || "(none)",
      `\n## Task Progress Files (${tasks.length})`,
      tasks.map((t) => `- ${t.slug}: ${t.summary}`).join("\n") || "(none)",
      `\n## Recent Agents (${agents.length})`,
      agents
        .slice(-15)
        .map(
          (a) =>
            `- ${a.id} (${a.name}) [${a.status}] task="${a.taskSummary}" report=${a.lastReport ? `${a.lastReport.kind}: ${a.lastReport.summary.slice(0, 120)}` : "none"}`
        )
        .join("\n") || "(none)",
      `\n## Recent Simulation/Optimization Experiments (${recentExperiments.length})`,
      recentExperiments
        .map(
          (e) =>
            `- [${e.timestamp}] agent=${e.agentId} verified=${e.verified} hypothesis="${e.hypothesis}" metrics=${JSON.stringify(e.metrics)}`
        )
        .join("\n") || "(none)",
      `\n## Recent Messages Sent to Human (${pastMessages.length})`,
      pastMessages
        .slice(-10)
        .map((m) => `- [${m.level}] ${m.title}: ${m.body.replace(/\s+/g, " ").slice(0, 140)}`)
        .join("\n") || "(none)",
      `\n## Previous Dream Runs`,
      recentDream.map((d) => `- [${d.timestamp}] ${d.summary}`).join("\n") || "(never)"
    ].join("\n");
  }

  appendDreamLog(summary: string, dreamerAgentId?: string): DreamLogRecord {
    const rec: DreamLogRecord = {
      id: makeId("drm"),
      timestamp: nowIso(),
      summary,
      dreamerAgentId
    };
    fs.appendFileSync(this.dreamLogFile, `${JSON.stringify(rec)}\n`, "utf8");
    return rec;
  }

  listDreamLogs(limit = 10): DreamLogRecord[] {
    if (!fs.existsSync(this.dreamLogFile)) return [];
    const lines = fs
      .readFileSync(this.dreamLogFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const records = lines
      .map((l) => {
        try {
          return JSON.parse(l) as DreamLogRecord;
        } catch {
          return undefined;
        }
      })
      .filter((r): r is DreamLogRecord => r !== undefined);
    return records.reverse().slice(0, limit);
  }

  // ---- Experiment Ledger ----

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
    records.reverse();
    const limit = options?.limit ?? 20;
    return records.slice(0, limit);
  }

  // ---- Internal helpers ----

  private scanDirEntries(dir: string): MemoryIndexEntry[] {
    if (!fs.existsSync(dir)) return [];
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".md") && f !== "INDEX.md")
      .sort();

    return files.map((file) => {
      const fullPath = path.join(dir, file);
      const content = fs.readFileSync(fullPath, "utf8");
      const stat = fs.statSync(fullPath);
      return {
        slug: file.replace(/\.md$/, ""),
        summary: extractOneLineSummary(content),
        updatedAt: stat.mtime.toISOString()
      };
    });
  }

  private rebuildIndex(dir: string, title: string): void {
    const entries = this.scanDirEntries(dir);
    const lines = [
      `# ${title}`,
      "",
      ...entries.map((e) => `- **${e.slug}**: ${e.summary} _(updated ${e.updatedAt})_`)
    ];
    fs.writeFileSync(path.join(dir, "INDEX.md"), `${lines.join("\n")}\n`, "utf8");
  }
}
