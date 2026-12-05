// Engine core: the in-memory state, one transaction per command, and the building blocks that the
// role-scoped APIs (router / worker / people / system) share. Every command runs inside `run`, which is one
// `Store.atomic` (exactly one per command: the same `Tx` is passed to persistence, receipts and effect enqueue):
// state changes, receipts and enqueued effects commit together or not at all.
import { randomBytes, randomUUID } from 'node:crypto';
import { beginRelease, cancelQueued, type LeaseResult } from '../core/gpu-leases';
import { ingest, startEval, finishEval, type IngestResult, type TriggerInput } from '../core/intake';
import { endAssignment, endTicket as coreEndTicket, newAssignment } from '../core/tickets';
import type { EndedKind, Trigger } from '../core/model';
import type { TriggerOrigin } from '../core/origin';
import {
  applyRevisionPlan,
  bootstrapPolicy,
  currentPolicy,
  planRevisionChange,
  type PolicyDocument,
} from '../core/policy';
import { seedProfiles } from '../core/profiles';
import type { EffectQueue } from '../store/effects';
import type { Store, Tx } from '../store/sqlite';
import { inputFromTrigger } from './messages';
import { insertReceipt, loadState, persistDiff, upsertGpuTargets, type GpuTopology } from './persist';
import { EFFECT, EngineError, type EngineState, type InputKind, type Receipt, type TicketInput, type TicketRecord } from './types';

export interface EngineOptions {
  store: Store;
  queue: EffectQueue;
  now?: () => number;
  /** Deterministic ids for tests: `prefix` is a short tag such as `T`, `A`, `D`. */
  newId?: (prefix: string) => string;
  newUuid?: () => string;
  /** Source repositories the daemon can create worktrees from (names only; paths live in the worktree manager). */
  repos?: readonly string[];
  /** GPU topology (target -> slot -> GPU indices) from the daemon configuration. */
  gpuTopology?: GpuTopology;
  agingMs?: number;
}

const asTriggerOrigin = (t: Trigger): TriggerOrigin => ({ id: t.id, sourceId: t.sourceId, human: t.human });

/** The one Router evaluation that is running right now: Router tools act only inside it (never on a queued one). */
export interface RouterEval {
  readonly threadKey: string;
  readonly evalId: string;
  readonly triggerIds: readonly string[];
}

/** After this many unavailable/timed-out Evals a thread stops being retried automatically. */
export const MAX_EVAL_RETRIES = 4;

/** `changedBy` of a policy revision the Router applied directly for a human trigger (also the durable tightening ledger). */
export const routerAuthor = (triggerId: string): string => `router (trigger ${triggerId})`;

