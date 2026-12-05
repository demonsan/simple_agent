// Methods for people (PowerShell CLI now, the web panel in M4). These are the out-of-band surface: policy
// approval, profile edits and ticket control come from here with a local human origin, never from a model tool.
import { followThread } from '../core/intake';
import type { Decision } from '../core/model';
import { overrideRelease } from '../core/gpu-leases';
import {
  approveProposal,
  currentPolicy,
  rejectProposal,
  rollbackPolicy,
  type PolicyDocument,
} from '../core/policy';
import {
  approveProfileProposal,
  getProfile,
  rejectProfileProposal,
  supersedeStaleProfileProposals,
  upsertProfile,
} from '../core/profiles';
import { clearAttention } from '../core/tickets';
import { MAX_EVAL_RETRIES, type EngineCore } from './core';
import { triggerRawText } from './messages';
import { listReceipts, settleReceipts } from './persist';
import { page } from './read';
import { EngineError, type Receipt } from './types';
import { needsPerson, ticketDetail, ticketSummary } from './views';

export type Surface = 'cli' | 'web';

export interface InboxItem {
  type: 'answer' | 'review' | 'blocked' | 'failed' | 'delivery' | 'ready' | 'proposal' | 'profile_proposal' | 'stuck_thread';
  ticketId?: string;
  title: string;
  text: string;
  ref?: string;
}

export class PeopleApi {
  constructor(private readonly c: EngineCore) {}

  // ---------- conversation ----------

  /** A new explicit human instruction for the Router. Each ask gets its own thread, so asks never block each other. */
  ask(text: string, opts: { campaignId?: string; surface?: Surface } = {}): { triggerId: string; threadKey: string } {
    if (!text.trim()) throw new EngineError('invalid', 'text must not be empty');
    const c = this.c;
    const surface = opts.surface ?? 'cli';
    const sourceId = surface === 'cli' ? 'console' : 'web';
    const ref = c.uuid();
    const res = c.ingestTrigger({
      sourceId,
      externalId: `ask:${ref}`,
      primaryThread: `${sourceId}:ask-${ref}`,
      human: true,
      actor: surface,
      payload: { type: 'ask', text, ...(opts.campaignId ? { campaignId: opts.campaignId } : {}) },
    });
    return { triggerId: res.trigger.id, threadKey: res.trigger.primaryThread };
  }

  private toTicket(ticketId: string, type: 'answer' | 'steer', text: string, surface: Surface): { triggerId: string } {
    const c = this.c;
    return c.run(() => {
      c.openTicket(ticketId);
      if (!text.trim()) throw new EngineError('invalid', 'text must not be empty');
      const sourceId = surface === 'cli' ? 'console' : 'web';
      const thread = `${sourceId}:ticket-${ticketId}`;
      c.s = { ...c.s, intake: followThread(c.s.intake, thread, ticketId, 'owner', c.now()) };
      const res = c.ingestTrigger({
        sourceId,
        externalId: `${type}:${c.uuid()}`,
        primaryThread: thread,
        human: true,
        actor: surface,
        payload: { type, text, ticketId },
      });
      return { triggerId: res.trigger.id };
    });
  }

  /** Answers the open `human_action`; the Worker is woken with the answer. */
  answer(ticketId: string, text: string, surface: Surface = 'cli'): { triggerId: string } {
    const c = this.c;
    return c.run(() => {
      const rec = c.openTicket(ticketId);
      if (!rec.core.attention) {
        throw new EngineError('conflict', `ticket ${ticketId} has no open question; use "ticket steer" to message its Worker`);
      }
      c.putCore(ticketId, clearAttention(rec.core, c.now()));
      return this.toTicket(ticketId, 'answer', text, surface);
    });
  }

  steer(ticketId: string, text: string, surface: Surface = 'cli'): { triggerId: string } {
    return this.toTicket(ticketId, 'steer', text, surface);
  }

  retry(ticketId: string, reason = 'requested from the console'): void {
    this.c.retryTicket(ticketId, reason);
  }

  stop(ticketId: string, reason = 'stopped from the console'): void {
    this.c.stopTicket(ticketId, reason);
  }

