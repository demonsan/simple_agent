import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentNode,
  ApprovalRequest,
  Blueprint,
  InboxEvent,
  OutboxMessage,
  PolicyDoc,
  PersistedScopeLease,
  ScopeLease,
  ScopeLeaseFence,
  TimerRecord
} from "../core/model.js";
import { ACTIVE_AGENT_STATUSES, DEFAULT_SCOPE_LEASE_TTL_MS, isAgentActive } from "../core/model.js";
import type { ProgressClass, ProgressObservation } from "../core/progress-fuse.js";
import type { ResumeCondition, ResumeWait } from "../core/resume-conditions.js";
import { nowIso } from "../core/ids.js";

export interface UsageRecord {
  id: string;
  dedupeKey: string;
  timestamp: string;
  /** YYYY-MM-DD (UTC) */
  day: string;
  /** YYYY-MM (UTC) */
  month: string;
  agentId: string;
  agentName: string;
  parentId: string | null;
  rootId: string;
  /** e.g. "realtime", "session-sync", "pi-subagent" */
  source: string;
  provider: string;
  model: string;
  modelSpec: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  totalCost: number;
  sessionFile: string | null;
}

export interface UsageAggregate {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  totalCost: number;
}

export interface DailyUsageRow extends UsageAggregate {
  day: string;
}

export interface MonthlyUsageRow extends UsageAggregate {
  month: string;
}

export interface ModelUsageRow extends UsageAggregate {
  provider: string;
  model: string;
  modelSpec: string;
}

export interface AgentUsageRow extends UsageAggregate {
  agentId: string;
  agentName: string;
  source: string;
}

export interface UsageFilter {
  day?: string;
  month?: string;
  agentId?: string;
}

