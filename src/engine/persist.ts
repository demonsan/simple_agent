// SQLite persistence of every engine state (DESIGN.md §3.4). The core values are immutable and structurally
// shared, so "what changed" is a reference comparison: `persistDiff` writes exactly the entities whose object
// identity differs between two states, inside the caller's transaction.
import type { Campaign, MetricRecord } from '../core/campaigns';
import { restoreLeaseBook, type GpuLease } from '../core/gpu-leases';
import { deepFreeze } from '../core/immutable';
import { emptyIntake, type Thread } from '../core/intake';
import type { Decision, PRNode, Ticket, Trigger } from '../core/model';
import type { PolicyDocument, PolicyProposal } from '../core/policy';
import type { ProfileProposal, WorkerProfileRevision } from '../core/profiles';
import { loadLeases, saveLeaseTx } from '../store/leases';
import type { Store, Tx } from '../store/sqlite';
import type { EngineState, Receipt, ReceiptStatus, TicketExtra, TicketRecord } from './types';

type Row = Record<string, unknown>;
const j = (v: unknown): string => JSON.stringify(v);
const parse = <T>(s: unknown): T => JSON.parse(s as string) as T;
const nul = <T>(v: T | undefined | null): T | null => (v === undefined ? null : v);

export type GpuTopology = Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;

const dedupKey = (sourceId: string, externalId: string): string => JSON.stringify([sourceId, externalId]);

/**
 * Maps keyed by caller-influenced ids (profile and campaign ids, thread keys) have no prototype: an id such as
 * `constructor` or `__proto__` is an ordinary key, never an inherited property.
 */
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const has = (o: object, k: string): boolean => Object.hasOwn(o, k);