  /**
   * What became of an ask: the latest EFFECTIVE decision (a later `ignore`/`accept` outranks an earlier
   * `unavailable`), the ticket it points at, and the replies not yet acknowledged. Reading is non-destructive:
   * the client acknowledges receipts with `ackReceipts` after it displayed them.
   */
  triggerOutcome(triggerId: string): {
    trigger: unknown;
    decision: Decision | null;
    ticket: unknown;
    receipts: Receipt[];
  } {
    const c = this.c;
    const trigger = c.trigger(triggerId);
    const decisions = c.s.intake.decisions.filter((d) => d.triggerIds.includes(triggerId));
    const decision = [...decisions].reverse().find((d) => d.kind !== 'unavailable') ?? decisions.at(-1) ?? null;
    // the ticket the decision itself names (accept: the one it created; attach: its target), never a guess from the thread
    const named = (decision?.reason as { ticketId?: string } | null)?.ticketId;
    const created = decision ? Object.values(c.s.tickets).find((t) => t.core.decisionId === decision.id) : undefined;
    const ticketId = named ?? created?.core.id;
    const ticket = ticketId && c.s.tickets[ticketId] ? ticketSummary(c.s, c.s.tickets[ticketId]!) : null;
    const channelKey = `${trigger.sourceId}:${triggerId}`;
    return { trigger, decision, ticket, receipts: listReceipts(c.store, { channelKey, status: 'waiting' }) };
  }

  /** The client displayed these receipts. */
  ackReceipts(ids: readonly string[]): { acknowledged: number } {
    const c = this.c;
    c.store.atomic((tx) => settleReceipts(tx, ids, 'sent', c.now()));
    return { acknowledged: ids.length };
  }

  // ---------- tickets ----------

  ticketList(opts: { all?: boolean } = {}) {
    const c = this.c;
    const rows = Object.values(c.s.tickets).map((t) => ticketSummary(c.s, t));
    return opts.all ? rows : rows.filter((t) => t.stage !== 'ended');
  }

  ticketShow(id: string) {
    const c = this.c;
    const rec = c.ticket(id);
    return { ...ticketDetail(c.s, rec), reports: rec.extra.reports.slice(-10), recentInputs: rec.extra.inputs.slice(-10) };
  }

  inbox(): InboxItem[] {
    const c = this.c;
    const items: InboxItem[] = [];
    for (const rec of Object.values(c.s.tickets)) {
      const sum = ticketSummary(c.s, rec);
      const report = rec.extra.reports.at(-1);
      const base = { ticketId: rec.core.id, title: rec.core.title };
      switch (sum.stage) {
        case 'person/answer':
          items.push({ type: 'answer', ...base, text: rec.core.attention!.question });
          break;
        case 'person/review':
          items.push({ type: 'review', ...base, text: report?.summary ?? '' });
          break;
        case 'person/blocked':
          items.push({ type: 'blocked', ...base, text: report?.summary ?? '' });
          break;
        case 'person/failed':
          items.push({ type: 'failed', ...base, text: report?.summary ?? '' });
          break;
        case 'person/delivery':
          items.push({ type: 'delivery', ...base, text: rec.extra.deliveryFailed?.error ?? 'delivery failed' });
          break;
        default:
          // `ready` with no open PR is not a §3.2 person stage, but the result still waits for a person to look at it
          if (!rec.core.ended && report?.state === 'ready') items.push({ type: 'ready', ...base, text: report.summary });
      }
    }
    for (const p of c.s.policy.proposals.filter((x) => x.state === 'pending')) {
      items.push({ type: 'proposal', title: `policy proposal ${p.id} (${p.classification})`, text: `${p.reason}\n${p.diffSummary}`, ref: p.id });
    }
    for (const p of c.s.profileProposals.filter((x) => x.state === 'pending')) {
      items.push({
        type: 'profile_proposal',
        title: `worker profile proposal ${p.id} (${p.profileId}${p.baseRevision === null ? ', new' : `, from revision ${p.baseRevision}`})`,
        text: `${p.doc.description}\nasked by: ${p.requestText}`,
        ref: p.id,
      });
    }
    for (const t of Object.values(c.s.intake.threads)) {
      if (t.pending.length > 0 && !t.evaluating && t.expiredCount >= MAX_EVAL_RETRIES) {
        items.push({ type: 'stuck_thread', title: t.threadKey, text: `the Router could not decide after ${t.expiredCount} attempts` });
      }
    }
    return items;
  }

