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
  ScopeLease,
  TimerRecord
} from "../core/model.js";
import { isAgentActive } from "../core/model.js";
import { nowIso } from "../core/ids.js";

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

      CREATE TABLE IF NOT EXISTS policy (
        version INTEGER PRIMARY KEY,
        updated_at TEXT NOT NULL,
        instructions TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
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
   * scope leases, pending/processing inbox events targeting it, its approvals,
   * and active timers targeting it. Returns true if the agent row existed.
   */
  deleteAgent(agentId: string): boolean {
    return this.atomic(() => {
      const res = this.db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
      this.db.prepare("DELETE FROM scope_leases WHERE agent_id = ?").run(agentId);
      this.db.prepare("DELETE FROM approvals WHERE agent_id = ?").run(agentId);
      this.db
        .prepare(
          "DELETE FROM inbox WHERE status IN ('pending', 'processing') AND json_extract(data, '$.targetAgentId') = ?"
        )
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
    if (event.dedupeKey) {
      const existing = this.db
        .prepare("SELECT id FROM inbox WHERE dedupe_key = ?")
        .get(event.dedupeKey);
      if (existing) return false;
    }
    this.db
      .prepare(
        `
      INSERT INTO inbox (id, priority, status, dedupe_key, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        event.id,
        event.priority,
        event.status,
        event.dedupeKey ?? null,
        event.createdAt,
        JSON.stringify(event)
      );
    return true;
  }

  /**
   * Claim the next pending inbox event. Human-priority events always preempt normal events.
   */
  claimNextInboxEvent(): InboxEvent | undefined {
    return this.atomic(() => {
      const row = this.db
        .prepare(
          `
        SELECT id, data FROM inbox
        WHERE status = 'pending'
        ORDER BY CASE priority WHEN 'human' THEN 0 ELSE 1 END ASC, created_at ASC
        LIMIT 1
      `
        )
        .get() as { id: string; data: string } | undefined;
      if (!row) return undefined;
      const ev = JSON.parse(row.data) as InboxEvent;
      ev.status = "processing";
      this.db
        .prepare("UPDATE inbox SET status = 'processing', data = ? WHERE id = ?")
        .run(JSON.stringify(ev), ev.id);
      return ev;
    });
  }

  finishInboxEvent(id: string, status: "done" | "failed", error?: string): void {
    const row = this.db.prepare("SELECT data FROM inbox WHERE id = ?").get(id) as
      | { data: string }
      | undefined;
    if (!row) return;
    const ev = JSON.parse(row.data) as InboxEvent;
    ev.status = status;
    ev.processedAt = nowIso();
    if (error) ev.error = error;
    this.db
      .prepare("UPDATE inbox SET status = ?, data = ? WHERE id = ?")
      .run(status, JSON.stringify(ev), id);
  }

  requeueProcessingInboxEvents(): number {
    const rows = this.db
      .prepare("SELECT id, data FROM inbox WHERE status = 'processing'")
      .all() as Array<{ id: string; data: string }>;
    for (const row of rows) {
      const ev = JSON.parse(row.data) as InboxEvent;
      ev.status = "pending";
      this.db
        .prepare("UPDATE inbox SET status = 'pending', data = ? WHERE id = ?")
        .run(JSON.stringify(ev), row.id);
    }
    return rows.length;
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

  listApprovals(status?: "pending" | "approved" | "rejected"): ApprovalRequest[] {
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

  saveScopeLease(lease: ScopeLease): void {
    this.db
      .prepare(
        `
      INSERT INTO scope_leases (id, agent_id, repo_root, active, data)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        active = excluded.active,
        data = excluded.data
    `
      )
      .run(lease.id, lease.agentId, lease.repoRoot, lease.active ? 1 : 0, JSON.stringify(lease));
  }

  listActiveScopeLeases(repoRoot?: string): ScopeLease[] {
    const rows = (
      repoRoot
        ? this.db
            .prepare("SELECT data FROM scope_leases WHERE active = 1 AND repo_root = ?")
            .all(repoRoot)
        : this.db.prepare("SELECT data FROM scope_leases WHERE active = 1").all()
    ) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as ScopeLease);
  }

  releaseAgentScopeLeases(agentId: string): number {
    const rows = this.db
      .prepare("SELECT id, data FROM scope_leases WHERE agent_id = ? AND active = 1")
      .all(agentId) as Array<{ id: string; data: string }>;
    for (const row of rows) {
      const lease = JSON.parse(row.data) as ScopeLease;
      lease.active = false;
      this.db
        .prepare("UPDATE scope_leases SET active = 0, data = ? WHERE id = ?")
        .run(JSON.stringify(lease), row.id);
    }
    return rows.length;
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
}