/** Reads the whole persisted state. Missing policy/profiles mean a first start (caller seeds them). */
export function loadState(store: Store, topology: GpuTopology): EngineState {
  const all = (sql: string): Row[] => store.read.prepare(sql).all() as unknown as Row[];

  // intake
  const triggers = dict<Trigger>();
  const keys = dict<string>();
  for (const r of all('SELECT * FROM triggers ORDER BY rowid')) {
    const t = deepFreeze({
      id: r.id as string,
      sourceId: r.source_id as string,
      externalId: r.external_id as string,
      primaryThread: r.primary_thread as string,
      relatedThreads: parse<{ relatedThreads: string[] }>(r.disposition_json).relatedThreads,
      human: r.human === 1,
      actor: r.actor as string,
      createdAt: r.created_at as number,
      payload: parse<unknown>(r.payload_json),
    }) as Trigger;
    triggers[t.id] = t;
    keys[dedupKey(t.sourceId, t.externalId)] = t.id;
  }
  const threads = dict<Thread>();
  for (const r of all('SELECT * FROM threads ORDER BY rowid')) {
    const t = deepFreeze({
      threadKey: r.thread_key as string,
      sourceId: r.source_id as string,
      subscriptions: parse<string[]>(r.subscriptions_json),
      context: parse<string[]>(r.context_json),
      pending: parse<string[]>(r.pending_json),
      related: parse<{ related: string[] }>(r.meta_json).related,
      evaluating: r.evaluating_json === null ? null : parse<Thread['evaluating']>(r.evaluating_json),
      expiredCount: r.expired_count as number,
      updatedAt: r.updated_at as number,
    }) as Thread;
    threads[t.threadKey] = t;
  }
  const decisions = all('SELECT * FROM decisions ORDER BY rowid').map(
    (r) =>
      deepFreeze({
        id: r.id as string,
        threadKey: r.thread_key as string,
        evalId: r.eval_id as string,
        kind: r.kind as Decision['kind'],
        triggerIds: parse<string[]>(r.trigger_ids_json),
        policyVersion: r.policy_version as string,
        reason: parse<unknown>(r.reason_json),
        dismissed: r.dismissed === 1,
        createdAt: r.created_at as number,
      }) as Decision,
  );
  const retired = kvGet<string[]>(store, 'intake.retiredEvals') ?? [];
  const intake = Object.freeze({
    ...emptyIntake(),
    triggers: Object.freeze(triggers),
    keys: Object.freeze(keys),
    threads: Object.freeze(threads),
    decisions: Object.freeze(decisions),
    retiredEvals: deepFreeze(retired),
  });

  // campaigns and metrics
  const campaigns = dict<Campaign>();
  for (const r of all('SELECT * FROM campaigns ORDER BY rowid')) campaigns[r.id as string] = deepFreeze(parse<Campaign>(r.data_json));
  const ledger = all('SELECT * FROM metric_records ORDER BY rowid').map(
    (r) =>
      deepFreeze({
        id: r.id as string,
        campaignId: nul(r.campaign_id as string | null),
        ticketId: nul(r.ticket_id as string | null),
        jobId: nul(r.job_id as string | null),
        point: r.point as string,
        repoCommits: parse<Record<string, string>>(r.repo_commits_json),
        metrics: parse<Record<string, unknown>>(r.metrics_json),
        passedAccuracy: r.passed_accuracy === null ? null : r.passed_accuracy === 1,
        isAntiPattern: r.is_anti_pattern === 1,
        note: nul(r.note as string | null),
        createdAt: r.created_at as number,
      }) as MetricRecord,
  );

  // profiles
  const profiles = dict<WorkerProfileRevision[]>();
  for (const r of all('SELECT * FROM worker_profiles ORDER BY id, revision')) {
    (profiles[r.id as string] ??= []).push(
      deepFreeze({
        id: r.id as string,
        revision: r.revision as number,
        doc: parse<WorkerProfileRevision['doc']>(r.doc_json),
        origin: r.origin as WorkerProfileRevision['origin'],
        changedBy: r.changed_by as string,
        triggerId: nul(r.trigger_id as string | null),
        createdAt: r.created_at as number,
      }) as WorkerProfileRevision,
    );
  }

  const profileProposals = all('SELECT * FROM profile_proposals ORDER BY rowid').map(
    (r) =>
      deepFreeze({
        id: r.id as string,
        profileId: r.profile_id as string,
        baseRevision: r.base_revision === null ? null : (r.base_revision as number),
        doc: parse<ProfileProposal['doc']>(r.doc_json),
        triggerId: r.trigger_id as string,
        requestText: r.request_text as string,
        state: r.state as ProfileProposal['state'],
        createdAt: r.created_at as number,
        ...(r.resolved_at === null ? {} : { resolvedAt: r.resolved_at as number }),
      }) as ProfileProposal,
  );

  // policy
  const revisions = all('SELECT doc_json FROM policy_revisions ORDER BY revision').map((r) =>
    deepFreeze(parse<PolicyDocument>(r.doc_json)),
  );
  const proposals = all('SELECT * FROM policy_proposals ORDER BY rowid').map(
    (r) =>
      deepFreeze({
        id: r.id as string,
        baseRevision: r.base_revision as number,
        classification: r.classification as PolicyProposal['classification'],
        patch: parse<unknown>(r.patch_json),
        target: parse<PolicyProposal['target']>(r.target_json),
        targetDigest: r.target_digest as string,
        diffSummary: r.diff_summary as string,
        reason: r.reason as string,
        triggerId: r.trigger_id as string,
        state: r.state as PolicyProposal['state'],
        createdAt: r.created_at as number,
        ...(r.resolved_at === null ? {} : { resolvedAt: r.resolved_at as number }),
      }) as PolicyProposal,
  );

  // tickets
  const tickets = dict<TicketRecord>();
  for (const r of all('SELECT * FROM tickets ORDER BY rowid')) {
    const data = parse<{ repos: string[]; assignments: Ticket['assignments']; extra: TicketExtra }>(r.data_json);
    const core = deepFreeze({
      id: r.id as string,
      campaignId: nul(r.campaign_id as string | null),
      title: r.title as string,
      shortName: r.short_name as string,
      workerProfileId: r.worker_profile_id as string,
      workerProfileRevision: r.worker_profile_revision as number,
      repos: data.repos,
      decisionId: r.decision_id as string,
      mandate: parse<Ticket['mandate']>(r.mandate_json),
      attention: r.attention_json === null ? null : parse<Ticket['attention']>(r.attention_json),
      ended: r.ended_json === null ? null : parse<Ticket['ended']>(r.ended_json),
      assignments: data.assignments,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
    }) as Ticket;
    tickets[core.id] = {
      core,
      workspaceDir: nul(r.workspace_dir as string | null),
      worktrees: parse<TicketRecord['worktrees']>(r.worktrees_json),
      sessionId: r.session_id as string,
      sessionFile: nul(r.session_file as string | null),
      extra: data.extra,
    };
  }

  // PR stack
  const prStack = dict<PRNode>();
  for (const r of all('SELECT * FROM pr_nodes ORDER BY rowid')) {
    prStack[r.pr_key as string] = deepFreeze({
      prKey: r.pr_key as string,
      repo: r.repo as string,
      number: r.number as number,
      ticketId: nul(r.ticket_id as string | null),
      campaignId: nul(r.campaign_id as string | null),
      headBranch: nul(r.head_branch as string | null),
      baseBranch: nul(r.base_branch as string | null),
      headSha: nul(r.head_sha as string | null),
      headChanges: parse<{ headChanges: number }>(r.meta_json).headChanges,
      state: r.state as PRNode['state'],
      ciState: r.ci_state as PRNode['ciState'],
      reviewState: r.review_state as PRNode['reviewState'],
      dependsOn: parse<string[]>(r.depends_on_json),
    }) as PRNode;
  }

  return {
    intake,
    tickets: Object.freeze(tickets),
    campaigns: deepFreeze(campaigns),
    ledger: deepFreeze(ledger),
    profiles: deepFreeze(profiles),
    profileProposals: deepFreeze(profileProposals),
    policy: deepFreeze({ revisions, proposals }),
    prStack: Object.freeze(prStack),
    leases: restoreLeaseBook(topology, loadLeases(store)),
  };
}