  status() {
    const c = this.c;
    const tickets = Object.values(c.s.tickets).map((t) => ticketSummary(c.s, t));
    const byStage: Record<string, number> = {};
    for (const t of tickets) byStage[t.stage] = (byStage[t.stage] ?? 0) + 1;
    const policy = currentPolicy(c.s.policy);
    return {
      needsAttention: this.inbox().length,
      personTickets: tickets.filter((t) => needsPerson(t.stage)).length,
      tickets: byStage,
      campaigns: Object.values(c.s.campaigns).filter((x) => x.status === 'active').length,
      policy: { revision: policy.revision, paused: policy.paused },
      pendingProposals: c.s.policy.proposals.filter((p) => p.state === 'pending').length,
      leases: c.s.leases.leases.filter((l) => l.state !== 'released' && l.state !== 'expired').length,
      pendingEffects: c.queue.pending().length,
    };
  }

  // ---------- worker profiles ----------

  workerList() {
    return Object.values(this.c.s.profiles).map((h) => {
      const l = h.at(-1)!;
      return { id: l.id, revision: l.revision, description: l.doc.description, model: l.doc.model ?? null };
    });
  }

  workerShow(id: string) {
    return getProfile(this.c.s.profiles, id);
  }

  workerHistory(id: string) {
    const h = this.c.s.profiles[id];
    if (!h) throw new EngineError('not_found', `worker profile ${id} not found`);
    return h;
  }