function toUsageAggregate(row: Record<string, unknown> | undefined): UsageAggregate {
  return {
    calls: Number(row?.calls ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cacheReadTokens: Number(row?.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row?.cache_write_tokens ?? 0),
    reasoningTokens: Number(row?.reasoning_tokens ?? 0),
    totalTokens: Number(row?.total_tokens ?? 0),
    inputCost: Number(row?.input_cost ?? 0),
    outputCost: Number(row?.output_cost ?? 0),
    cacheReadCost: Number(row?.cache_read_cost ?? 0),
    cacheWriteCost: Number(row?.cache_write_cost ?? 0),
    totalCost: Number(row?.total_cost ?? 0)
  };
}

export const INBOX_LEASE_MS = 30_000;
const INBOX_MAX_ATTEMPTS = 5;
const INBOX_BACKOFF_MS = 2_000;
const INBOX_MAX_BACKOFF_MS = 60_000;

type InboxRow = {
  data: string;
  lease_until: number | null;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number | null;
};

export type ClaimedInboxEvent = InboxEvent & { leaseUntil: number; attempts: number; maxAttempts: number };

function readInboxRow(row: InboxRow): InboxEvent & { attempts: number; maxAttempts: number } {
  return {
    ...(JSON.parse(row.data) as InboxEvent),
    leaseUntil: row.lease_until,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at
  };
}

type ResumeWaitRow = {
  id: string; agent_id: string; condition_type: ResumeCondition["type"]; condition_target: string;
  message: string; status: ResumeWait["status"]; created_at: number; fired_at: number | null;
  baseline: string | null; condition_met: number; met_turn_id: string | null;
};

function readResumeWait(row: ResumeWaitRow): ResumeWait {
  return {
    id: row.id, agentId: row.agent_id, condition: { type: row.condition_type, target: row.condition_target },
    message: row.message, status: row.status, createdAt: row.created_at, firedAt: row.fired_at,
    baseline: row.baseline, conditionMet: !!row.condition_met, metTurnId: row.met_turn_id ?? undefined
  };
}

function readScopeLease(row: { data: string; active: number; expires_at: number | null; lease_epoch: number }): PersistedScopeLease {
  return {
    ...(JSON.parse(row.data) as ScopeLease), active: !!row.active,
    expiresAt: row.expires_at, leaseEpoch: row.lease_epoch
  };
}

export class SuperAgentStore {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        root_id TEXT NOT NULL,
        status TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_id);
      CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);

      CREATE TABLE IF NOT EXISTS blueprints (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        dedupe_key TEXT,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_status_prio ON inbox(status, priority, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_dedupe ON inbox(dedupe_key) WHERE dedupe_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS timers (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        due_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timers_due ON timers(status, due_at);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, created_at);

      CREATE TABLE IF NOT EXISTS scope_leases (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        active INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_leases_active ON scope_leases(active, repo_root);
      CREATE INDEX IF NOT EXISTS idx_leases_agent ON scope_leases(agent_id);

      CREATE TABLE IF NOT EXISTS progress_observations (
        seq INTEGER PRIMARY KEY,
        agent_id TEXT NOT NULL,
        progress_class TEXT,
        fingerprint TEXT NOT NULL,
        identical_streak INTEGER NOT NULL,
        unchanged_streak INTEGER NOT NULL,
        fuse_triggered INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_progress_agent ON progress_observations(agent_id, seq DESC);

      CREATE TABLE IF NOT EXISTS resume_waits (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        condition_type TEXT NOT NULL,
        condition_target TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        fired_at INTEGER,
        baseline TEXT,
        condition_met INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_resume_pending ON resume_waits(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_resume_target ON resume_waits(condition_target, status, condition_type);

      CREATE TABLE IF NOT EXISTS policy (
        version INTEGER PRIMARY KEY,
        updated_at TEXT NOT NULL,
        instructions TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_records (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        day TEXT NOT NULL,
        month TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        parent_id TEXT,
        root_id TEXT NOT NULL,
        source TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        model_spec TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        input_cost REAL NOT NULL,
        output_cost REAL NOT NULL,
        cache_read_cost REAL NOT NULL,
        cache_write_cost REAL NOT NULL,
        total_cost REAL NOT NULL,
        session_file TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_records(day);
      CREATE INDEX IF NOT EXISTS idx_usage_month ON usage_records(month);
      CREATE INDEX IF NOT EXISTS idx_usage_agent ON usage_records(agent_id);
      CREATE INDEX IF NOT EXISTS idx_usage_model ON usage_records(model_spec);
    `);
    this.atomic(() => {
      const waitColumns = this.db.prepare("PRAGMA table_info(resume_waits)").all();
      if (!waitColumns.some((row) => row.name === "met_turn_id")) {
        this.db.exec(`
          ALTER TABLE resume_waits ADD COLUMN met_turn_id TEXT;
          DROP TRIGGER IF EXISTS mark_resume_agent_transition;
          DROP TRIGGER IF EXISTS mark_resume_agent_created;
        `);
      }
      // Latch the first matching transition so a later turn cannot change its identity.
      for (const [name, trigger, predicate] of [
        ["transition", "UPDATE OF status", "NEW.status <> OLD.status AND "],
        ["created", "INSERT", ""]
      ]) {
        this.db.exec(`
          CREATE TRIGGER IF NOT EXISTS mark_resume_agent_${name} AFTER ${trigger} ON agents
          WHEN ${predicate}NEW.status IN ('idle', 'completed', 'failed')
          BEGIN
            UPDATE resume_waits SET condition_met = 1, met_turn_id = json_extract(NEW.data, '$.inboxTurnId')
            WHERE status = 'pending' AND condition_met = 0 AND condition_target = NEW.id
              AND (condition_type = 'agent_idle' OR (condition_type = 'agent_done' AND NEW.status <> 'idle'));
          END;
        `);
      }
      const columns = new Set(this.db.prepare("PRAGMA table_info(inbox)").all().map((row) => row.name));
      for (const [name, type] of [
        ["lease_until", "INTEGER"],
        ["attempts", "INTEGER NOT NULL DEFAULT 0"],
        ["max_attempts", `INTEGER NOT NULL DEFAULT ${INBOX_MAX_ATTEMPTS}`],
        ["next_attempt_at", "INTEGER"]
      ]) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE inbox ADD COLUMN ${name} ${type}`);
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_lease ON inbox(status, lease_until)");
      const leaseColumns = new Set(this.db.prepare("PRAGMA table_info(scope_leases)").all().map((row) => row.name));
      if (!leaseColumns.has("expires_at")) {
        this.db.exec("ALTER TABLE scope_leases ADD COLUMN expires_at INTEGER");
        this.db.prepare("UPDATE scope_leases SET expires_at = ? WHERE active = 1").run(Date.now() + DEFAULT_SCOPE_LEASE_TTL_MS);
      }
      if (!leaseColumns.has("lease_epoch")) {
        this.db.exec("ALTER TABLE scope_leases ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 1");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_scope_expiry ON scope_leases(active, expires_at)");
      const maxEpoch = Number(this.db.prepare("SELECT max(lease_epoch) AS epoch FROM scope_leases").get()?.epoch ?? 0);
      this.db.prepare("INSERT OR IGNORE INTO kv (key, value) VALUES ('scope-lease-epoch', ?)").run(String(maxEpoch));
    });
  }

  atomic<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth++;
      try {
        const res = fn();
        this.txDepth--;
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        this.txDepth--;
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw err;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const res = fn();
      this.txDepth = 0;
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.txDepth = 0;
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- Agents ----

  saveAgent(node: AgentNode): void {
    const stmt = this.db.prepare(`
      INSERT INTO agents (id, parent_id, root_id, status, lifecycle, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        parent_id = excluded.parent_id,
        root_id = excluded.root_id,
        status = excluded.status,
        lifecycle = excluded.lifecycle,
        updated_at = excluded.updated_at,
        data = excluded.data
    `);
    stmt.run(
      node.id,
      node.parentId,
      node.rootId,
      node.status,
      node.lifecycle,
      node.updatedAt,
      JSON.stringify(node)
    );
  }

  getAgent(id: string): AgentNode | undefined {
    const row = this.db.prepare("SELECT data FROM agents WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as AgentNode) : undefined;
  }

  listAgents(options?: { activeOnly?: boolean; parentId?: string | null }): AgentNode[] {
    const rows = this.db.prepare("SELECT data FROM agents ORDER BY updated_at ASC").all() as Array<{
      data: string;
    }>;
    let nodes = rows.map((r) => JSON.parse(r.data) as AgentNode);
    if (options?.activeOnly) {
      nodes = nodes.filter((n) => isAgentActive(n.status));
    }
    if (options?.parentId !== undefined) {
      nodes = nodes.filter((n) => n.parentId === options.parentId);
    }
    return nodes;
  }

  /**
   * Permanently delete an agent row and its dangling runtime records:
   * scope leases, pending/processing inbox events other than reports, its approvals,
   * and active timers targeting it. Returns true if the agent row existed.
   */
  deleteAgent(agentId: string): boolean {
    return this.atomic(() => {
      const res = this.db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
      this.db.prepare("DELETE FROM scope_leases WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM approvals WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM progress_observations WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM resume_waits WHERE agent_id = ?").run(agentId);
      this.db
        .prepare(`
          DELETE FROM inbox WHERE status IN ('pending', 'processing')
            AND json_extract(data, '$.targetAgentId') = ? AND json_extract(data, '$.kind') <> 'report'
        `)
        .run(agentId);
      const timerRows = this.db
        .prepare("SELECT data FROM timers WHERE status = 'active' AND json_extract(data, '$.targetAgentId') = ?")
        .all(agentId) as Array<{ data: string }>;
      for (const row of timerRows) {
        const t = JSON.parse(row.data) as TimerRecord;
        t.status = "cancelled";
        this.saveTimer(t);
      }
      return Number(res.changes) > 0;
    });
  }

  // ---- Blueprints ----

  saveBlueprint(bp: Blueprint): void {
    this.db
      .prepare(
        `
      INSERT INTO blueprints (id, version, updated_at, data)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        updated_at = excluded.updated_at,
        data = excluded.data
    `
      )
      .run(bp.id, bp.version, bp.updatedAt, JSON.stringify(bp));
  }

  getBlueprint(id: string): Blueprint | undefined {
    const row = this.db.prepare("SELECT data FROM blueprints WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as Blueprint) : undefined;
  }

  listBlueprints(): Blueprint[] {
    const rows = this.db.prepare("SELECT data FROM blueprints ORDER BY id ASC").all() as Array<{
      data: string;
    }>;
    return rows.map((r) => JSON.parse(r.data) as Blueprint);
  }

  // ---- Inbox ----

  enqueueInbox(event: InboxEvent): boolean {
    const result = this.db.prepare(`
      INSERT INTO inbox (id, priority, status, dedupe_key, created_at, data, lease_until, attempts, max_attempts, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    `).run(
      event.id, event.priority, event.status, event.dedupeKey ?? null, event.createdAt, JSON.stringify(event),
      event.leaseUntil ?? null, event.attempts ?? 0, event.maxAttempts ?? INBOX_MAX_ATTEMPTS,
      event.nextAttemptAt ?? null
    );
    return Number(result.changes) > 0;
  }

  getInboxEvent(id: string): InboxEvent | undefined {
    const row = this.db.prepare("SELECT * FROM inbox WHERE id = ?").get(id) as InboxRow | undefined;
    return row && readInboxRow(row);
  }

  getInboxEventByDedupeKey(key: string): InboxEvent | undefined {
    const row = this.db.prepare("SELECT * FROM inbox WHERE dedupe_key = ?").get(key) as InboxRow | undefined;
    return row && readInboxRow(row);
  }

  hasUnfinishedInboxEvent(agentId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM inbox WHERE status IN ('processing', 'pending') AND json_extract(data, '$.targetAgentId') = ? LIMIT 1
    `).get(agentId) !== undefined;
  }

  countInboxWork(agentId: string): number {
    return Number(this.db.prepare(`
      SELECT count(*) AS count FROM inbox
      WHERE status IN ('pending', 'processing') AND coalesce(json_extract(data, '$.targetAgentId'), 'root') = ?
        AND json_extract(data, '$.payload.admissionCheck.kind') IS NULL
    `).get(agentId)?.count ?? 0);
  }

  /** Claim the next eligible event, prioritizing human input. The attempt number fences late writers. */
  claimNextInboxEvent(now = Date.now(), leaseMs = INBOX_LEASE_MS, busyAgentIds: string[] = [], activeAgentIds: string[] = []): ClaimedInboxEvent | undefined {
    return this.claimInboxBatch(now, leaseMs, busyAgentIds, activeAgentIds, true)?.events[0];
  }

  claimInboxBatch(now: number, leaseMs: number, busyAgentIds: string[], activeAgentIds: string[], single = false):
    { recipientId: string; events: ClaimedInboxEvent[] } | undefined {
    return this.atomic(() => {
      const rows = this.db.prepare(`
        WITH due AS (
          SELECT inbox.*, inbox.rowid AS seq, agents.status AS target_status,
            json_extract(inbox.data, '$.kind') AS kind, json_extract(inbox.data, '$.source') AS source,
            CASE WHEN (agents.status IS NULL OR agents.status NOT IN (SELECT value FROM json_each(?)))
              AND (json_extract(inbox.data, '$.kind') IN ('report', 'handback') OR
                (json_extract(inbox.data, '$.source') = 'human' AND json_extract(inbox.data, '$.kind') <> 'approval_response'))
              THEN 'root' ELSE coalesce(json_extract(inbox.data, '$.targetAgentId'), 'root') END AS recipient
          FROM inbox LEFT JOIN agents ON agents.id = coalesce(json_extract(inbox.data, '$.targetAgentId'), 'root')
          WHERE inbox.status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ), eligible AS (
          SELECT * FROM due
          WHERE recipient NOT IN (SELECT value FROM json_each(?))
            AND (kind <> 'report' OR recipient NOT IN (SELECT value FROM json_each(?)))
            AND NOT ((target_status = 'paused' OR (target_status = 'waiting_approval' AND kind <> 'approval_response'))
              AND source <> 'human' AND NOT (kind = 'steer' AND coalesce(json_extract(data, '$.payload.fromParent'), 0) = 1)
              AND target_status IS NOT NULL)
        ), first AS (
          SELECT seq, recipient FROM eligible ORDER BY CASE priority WHEN 'human' THEN 0 ELSE 1 END, created_at, seq LIMIT 1
        )
        SELECT eligible.* FROM eligible JOIN first USING (recipient)
        WHERE eligible.seq = first.seq OR (? = 0 AND recipient NOT IN (SELECT value FROM json_each(?)))
        ORDER BY eligible.seq
      `).all(JSON.stringify([...ACTIVE_AGENT_STATUSES]), now, JSON.stringify(busyAgentIds),
        JSON.stringify(activeAgentIds), +single, JSON.stringify(activeAgentIds)) as (InboxRow & { recipient: string })[];
      if (!rows.length) return undefined;
      const update = this.db.prepare(`
        UPDATE inbox SET status = 'processing', lease_until = ?, attempts = ?, next_attempt_at = NULL, data = ? WHERE id = ?
      `);
      const events = rows.map((row): ClaimedInboxEvent => {
        const ev = { ...readInboxRow(row), status: "processing" as const, leaseUntil: now + leaseMs,
          attempts: row.attempts + 1, nextAttemptAt: null };
        update.run(ev.leaseUntil, ev.attempts, JSON.stringify(ev), ev.id);
        return ev;
      });
      return { recipientId: rows[0].recipient, events };
    });
  }

  extendInboxLease(id: string, attempt: number, until: number, now = Date.now()): boolean {
    const result = this.db.prepare(`
      UPDATE inbox SET lease_until = max(lease_until, ?)
      WHERE id = ? AND status = 'processing' AND attempts = ? AND lease_until >= ?
    `).run(until, id, attempt, now);
    return Number(result.changes) > 0;
  }

  /** Release a claim that did not start any adapter operation. No runner owns this claim. */
  deferUnstartedInboxEvent(id: string, attempt: number, now = Date.now()): void {
    this.atomic(() => {
      const ev = this.getInboxEvent(id);
      if (ev?.status !== "processing" || ev.attempts !== attempt) return;
      ev.status = "pending";
      ev.attempts = attempt - 1;
      ev.nextAttemptAt = now + INBOX_BACKOFF_MS;
      this.db.prepare(`
        UPDATE inbox SET status = 'pending', attempts = ?, lease_until = NULL, next_attempt_at = ?, data = ? WHERE id = ?
      `).run(ev.attempts, ev.nextAttemptAt, JSON.stringify({ ...ev, leaseUntil: null }), id);
    });
  }

  finishInboxEvent(id: string, attempt: number, status: "done" | "failed", error?: string, now = Date.now(), deliveredToAgentId?: string): boolean {
    return this.atomic(() => {
      const ev = this.getInboxEvent(id);
      if (ev?.status !== "processing" || ev.attempts !== attempt || ev.leaseUntil == null || ev.leaseUntil < now) return false;
      ev.status = status;
      ev.processedAt = new Date(now).toISOString();
      ev.error = error;
      ev.deliveredToAgentId = deliveredToAgentId;
      ev.nextAttemptAt = null;
      this.clearInboxLease(ev);
      return true;
    });
  }

  retryInboxEvent(id: string, attempt: number, reason: string, now = Date.now()): "pending" | "failed" | undefined {
    return this.atomic(() => {
      const row = this.db.prepare(`
        SELECT * FROM inbox WHERE id = ? AND status = 'processing' AND attempts = ? AND lease_until >= ?
      `).get(id, attempt, now) as InboxRow | undefined;
      return row && this.retryInboxRow(row, reason, now);
    });
  }

  requeueExpiredInboxLeases(now = Date.now()): number {
    return this.atomic(() => {
      // NULL covers processing rows written before leases were introduced.
      const rows = this.db.prepare(`
        SELECT * FROM inbox WHERE status = 'processing' AND (lease_until IS NULL OR lease_until < ?)
      `).all(now) as InboxRow[];
      for (const row of rows) this.retryInboxRow(row, "Inbox processing lease expired", now);
      return rows.length;
    });
  }

  private retryInboxRow(row: InboxRow, reason: string, now: number): "pending" | "failed" {
    const ev = readInboxRow(row);
    // A report is durable until a recipient completes a turn, including after lease expiry.
    if (ev.kind !== "report" && ev.attempts >= ev.maxAttempts) {
      ev.status = "failed";
      ev.error = `${reason}; retry budget exhausted after ${ev.attempts} attempts`;
      ev.processedAt = new Date(now).toISOString();
      ev.nextAttemptAt = null;
    } else {
      const delay = Math.min(INBOX_MAX_BACKOFF_MS, INBOX_BACKOFF_MS * 2 ** Math.max(0, ev.attempts - 1));
      ev.status = "pending";
      ev.error = reason;
      ev.processedAt = undefined;
      ev.nextAttemptAt = now + delay;
    }
    this.clearInboxLease(ev);
    return ev.status;
  }

  expireInboxEvent(ev: InboxEvent, reason: string, now = Date.now()): void {
    ev.status = "expired";
    ev.processedAt = new Date(now).toISOString();
    ev.error = reason;
    ev.nextAttemptAt = null;
    this.clearInboxLease(ev);
  }

  expireStoppedAgentWork(agentIds: string[]): void {
    const ids = JSON.stringify(agentIds);
    this.atomic(() => {
      const rows = this.db.prepare(`
        SELECT * FROM inbox WHERE status IN ('pending', 'processing') AND (
          (json_extract(data, '$.source') = 'agent' AND coalesce(json_extract(data, '$.payload.fromAgentId'),
            CASE WHEN json_extract(data, '$.kind') = 'steer' AND json_valid(dedupe_key) THEN
              CASE WHEN json_extract(dedupe_key, '$[0]') = 'steer' THEN json_extract(dedupe_key, '$[1]') END
            END
          ) IN (SELECT value FROM json_each(?))) OR
          json_extract(data, '$.payload.waitId') IN (
            SELECT id FROM resume_waits WHERE condition_type IN ('agent_idle', 'agent_done')
              AND condition_target IN (SELECT value FROM json_each(?))
          )
        )
      `).all(ids, ids) as InboxRow[];
      for (const row of rows) this.expireInboxEvent(readInboxRow(row), "Stopped agent");
      this.db.prepare(`
        UPDATE resume_waits SET status = 'expired' WHERE status IN ('pending', 'fired')
          AND condition_type IN ('agent_idle', 'agent_done') AND condition_target IN (SELECT value FROM json_each(?))
          AND (status = 'pending' OR NOT EXISTS (
            SELECT 1 FROM inbox WHERE status = 'done' AND json_extract(data, '$.payload.waitId') = resume_waits.id
          ))
      `).run(ids);
    });
  }

  private clearInboxLease(ev: InboxEvent): void {
    ev.leaseUntil = null;
    this.db.prepare(`
      UPDATE inbox SET status = ?, lease_until = NULL, next_attempt_at = ?, data = ? WHERE id = ?
    `).run(ev.status, ev.nextAttemptAt ?? null, JSON.stringify(ev), ev.id);
  }

  // ---- Timers ----

  saveTimer(timer: TimerRecord): void {
    this.db
      .prepare(
        `
      INSERT INTO timers (id, status, due_at, data)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        due_at = excluded.due_at,
        data = excluded.data
    `
      )
      .run(timer.id, timer.status, timer.dueAt, JSON.stringify(timer));
  }

  getDueTimers(now: string): TimerRecord[] {
    const rows = this.db
      .prepare("SELECT data FROM timers WHERE status = 'active' AND due_at <= ? ORDER BY due_at ASC")
      .all(now) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TimerRecord);
  }

  listTimers(activeOnly = true): TimerRecord[] {
    const sql = activeOnly
      ? "SELECT data FROM timers WHERE status = 'active' ORDER BY due_at ASC"
      : "SELECT data FROM timers ORDER BY due_at ASC";
    const rows = this.db.prepare(sql).all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TimerRecord);
  }

  cancelTimer(id: string): boolean {
    const row = this.db.prepare("SELECT data FROM timers WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    if (!row) return false;
    const t = JSON.parse(row.data) as TimerRecord;
    t.status = "cancelled";
    this.saveTimer(t);
    return true;
  }

  // ---- Dependency waits ----

  insertResumeWait(wait: ResumeWait): void {
    this.db.prepare(`
      INSERT INTO resume_waits (id, agent_id, condition_type, condition_target, message, status, created_at, fired_at, baseline, condition_met, met_turn_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(wait.id, wait.agentId, wait.condition.type, wait.condition.target, wait.message,
      wait.status, wait.createdAt, wait.firedAt, wait.baseline, +wait.conditionMet, wait.metTurnId ?? null);
  }

  expireResumeWait(id: string): void {
    this.db.prepare("UPDATE resume_waits SET status = 'expired' WHERE id = ? AND status IN ('pending', 'fired')").run(id);
  }

  hasDeliveredTurnReport(agentId: string, sourceTurnId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM inbox WHERE status = 'done' AND json_extract(data, '$.deliveredToAgentId') = 'root'
        AND json_extract(data, '$.kind') = 'report'
        AND json_extract(data, '$.payload.kind') IN ('milestone', 'ready', 'failed', 'blocked')
        AND json_extract(data, '$.payload.fromAgentId') = ? AND json_extract(data, '$.payload.sourceTurnId') = ?
      LIMIT 1
    `).get(agentId, sourceTurnId) !== undefined;
  }

  getResumeWait(id: string): ResumeWait | undefined {
    const row = this.db.prepare("SELECT * FROM resume_waits WHERE id = ?").get(id) as ResumeWaitRow | undefined;
    return row && readResumeWait(row);
  }

  listPendingResumeWaits(): ResumeWait[] {
    const rows = this.db.prepare("SELECT * FROM resume_waits WHERE status = 'pending' ORDER BY created_at, id").all() as ResumeWaitRow[];
    return rows.map(readResumeWait);
  }

  markResumeWaitFired(id: string, now: number): boolean {
    return Number(this.db.prepare("UPDATE resume_waits SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'")
      .run(now, id).changes) > 0;
  }

  resetResumeFileBaseline(id: string): void {
    this.db.prepare("UPDATE resume_waits SET baseline = NULL WHERE id = ? AND status = 'pending' AND baseline IS NOT NULL").run(id);
  }

  // ---- Progress observations ----

  getLatestProgressObservation(agentId: string): ProgressObservation | undefined {
    const row = this.db.prepare("SELECT * FROM progress_observations WHERE agent_id = ? ORDER BY seq DESC LIMIT 1").get(agentId);
    return row && {
      fingerprint: String(row.fingerprint), identicalStreak: Number(row.identical_streak),
      unchangedStreak: Number(row.unchanged_streak), repeatFuseTriggered: !!row.fuse_triggered
    };
  }

  addProgressObservation(agentId: string, progressClass: ProgressClass | undefined, observation: ProgressObservation): void {
    this.db.prepare(`
      INSERT INTO progress_observations (agent_id, progress_class, fingerprint, identical_streak, unchanged_streak, fuse_triggered)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(agentId, progressClass ?? null, observation.fingerprint, observation.identicalStreak,
      observation.unchangedStreak, +observation.repeatFuseTriggered);
    this.db.prepare(`
      DELETE FROM progress_observations WHERE agent_id = ? AND seq < (
        SELECT seq FROM progress_observations WHERE agent_id = ? ORDER BY seq DESC LIMIT 1 OFFSET 31
      )
    `).run(agentId, agentId);
  }

  // ---- Approvals (Deferred Tool Calls) ----

  saveApproval(req: ApprovalRequest): void {
    this.db
      .prepare(
        `
      INSERT INTO approvals (id, agent_id, status, created_at, data)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        data = excluded.data
    `
      )
      .run(req.id, req.agentId, req.status, req.createdAt, JSON.stringify(req));
  }

  getApproval(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare("SELECT data FROM approvals WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as ApprovalRequest) : undefined;
  }

  listApprovals(status?: ApprovalRequest["status"]): ApprovalRequest[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT data FROM approvals WHERE status = ? ORDER BY created_at ASC")
            .all(status)
        : this.db.prepare("SELECT data FROM approvals ORDER BY created_at ASC").all()
    ) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ApprovalRequest);
  }

  // ---- Outbox ----

  enqueueOutbox(msg: OutboxMessage): void {
    this.db
      .prepare("INSERT INTO outbox (id, status, created_at, data) VALUES (?, ?, ?, ?)")
      .run(msg.id, msg.status, msg.createdAt, JSON.stringify(msg));
  }

  listPendingOutbox(): OutboxMessage[] {
    const rows = this.db
      .prepare("SELECT data FROM outbox WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as OutboxMessage);
  }

  markOutboxDelivered(id: string): void {
    const row = this.db.prepare("SELECT data FROM outbox WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    if (!row) return;
    const msg = JSON.parse(row.data) as OutboxMessage;
    msg.status = "delivered";
    msg.deliveredAt = nowIso();
    this.db
      .prepare("UPDATE outbox SET status = 'delivered', data = ? WHERE id = ?")
      .run(JSON.stringify(msg), id);
  }

  listRecentDeliveredOutbox(limit = 10): OutboxMessage[] {
    const rows = this.db
      .prepare("SELECT data FROM outbox WHERE status = 'delivered' ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as OutboxMessage).reverse();
  }

  // ---- Scope Leases ----

  /** Create a new lease, or update a current lease only with its original fence. */
  saveScopeLease(lease: ScopeLease, now = Date.now()): PersistedScopeLease | undefined {
    return this.atomic(() => {
      const { id, agentId, repoRoot, active } = lease;
      const known = this.db.prepare("SELECT active, expires_at, lease_epoch FROM scope_leases WHERE id = ?").get(id);
      if (known) {
        if (!known.active || lease.leaseEpoch !== known.lease_epoch ||
          (known.expires_at != null && Number(known.expires_at) < now)) return;
        const saved: PersistedScopeLease = {
          ...lease, leaseEpoch: Number(known.lease_epoch),
          expiresAt: lease.expiresAt === undefined ? known.expires_at as number | null : lease.expiresAt
        };
        const updated = this.db.prepare(`
          UPDATE scope_leases SET active = ?, expires_at = ?, data = ?
          WHERE id = ? AND agent_id = ? AND repo_root = ? AND lease_epoch = ?
        `).run(+active, saved.expiresAt, JSON.stringify(saved), id, agentId, repoRoot, saved.leaseEpoch);
        return updated.changes ? saved : undefined;
      }
      if (lease.leaseEpoch !== undefined) return;
      const epoch = this.db.prepare(`
        UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'scope-lease-epoch' RETURNING value
      `).get();
      const saved: PersistedScopeLease = {
        ...lease, leaseEpoch: Number(epoch!.value),
        expiresAt: lease.expiresAt === undefined ? now + DEFAULT_SCOPE_LEASE_TTL_MS : lease.expiresAt
      };
      this.db.prepare(`
        INSERT INTO scope_leases (id, agent_id, repo_root, active, data, expires_at, lease_epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, agentId, repoRoot, +active, JSON.stringify(saved), saved.expiresAt, saved.leaseEpoch);
      return saved;
    });
  }

  listActiveScopeLeases(repoRoot?: string, now = Date.now(), agentId?: string): PersistedScopeLease[] {
    const rows = this.db.prepare(`
      SELECT data, active, expires_at, lease_epoch FROM scope_leases
      WHERE active = 1 AND (expires_at IS NULL OR expires_at >= ?)
        AND (? IS NULL OR repo_root = ?) AND (? IS NULL OR agent_id = ?)
    `).all(now, repoRoot ?? null, repoRoot ?? null, agentId ?? null, agentId ?? null);
    return (rows as Parameters<typeof readScopeLease>[0][]).map(readScopeLease);
  }

  listExpiredWriteScopeLeases(agentId: string, now = Date.now()): PersistedScopeLease[] {
    const rows = this.db.prepare(`
      SELECT data, active, expires_at, lease_epoch FROM scope_leases
      WHERE agent_id = ? AND expires_at < ? AND json_extract(data, '$.mode') = 'write'
    `).all(agentId, now);
    return (rows as Parameters<typeof readScopeLease>[0][]).map(readScopeLease);
  }

  scopeLeasesAreCurrent(agentId: string, fences: readonly ScopeLeaseFence[], now = Date.now()): boolean {
    if (!fences.length) return true;
    const check = this.db.prepare(`
      SELECT 1 FROM scope_leases WHERE id = ? AND agent_id = ? AND lease_epoch = ?
        AND active = 1 AND (expires_at IS NULL OR expires_at >= ?)
    `);
    return fences.every(({ id, leaseEpoch }) => check.get(id, agentId, leaseEpoch, now) !== undefined);
  }

  renewAgentScopeLeases(agentId: string, fences: readonly ScopeLeaseFence[], now = Date.now()): boolean {
    if (!fences.length) return true;
    return this.atomic(() => {
      if (!this.scopeLeasesAreCurrent(agentId, fences, now)) return false;
      const renew = this.db.prepare(`
        UPDATE scope_leases SET expires_at = max(expires_at, ?)
        WHERE id = ? AND agent_id = ? AND lease_epoch = ? AND active = 1 AND expires_at >= ?
      `);
      for (const { id, leaseEpoch } of fences) renew.run(now + DEFAULT_SCOPE_LEASE_TTL_MS, id, agentId, leaseEpoch, now);
      return true;
    });
  }

  expireScopeLeases(now = Date.now()): number {
    return Number(this.db.prepare("UPDATE scope_leases SET active = 0 WHERE active = 1 AND expires_at < ?").run(now).changes);
  }

  /** Omit fences only for trusted lifecycle cleanup of the entire agent. */
  releaseAgentScopeLeases(agentId: string, fences?: readonly ScopeLeaseFence[], now = Date.now()): number {
    if (fences === undefined) {
      return Number(this.db.prepare("UPDATE scope_leases SET active = 0 WHERE agent_id = ? AND active = 1").run(agentId).changes);
    }
    return this.atomic(() => {
      const release = this.db.prepare(`
        UPDATE scope_leases SET active = 0 WHERE agent_id = ? AND id = ? AND lease_epoch = ?
          AND active = 1 AND (expires_at IS NULL OR expires_at >= ?)
      `);
      return fences.reduce((count, { id, leaseEpoch }) => count + Number(release.run(agentId, id, leaseEpoch, now).changes), 0);
    });
  }

  // ---- Policy ----

  getLatestPolicy(): PolicyDoc {
    const row = this.db
      .prepare("SELECT version, updated_at, instructions FROM policy ORDER BY version DESC LIMIT 1")
      .get() as { version: number; updated_at: string; instructions: string } | undefined;
    if (!row) {
      return { version: 0, instructions: "", updatedAt: nowIso() };
    }
    return {
      version: row.version,
      instructions: row.instructions,
      updatedAt: row.updated_at
    };
  }

  savePolicy(instructions: string): PolicyDoc {
    const current = this.getLatestPolicy();
    const next: PolicyDoc = {
      version: current.version + 1,
      instructions,
      updatedAt: nowIso()
    };
    this.db
      .prepare("INSERT INTO policy (version, updated_at, instructions) VALUES (?, ?, ?)")
      .run(next.version, next.updatedAt, next.instructions);
    return next;
  }

  // ---- KV ----

  getKv<T = unknown>(key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  setKv(key: string, value: unknown): void {
    this.db
      .prepare(
        `
      INSERT INTO kv (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
      )
      .run(key, JSON.stringify(value));
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  // ---- Billing / Usage Records ----

  recordUsage(record: UsageRecord): boolean {
    const res = this.db
      .prepare(
        `
      INSERT OR IGNORE INTO usage_records (
        id, dedupe_key, timestamp, day, month,
        agent_id, agent_name, parent_id, root_id, source,
        provider, model, model_spec,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
        input_cost, output_cost, cache_read_cost, cache_write_cost, total_cost,
        session_file
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        record.id,
        record.dedupeKey,
        record.timestamp,
        record.day,
        record.month,
        record.agentId,
        record.agentName,
        record.parentId,
        record.rootId,
        record.source,
        record.provider,
        record.model,
        record.modelSpec,
        record.inputTokens,
        record.outputTokens,
        record.cacheReadTokens,
        record.cacheWriteTokens,
        record.reasoningTokens,
        record.totalTokens,
        record.inputCost,
        record.outputCost,
        record.cacheReadCost,
        record.cacheWriteCost,
        record.totalCost,
        record.sessionFile
      );
    return Number(res.changes) > 0;
  }

  private buildUsageWhere(filter?: UsageFilter): { where: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.day) {
      clauses.push("day = ?");
      params.push(filter.day);
    }
    if (filter?.month) {
      clauses.push("month = ?");
      params.push(filter.month);
    }
    if (filter?.agentId) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      params
    };
  }

  getUsageSummary(filter?: UsageFilter): UsageAggregate {
    const { where, params } = this.buildUsageWhere(filter);
    const row = this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_cost), 0) AS input_cost,
        COALESCE(SUM(output_cost), 0) AS output_cost,
        COALESCE(SUM(cache_read_cost), 0) AS cache_read_cost,
        COALESCE(SUM(cache_write_cost), 0) AS cache_write_cost,
        COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_records
      ${where}
    `
      )
      .get(...params) as Record<string, unknown> | undefined;
    return toUsageAggregate(row);
  }

  listDailyUsageHistory(options?: { month?: string; limit?: number }): DailyUsageRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.month) {
      clauses.push("month = ?");
      params.push(options.month);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = options?.limit ? "LIMIT ?" : "";
    if (options?.limit) {
      params.push(options.limit);
    }
    const rows = this.db
      .prepare(
        `
      SELECT
        day,
        COUNT(*) AS calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_cost), 0) AS input_cost,
        COALESCE(SUM(output_cost), 0) AS output_cost,
        COALESCE(SUM(cache_read_cost), 0) AS cache_read_cost,
        COALESCE(SUM(cache_write_cost), 0) AS cache_write_cost,
        COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_records
      ${where}
      GROUP BY day
      ORDER BY day DESC
      ${limitSql}
    `
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      day: String(r.day),
      ...toUsageAggregate(r)
    }));
  }

  listMonthlyUsageHistory(limit = 12): MonthlyUsageRow[] {
    const rows = this.db
      .prepare(
        `
      SELECT
        month,
        COUNT(*) AS calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_cost), 0) AS input_cost,
        COALESCE(SUM(output_cost), 0) AS output_cost,
        COALESCE(SUM(cache_read_cost), 0) AS cache_read_cost,
        COALESCE(SUM(cache_write_cost), 0) AS cache_write_cost,
        COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_records
      GROUP BY month
      ORDER BY month DESC
      LIMIT ?
    `
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      month: String(r.month),
      ...toUsageAggregate(r)
    }));
  }

  listUsageByModel(filter?: UsageFilter): ModelUsageRow[] {
    const { where, params } = this.buildUsageWhere(filter);
    const rows = this.db
      .prepare(
        `
      SELECT
        provider,
        model,
        model_spec,
        COUNT(*) AS calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_cost), 0) AS input_cost,
        COALESCE(SUM(output_cost), 0) AS output_cost,
        COALESCE(SUM(cache_read_cost), 0) AS cache_read_cost,
        COALESCE(SUM(cache_write_cost), 0) AS cache_write_cost,
        COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_records
      ${where}
      GROUP BY model_spec
      ORDER BY total_cost DESC, total_tokens DESC
    `
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      provider: String(r.provider),
      model: String(r.model),
      modelSpec: String(r.model_spec),
      ...toUsageAggregate(r)
    }));
  }

  listUsageByAgent(filter?: UsageFilter): AgentUsageRow[] {
    const { where, params } = this.buildUsageWhere(filter);
    const rows = this.db
      .prepare(
        `
      SELECT
        agent_id,
        MAX(agent_name) AS agent_name,
        MAX(source) AS source,
        COUNT(*) AS calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(input_cost), 0) AS input_cost,
        COALESCE(SUM(output_cost), 0) AS output_cost,
        COALESCE(SUM(cache_read_cost), 0) AS cache_read_cost,
        COALESCE(SUM(cache_write_cost), 0) AS cache_write_cost,
        COALESCE(SUM(total_cost), 0) AS total_cost
      FROM usage_records
      ${where}
      GROUP BY agent_id
      ORDER BY total_cost DESC, total_tokens DESC
    `
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      agentId: String(r.agent_id),
      agentName: String(r.agent_name),
      source: String(r.source),
      ...toUsageAggregate(r)
    }));
  }
}