export function kvGet<T>(store: Store, key: string): T | undefined {
  const r = store.read.prepare('SELECT v_json FROM kv WHERE k = ?').get(key) as { v_json: string } | undefined;
  return r ? (JSON.parse(r.v_json) as T) : undefined;
}

export function kvSet(tx: Tx, key: string, value: unknown, now: number): void {
  tx.db
    .prepare(
      `INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v_json = excluded.v_json, updated_at = excluded.updated_at`,
    )
    .run(key, j(value), now);
}

export function upsertGpuTargets(tx: Tx, topology: GpuTopology, now: number): void {
  const stmt = tx.db.prepare(
    `INSERT INTO gpu_targets (id, config_json, health_json, updated_at) VALUES (?, ?, '{}', ?)
     ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
  );
  for (const [id, slots] of Object.entries(topology)) stmt.run(id, j({ slots }), now);
}

// own-property lookups only: `prev['constructor']` of a plain object is an inherited function, not an entry
const changed = <T>(prev: Readonly<Record<string, T>>, next: Readonly<Record<string, T>>): T[] =>
  Object.keys(next)
    .filter((k) => (has(prev, k) ? prev[k] : undefined) !== next[k])
    .map((k) => next[k]!);

/** Writes everything that differs between `prev` and `next` (reference comparison), in FK-safe order. */
export function persistDiff(tx: Tx, prev: EngineState, next: EngineState, now: number): void {
  const db = tx.db;
  if (prev === next) return;

  if (prev.campaigns !== next.campaigns) {
    const st = db.prepare(
      `INSERT INTO campaigns (id, name, status, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = excluded.status,
         data_json = excluded.data_json, updated_at = excluded.updated_at`,
    );
    for (const c of changed(prev.campaigns, next.campaigns)) st.run(c.id, c.name, c.status, j(c), c.createdAt, c.updatedAt);
  }

  if (prev.profiles !== next.profiles) {
    const st = db.prepare(
      `INSERT INTO worker_profiles (id, revision, doc_json, origin, changed_by, trigger_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [id, history] of Object.entries(next.profiles)) {
      const had = has(prev.profiles, id) ? prev.profiles[id]!.length : 0;
      for (const r of history.slice(had)) st.run(r.id, r.revision, j(r.doc), r.origin, r.changedBy, nul(r.triggerId), r.createdAt);
    }
  }

  if (prev.profileProposals !== next.profileProposals) {
    const st = db.prepare(
      `INSERT INTO profile_proposals (id, profile_id, base_revision, doc_json, trigger_id, request_text, state, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, resolved_at = excluded.resolved_at`,
    );
    const before = new Map(prev.profileProposals.map((p) => [p.id, p]));
    for (const p of next.profileProposals) {
      if (before.get(p.id) === p) continue;
      st.run(p.id, p.profileId, nul(p.baseRevision), j(p.doc), p.triggerId, p.requestText, p.state, p.createdAt, nul(p.resolvedAt));
    }
  }

  if (prev.policy !== next.policy) {
    const rev = db.prepare(
      `INSERT INTO policy_revisions (revision, version_hash, origin, changed_by, change_reason, doc_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of next.policy.revisions.slice(prev.policy.revisions.length)) {
      rev.run(d.revision, d.versionHash, d.origin, d.changedBy, d.changeReason, j(d), d.createdAt);
    }
    const prop = db.prepare(
      `INSERT INTO policy_proposals (id, base_revision, classification, patch_json, target_json, target_digest,
         diff_summary, reason, trigger_id, state, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, resolved_at = excluded.resolved_at`,
    );
    const before = new Map(prev.policy.proposals.map((p) => [p.id, p]));
    for (const p of next.policy.proposals) {
      if (before.get(p.id) === p) continue;
      prop.run(
        p.id, p.baseRevision, p.classification, j(p.patch), j(p.target), p.targetDigest, p.diffSummary, p.reason,
        p.triggerId, p.state, p.createdAt, nul(p.resolvedAt),
      );
    }
  }

  if (prev.intake !== next.intake) {
    const a = prev.intake;
    const b = next.intake;
    const trig = db.prepare(
      `INSERT INTO triggers (id, source_id, external_id, primary_thread, human, actor,
         created_at, payload_json, disposition_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of Object.values(b.triggers)) {
      if (a.triggers[t.id]) continue;
      trig.run(t.id, t.sourceId, t.externalId, t.primaryThread, t.human ? 1 : 0, t.actor, t.createdAt, j(t.payload), j({ relatedThreads: t.relatedThreads }));
    }
    const thr = db.prepare(
      `INSERT INTO threads (thread_key, source_id, meta_json, subscriptions_json, context_json, pending_json,
         evaluating_json, expired_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET meta_json = excluded.meta_json,
         subscriptions_json = excluded.subscriptions_json, context_json = excluded.context_json,
         pending_json = excluded.pending_json, evaluating_json = excluded.evaluating_json,
         expired_count = excluded.expired_count, updated_at = excluded.updated_at`,
    );
    for (const t of changed(a.threads, b.threads)) {
      thr.run(
        t.threadKey, t.sourceId, j({ related: t.related }), j(t.subscriptions), j(t.context), j(t.pending),
        t.evaluating ? j(t.evaluating) : null, t.expiredCount, t.updatedAt,
      );
    }
    const dec = db.prepare(
      `INSERT INTO decisions (id, thread_key, eval_id, kind, trigger_ids_json, policy_version, reason_json, dismissed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of b.decisions.slice(a.decisions.length)) {
      dec.run(d.id, d.threadKey, d.evalId, d.kind, j(d.triggerIds), d.policyVersion, j(d.reason), d.dismissed ? 1 : 0, d.createdAt);
    }
    if (a.retiredEvals !== b.retiredEvals) kvSet(tx, 'intake.retiredEvals', b.retiredEvals, now);
  }

  if (prev.tickets !== next.tickets) {
    const st = db.prepare(
      `INSERT INTO tickets (id, campaign_id, title, short_name, worker_profile_id, worker_profile_revision,
         workspace_dir, worktrees_json, session_id, session_file, decision_id, mandate_json, attention_json,
         ended_json, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET workspace_dir = excluded.workspace_dir, worktrees_json = excluded.worktrees_json,
         session_file = excluded.session_file, attention_json = excluded.attention_json,
         ended_json = excluded.ended_json, data_json = excluded.data_json, updated_at = excluded.updated_at`,
    );
    for (const r of changed(prev.tickets, next.tickets)) {
      const t = r.core;
      st.run(
        t.id, nul(t.campaignId), t.title, t.shortName, t.workerProfileId, t.workerProfileRevision, nul(r.workspaceDir),
        j(r.worktrees), r.sessionId, nul(r.sessionFile), t.decisionId, j(t.mandate),
        t.attention ? j(t.attention) : null, t.ended ? j(t.ended) : null,
        j({ repos: t.repos, assignments: t.assignments, extra: r.extra }), t.createdAt, t.updatedAt,
      );
    }
  }

  if (prev.prStack !== next.prStack) {
    const st = db.prepare(
      `INSERT INTO pr_nodes (pr_key, repo, number, ticket_id, campaign_id, head_branch, base_branch, head_sha,
         state, ci_state, review_state, depends_on_json, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pr_key) DO UPDATE SET ticket_id = excluded.ticket_id, campaign_id = excluded.campaign_id,
         head_branch = excluded.head_branch, base_branch = excluded.base_branch, head_sha = excluded.head_sha,
         state = excluded.state, ci_state = excluded.ci_state, review_state = excluded.review_state,
         depends_on_json = excluded.depends_on_json, meta_json = excluded.meta_json, updated_at = excluded.updated_at`,
    );
    for (const p of changed(prev.prStack, next.prStack)) {
      st.run(
        p.prKey, p.repo, p.number, nul(p.ticketId), nul(p.campaignId), nul(p.headBranch), nul(p.baseBranch),
        nul(p.headSha), p.state, p.ciState, p.reviewState, j(p.dependsOn), j({ headChanges: p.headChanges }), now,
      );
    }
  }

  if (prev.ledger !== next.ledger) {
    const st = db.prepare(
      `INSERT INTO metric_records (id, campaign_id, ticket_id, job_id, point, repo_commits_json, metrics_json,
         passed_accuracy, is_anti_pattern, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of next.ledger.slice(prev.ledger.length)) {
      st.run(
        m.id, nul(m.campaignId), nul(m.ticketId), nul(m.jobId), m.point, j(m.repoCommits), j(m.metrics),
        m.passedAccuracy === null ? null : m.passedAccuracy ? 1 : 0, m.isAntiPattern ? 1 : 0, nul(m.note), m.createdAt,
      );
    }
  }

  if (prev.leases !== next.leases) {
    const before = new Map<string, GpuLease>(prev.leases.leases.map((l) => [l.id, l]));
    for (const l of next.leases.leases) if (before.get(l.id) !== l) saveLeaseTx(tx, l);
  }
}

// ---- receipts (outbox_receipts): written inside the engine transaction, read by the CLI/API ----

export function insertReceipt(tx: Tx, r: Receipt): void {
  tx.db
    .prepare(
      `INSERT INTO outbox_receipts (id, ticket_id, channel_key, purpose, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(r.id, nul(r.ticketId), r.channelKey, r.purpose, r.text, r.status, r.createdAt);
}

const toReceipt = (r: Row): Receipt => ({
  id: r.id as string,
  ticketId: nul(r.ticket_id as string | null),
  channelKey: r.channel_key as string,
  purpose: r.purpose as string,
  text: r.text as string,
  status: r.status as ReceiptStatus,
  createdAt: r.created_at as number,
});

export function listReceipts(store: Store, where: { channelKey?: string; ticketId?: string; status?: ReceiptStatus } = {}): Receipt[] {
  const conds: string[] = [];
  const args: string[] = [];
  if (where.channelKey) (conds.push('channel_key = ?'), args.push(where.channelKey));
  if (where.ticketId) (conds.push('ticket_id = ?'), args.push(where.ticketId));
  if (where.status) (conds.push('status = ?'), args.push(where.status));
  const sql = `SELECT * FROM outbox_receipts ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''} ORDER BY rowid`;
  return (store.read.prepare(sql).all(...args) as unknown as Row[]).map(toReceipt);
}

export function settleReceipts(tx: Tx, ids: readonly string[], status: ReceiptStatus, now: number): void {
  const st = tx.db.prepare('UPDATE outbox_receipts SET status = ?, settled_at = ? WHERE id = ?');
  for (const id of ids) st.run(status, now, id);
}