export class EngineCore {
  s: EngineState;
  readonly store: Store;
  readonly queue: EffectQueue;
  readonly repos: readonly string[];
  readonly gpuTopology: GpuTopology;
  private readonly clock: () => number;
  private readonly idGen: (prefix: string) => string;
  private readonly uuidGen: () => string;
  private depth = 0;
  /** The outermost command's transaction while a command runs. */
  private tx: Tx | null = null;
  private routerEvalState: RouterEval | null = null;
  /** `Store.atomic` for a generic result type (its async-callback guard is a compile-time check on concrete types). */
  private readonly atomic = <R>(f: (tx: Tx) => R): R => (this.store.atomic as (g: (tx: Tx) => R) => R).call(this.store, f);

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.queue = opts.queue;
    this.clock = opts.now ?? Date.now;
    this.idGen = opts.newId ?? ((p) => `${p}-${randomBytes(4).toString('hex')}`);
    this.uuidGen = opts.newUuid ?? randomUUID;
    this.repos = opts.repos ?? [];
    this.gpuTopology = opts.gpuTopology ?? {};
    const now = this.clock();
    this.store.atomic((tx) => upsertGpuTargets(tx, this.gpuTopology, now));
    this.s = loadState(this.store, this.gpuTopology);
    if (this.s.policy.revisions.length === 0 || Object.keys(this.s.profiles).length === 0) {
      this.run(() => {
        this.s = {
          ...this.s,
          policy: this.s.policy.revisions.length === 0 ? bootstrapPolicy(now) : this.s.policy,
          profiles: Object.keys(this.s.profiles).length === 0 ? seedProfiles(now) : this.s.profiles,
        };
      });
    }
  }

  now(): number {
    return this.clock();
  }

  id(prefix: string): string {
    return this.idGen(prefix);
  }

  uuid(): string {
    return this.uuidGen();
  }

  /**
   * One transaction. Nested calls join the outer one (no further `Store.atomic`: an inner failure propagates and
   * the outermost command rolls everything back); a failure restores the in-memory state it started from.
   */
  run<T>(fn: () => T): T {
    const prev = this.s;
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } catch (err) {
        this.s = prev;
        throw err;
      } finally {
        this.depth--;
      }
    }
    this.depth = 1;
    try {
      return this.atomic((tx) => {
        this.tx = tx;
        const result = fn();
        persistDiff(tx, prev, this.s, this.clock());
        return result;
      });
    } catch (err) {
      this.s = prev;
      throw err;
    } finally {
      this.depth = 0;
      this.tx = null;
    }
  }

  /** Enqueue an effect in the running command's transaction (standalone only outside a command). */
  enqueue(kind: string, key: string, payload: unknown, dueAt?: number): void {
    if (this.tx) this.queue.enqueueIn(this.tx, kind, key, payload, dueAt);
    else this.queue.enqueue(kind, key, payload, dueAt);
  }

  get policy(): PolicyDocument {
    return currentPolicy(this.s.policy);
  }

  // ---------- lookups ----------

  ticket(id: string): TicketRecord {
    const rec = Object.hasOwn(this.s.tickets, id) ? this.s.tickets[id] : undefined;
    if (!rec) throw new EngineError('not_found', `ticket ${id} not found`);
    return rec;
  }

  openTicket(id: string): TicketRecord {
    const rec = this.ticket(id);
    if (rec.core.ended) throw new EngineError('conflict', `ticket ${id} already ended (${rec.core.ended.kind})`);
    return rec;
  }

  trigger(id: string): Trigger {
    const t = Object.hasOwn(this.s.intake.triggers, id) ? this.s.intake.triggers[id] : undefined;
    if (!t) throw new EngineError('not_found', `trigger ${id} not found`);
    return t;
  }

  putTicket(rec: TicketRecord): void {
    this.s = { ...this.s, tickets: Object.freeze({ ...this.s.tickets, [rec.core.id]: rec }) };
  }

  /** Replace the core ticket and refresh `updatedAt` through the core function that produced it. */
  putCore(id: string, core: TicketRecord['core']): void {
    this.putTicket({ ...this.ticket(id), core });
  }

  patchExtra(id: string, patch: Partial<TicketRecord['extra']>): void {
    const rec = this.ticket(id);
    this.putTicket({ ...rec, extra: { ...rec.extra, ...patch } });
  }

  // ---------- origin gate helpers ----------

  /** Marks `evalId` as the Router's running evaluation (called when the Eval starts, by the serialized assessment). */
  beginRouterEval(threadKey: string, evalId: string, triggerIds: readonly string[]): void {
    this.routerEvalState = { threadKey, evalId, triggerIds: [...triggerIds] };
  }

  /**
   * Direct policy tightenings already applied on behalf of one human request. A tightening restarts the Eval, so the
   * budget must outlive the Eval AND the process: it is derived from the durable `policy_revisions` (a Router-applied
   * revision records `router (trigger <id>)` as its author), so a restart cannot grant a second direct change.
   */
  tighteningsUsed(triggerId: string): number {
    return this.s.policy.revisions.filter((r) => r.origin === 'conversation' && r.changedBy === routerAuthor(triggerId)).length;
  }

  /** The running evaluation, or null: self-heals when its Eval was restarted, finished or retired meanwhile. */
  routerEval(): RouterEval | null {
    const e = this.routerEvalState;
    if (!e) return null;
    if (this.s.intake.threads[e.threadKey]?.evaluating?.id !== e.evalId) {
      this.routerEvalState = null;
      return null;
    }
    return e;
  }

  requireRouterEval(): RouterEval {
    const e = this.routerEval();
    if (!e) throw new EngineError('conflict', 'no Router evaluation is running (it finished, timed out or was restarted)');
    return e;
  }

  /** A trigger of the RUNNING evaluation: the only triggers a Router tool may cite as its authority. */
  inFlightTrigger(id: string): Trigger {
    const t = this.trigger(id);
    if (!this.requireRouterEval().triggerIds.includes(id)) {
      throw new EngineError('forbidden', `trigger ${id} is not part of the evaluation that is running`);
    }
    return t;
  }

  originOf(id: string) {
    return asTriggerOrigin(this.inFlightTrigger(id));
  }

  /** A human trigger is part of the running evaluation (needed for campaign changes by the Router). */
  humanEvalInFlight(): boolean {
    const e = this.routerEval();
    return !!e && e.triggerIds.some((id) => this.s.intake.triggers[id]?.human === true);
  }

  /**
   * The human of the running evaluation asked for this ticket: its id or short name is in a human trigger's text,
   * or that trigger arrived on a thread the ticket owns. A governance action on a ticket (stop, retry) needs it,
   * so one human request cannot be spent on a different ticket.
   */
  humanRequestedTicket(ticketId: string): boolean {
    const e = this.routerEval();
    if (!e) return false;
    const rec = this.s.tickets[ticketId];
    if (!rec) return false;
    return e.triggerIds.some((id) => {
      const t = this.s.intake.triggers[id];
      if (!t?.human) return false;
      const text = JSON.stringify(t.payload);
      if (text.includes(rec.core.id) || text.includes(rec.core.shortName)) return true;
      return (this.s.intake.threads[t.primaryThread]?.subscriptions ?? []).includes(ticketId);
    });
  }

  /**
   * An operator's out-of-band action (CLI/web) leaves a durable, NON-routing trigger: it is recorded and closed in
   * the same transaction by an automatic `ignore` decision, so what the action cites exists and is auditable.
   */
  recordOperatorTrigger(surface: 'cli' | 'web', action: string, detail: Record<string, unknown> = {}): TriggerOrigin {
    return this.run(() => {
      const sourceId = surface === 'cli' ? 'console' : 'web';
      const ref = this.uuid();
      const threadKey = `${sourceId}:operator-${ref}`;
      const now = this.now();
      const res = ingest(
        this.s.intake,
        { sourceId, externalId: `operator:${ref}`, primaryThread: threadKey, human: true, actor: surface, payload: { type: 'operator-action', action, ...detail } },
        this.id('TR'),
        now,
      );
      const evalId = this.id('E');
      const started = startEval(res.state, threadKey, evalId, this.policy.versionHash, now)!;
      const done = finishEval(started.state, {
        threadKey,
        evalId,
        kind: 'ignore',
        decisionId: this.id('D'),
        reason: { auto: 'operator action (not routed)', action },
        now,
      });
      this.s = { ...this.s, intake: done.state };
      return { id: res.trigger.id, sourceId, human: true };
    }) as TriggerOrigin;
  }

  // ---------- receipts and effects ----------

  receipt(channelKey: string, purpose: string, text: string, ticketId: string | null = null): Receipt {
    const r: Receipt = { id: this.id('RC'), ticketId, channelKey, purpose, text, status: 'waiting', createdAt: this.now() };
    if (this.tx) insertReceipt(this.tx, r);
    else this.store.atomic((tx) => insertReceipt(tx, r));
    return r;
  }

  // ---------- intake ----------

  ingestTrigger(input: TriggerInput): IngestResult {
    return this.run(() => {
      const res = ingest(this.s.intake, input, this.id('TR'), this.now());
      if (res.duplicate) return res;
      this.s = { ...this.s, intake: res.state };
      this.kick(res.trigger.primaryThread);
      return res;
    });
  }

  /**
   * Moves a thread's pending batch forward: owners that are still open take it directly (a recorded `attach`
   * decision); otherwise the Router is asked via an `assessment` effect.
   */
  kick(threadKey: string): void {
    for (;;) {
      const th = this.s.intake.threads[threadKey];
      if (!th || th.evaluating || th.pending.length === 0) return;
      const owners = th.subscriptions.filter((id) => this.s.tickets[id] && !this.s.tickets[id]!.core.ended);
      if (owners.length === 0) {
        if (th.expiredCount >= MAX_EVAL_RETRIES) return; // stuck: surfaced by status, not retried forever
        const delay = th.expiredCount > 0 ? 15_000 * 2 ** (th.expiredCount - 1) : 0;
        this.enqueue(EFFECT.assessment, threadKey, {}, this.now() + delay);
        return;
      }
      const evalId = this.id('E');
      const started = startEval(this.s.intake, threadKey, evalId, this.policy.versionHash, this.now());
      if (!started) return;
      const done = finishEval(started.state, {
        threadKey,
        evalId,
        kind: 'attach',
        decisionId: this.id('D'),
        reason: { auto: 'subscribed thread', owners, ticketId: owners[0] },
        ticketId: owners[0]!,
        now: this.now(),
      });
      this.s = { ...this.s, intake: done.state };
      for (const trig of started.batch) {
        const spec = inputFromTrigger(trig);
        for (const owner of owners) this.addInput(owner, { ...spec, triggerId: trig.id });
      }
    }
  }

  kickAll(): void {
    for (const key of Object.keys(this.s.intake.threads)) this.kick(key);
  }

  // ---------- ticket inputs and assignments ----------

  addInput(ticketId: string, spec: { kind: InputKind; text: string; triggerId?: string | null; human: boolean }): TicketInput {
    const rec = this.openTicket(ticketId);
    const seq = rec.extra.nextSeq;
    const input: TicketInput = {
      id: this.id('I'),
      seq,
      kind: spec.kind,
      text: spec.text,
      triggerId: spec.triggerId ?? null,
      human: spec.human,
      createdAt: this.now(),
      acceptedAt: null,
      acceptedAssignmentId: null,
      acceptedSeq: null,
      deliveredAt: null,
    };
    this.patchExtra(ticketId, {
      inputs: [...rec.extra.inputs, input],
      nextSeq: seq + 1,
      lastHumanMessageSeq: spec.human ? seq : rec.extra.lastHumanMessageSeq,
    });
    this.ensureLive(ticketId);
    if (this.ticket(ticketId).core.assignments.at(-1)?.state === 'running') {
      this.enqueue(EFFECT.delivery, ticketId, {});
    }
    return input;
  }

  /** An open ticket without a live assignment gets a pending one and a `launch` effect (resume from its session file). */
  ensureLive(ticketId: string): void {
    const rec = this.openTicket(ticketId);
    const cur = rec.core.assignments.at(-1);
    if (cur && cur.state !== 'ended') return;
    const assignmentId = this.id('A');
    this.putCore(ticketId, newAssignment(rec.core, assignmentId, this.now()));
    this.enqueue(EFFECT.launch, ticketId, { assignmentId });
  }

  endTicket(ticketId: string, kind: EndedKind, reason: string): void {
    const rec = this.openTicket(ticketId);
    this.putCore(ticketId, coreEndTicket(rec.core, kind, this.now(), reason));
    this.releaseTicketLeases(ticketId, kind === 'stopped' ? 'stopped' : 'cancelled');
    this.enqueue(EFFECT.teardown, ticketId, {});
  }

  stopTicket(ticketId: string, reason: string): void {
    this.run(() => {
      this.openTicket(ticketId);
      this.endTicket(ticketId, 'stopped', reason);
    });
  }

  /** Ends the live assignment (the launch handler replaces its Worker) and queues a fresh one with a retry input. */
  /**
   * Inputs a Pi process acknowledged but never confirmed are lost with that process (or turn): back to unsent, so the
   * next delivery really sends them. Called on EVERY path that ends or replaces an assignment.
   */
  replayUnconfirmed(ticketId: string, onlyNotOf?: string): void {
    const rec = this.ticket(ticketId);
    const hit = (i: TicketInput): boolean => i.acceptedAt !== null && i.deliveredAt === null && (onlyNotOf === undefined || i.acceptedAssignmentId !== onlyNotOf);
    if (!rec.extra.inputs.some(hit)) return;
    this.patchExtra(ticketId, { inputs: rec.extra.inputs.map((i) => (hit(i) ? { ...i, acceptedAt: null, acceptedAssignmentId: null, acceptedSeq: null } : i)) });
  }

  retryTicket(ticketId: string, reason: string): void {
    this.run(() => {
      const rec = this.openTicket(ticketId);
      const cur = rec.core.assignments.at(-1);
      if (cur && cur.state !== 'ended') this.putCore(ticketId, endAssignment(rec.core, cur.id, this.now(), 'retry'));
      this.replayUnconfirmed(ticketId); // the replaced Worker's queue is gone with it: its acknowledged-only inputs are sent again
      this.patchExtra(ticketId, { deliveryFailed: null, crashCount: 0, turnActive: false });
      this.addInput(ticketId, {
        kind: 'retry',
        text: `A person asked you to retry this ticket: ${reason}\nRe-check the worktree state, then continue and report with sa_report.`,
        human: true,
      });
    });
  }

  // ---------- GPU leases ----------

  applyLeaseResult(res: LeaseResult, exceptLeaseId?: string): void {
    this.s = { ...this.s, leases: res.book };
    for (const id of res.granted) if (id !== exceptLeaseId) this.enqueue(EFFECT.gpuGrant, id, {});
  }

  /** Queued requests are cancelled; active leases go through the release fence (`releasing`). */
  releaseTicketLeases(ticketId: string, reason: 'stopped' | 'cancelled'): void {
    for (const lease of this.s.leases.leases.filter((l) => l.ticketId === ticketId)) {
      const current = this.s.leases.leases.find((l) => l.id === lease.id)!;
      if (current.state === 'queued') this.applyLeaseResult(cancelQueued(this.s.leases, lease.id, this.now()));
      else if (current.state === 'active') this.s = { ...this.s, leases: beginRelease(this.s.leases, lease.id, reason, this.now()) };
    }
  }

  // ---------- policy changes ----------

  /** DESIGN.md §5.2.3: notify affected tickets, restart stale Evals; never interrupt running work. */
  applyPolicyChange(prev: PolicyDocument, next: PolicyDocument): void {
    const scopes = Object.values(this.s.tickets).map((t) => ({ id: t.core.id, ended: t.core.ended !== null, repos: t.core.repos }));
    const plan = planRevisionChange(prev, next, scopes, this.s.intake);
    this.s = { ...this.s, intake: applyRevisionPlan(this.s.intake, plan, this.now()) };
    for (const e of plan.policyChangedInputs) {
      this.addInput(e.ticketId, {
        kind: 'policy-changed',
        text: `Policy changed to revision ${next.revision} (${e.reasons.join(', ')}). Re-check your mandate before continuing.`,
        human: false,
      });
    }
    for (const e of plan.evalsToInvalidate) this.kick(e.threadKey);
    if (prev.paused && !next.paused) this.kickAll();
  }
}