  /** A direct edit by the operator: the Trigger it cites is persisted (non-routing) in the same transaction. */
  workerUpsert(id: string, doc: unknown, opts: { baseRevision?: number; surface?: Surface } = {}) {
    const c = this.c;
    return c.run(() => {
      const surface = opts.surface ?? 'cli';
      const trigger = c.recordOperatorTrigger(surface, 'worker-upsert', { profileId: id });
      const res = upsertProfile(c.s.profiles, {
        id,
        ...(opts.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
        doc,
        trigger,
        changedBy: surface,
        now: c.now(),
      });
      c.s = { ...c.s, profiles: res.registry, profileProposals: supersedeStaleProfileProposals(res.registry, c.s.profileProposals, c.now()) };
      return { id, revision: res.revision.revision };
    });
  }

  /** Pending (or, with `all`, every) profile change the Router proposed on a person's request. */
  workerProposals(opts: { all?: boolean } = {}) {
    const all = this.c.s.profileProposals;
    return opts.all ? all : all.filter((p) => p.state === 'pending');
  }

  /** The only way a Router-proposed profile revision becomes effective. */
  workerApprove(proposalId: string, surface: Surface = 'cli') {
    const c = this.c;
    return c.run(() => {
      c.recordOperatorTrigger(surface, 'worker-approve', { proposalId });
      const res = approveProfileProposal(c.s.profiles, c.s.profileProposals, proposalId, {
        origin: surface === 'cli' ? 'console' : 'web',
        changedBy: `${surface} (approved profile proposal ${proposalId})`,
        now: c.now(),
      });
      c.s = { ...c.s, profiles: res.registry, profileProposals: supersedeStaleProfileProposals(res.registry, res.proposals, c.now()) };
      return { id: res.revision.id, revision: res.revision.revision };
    });
  }

  workerReject(proposalId: string, surface: Surface = 'cli') {
    const c = this.c;
    return c.run(() => {
      c.recordOperatorTrigger(surface, 'worker-reject', { proposalId });
      c.s = { ...c.s, profileProposals: rejectProfileProposal(c.s.profileProposals, proposalId, c.now()) };
      return { id: proposalId, state: 'rejected' };
    });
  }

  // ---------- policy (out-of-band approval) ----------

  policyShow(): PolicyDocument {
    return currentPolicy(this.c.s.policy);
  }

  /** Each proposal comes with the human request it is bound to, so the approver sees what was actually asked. */
  policyProposals(opts: { all?: boolean } = {}) {
    const c = this.c;
    const all = c.s.policy.proposals;
    return (opts.all ? all : all.filter((p) => p.state === 'pending')).map((p) => {
      const t = Object.hasOwn(c.s.intake.triggers, p.triggerId) ? c.s.intake.triggers[p.triggerId] : undefined;
      return { ...p, requestText: t ? triggerRawText(t).slice(0, 500) : null };
    });
  }

  policyHistory() {
    return this.c.s.policy.revisions.map((r) => ({
      revision: r.revision,
      versionHash: r.versionHash,
      origin: r.origin,
      changedBy: r.changedBy,
      changeReason: r.changeReason,
      createdAt: r.createdAt,
    }));
  }

  policyApprove(id: string, opts: { expectedBase?: number; expectedDigest?: string; surface?: Surface; by?: string } = {}) {
    const c = this.c;
    return c.run(() => {
      const p = c.s.policy.proposals.find((x) => x.id === id);
      if (!p) throw new EngineError('not_found', `proposal ${id} not found`);
      const before = currentPolicy(c.s.policy);
      const res = approveProposal(c.s.policy, id, {
        origin: opts.surface ?? 'cli',
        changedBy: opts.by ?? opts.surface ?? 'cli',
        now: c.now(),
        expectedBase: opts.expectedBase ?? p.baseRevision,
        expectedDigest: opts.expectedDigest ?? p.targetDigest,
      });
      c.s = { ...c.s, policy: res.state };
      c.applyPolicyChange(before, res.revision);
      return { revision: res.revision.revision };
    });
  }

  policyReject(id: string, surface: Surface = 'cli'): void {
    const c = this.c;
    c.run(() => {
      c.s = { ...c.s, policy: rejectProposal(c.s.policy, id, { origin: surface, changedBy: surface, now: c.now() }) };
    });
  }

  policyRollback(toRevision: number, reason: string, surface: Surface = 'cli') {
    const c = this.c;
    return c.run(() => {
      const before = currentPolicy(c.s.policy);
      const res = rollbackPolicy(c.s.policy, {
        origin: surface,
        changedBy: surface,
        now: c.now(),
        toRevision,
        baseRevision: before.revision,
        reason,
      });
      c.s = { ...c.s, policy: res.state };
      c.applyPolicyChange(before, res.revision);
      return { revision: res.revision.revision };
    });
  }

  // ---------- campaigns ----------

  campaignList() {
    return Object.values(this.c.s.campaigns);
  }

  campaignShow(id: string) {
    const camp = Object.hasOwn(this.c.s.campaigns, id) ? this.c.s.campaigns[id] : undefined;
    if (!camp) throw new EngineError('not_found', `campaign ${id} not found`);
    return {
      campaign: camp,
      tickets: Object.values(this.c.s.tickets).filter((t) => t.core.campaignId === id).map((t) => ticketSummary(this.c.s, t)),
    };
  }

  campaignMetrics(id: string, offset?: number, limit?: number) {
    this.campaignShow(id);
    return page(this.c.s.ledger.filter((m) => m.campaignId === id), offset, limit);
  }

  // ---------- GPU ----------

  gpuStatus() {
    const l = this.c.s.leases;
    return { topology: l.topology, leases: l.leases.filter((x) => x.state !== 'released' && x.state !== 'expired') };
  }

  /** A person forces a stuck `releasing` lease free (remote unreachable, run unknown). */
  gpuOverride(leaseId: string, reason: string, surface: Surface = 'cli') {
    const c = this.c;
    return c.run(() => {
      const trigger = c.recordOperatorTrigger(surface, 'gpu-override', { leaseId });
      const res = overrideRelease(c.s.leases, leaseId, { trigger, by: surface, reason, now: c.now() });
      c.applyLeaseResult(res);
      return { lease_id: leaseId };
    });
  }
}
