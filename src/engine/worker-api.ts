// Worker-scoped engine methods (DESIGN.md §4.3 Worker table). An instance is bound to ONE ticket: nothing in
// this class takes a ticket id from the caller, so a Worker can neither read nor mutate another ticket.
import { recordMetric } from '../core/campaigns';
import { beginRelease, cancelQueued, requestLease } from '../core/gpu-leases';
import { followThread, threadKeySource } from '../core/intake';
import type { ReportState } from '../core/model';
import { prKey, upsertPr } from '../core/pr-stack';
import { setAttention } from '../core/tickets';
import type { EngineCore } from './core';
import { triggerRawText } from './messages';
import { readResource } from './read';
import { EngineError, type TicketReport } from './types';

/** Sources whose threads are shared/public (PRs and their discussions), so any ticket may follow them read-only. */
const FOLLOWABLE_SOURCES: readonly string[] = ['github'];

export interface ReportInput {
  state: ReportState;
  summary: string;
  human_action?: string;
  pr_keys?: string[];
  reply_to_trigger_id?: string;
}

export class WorkerApi {
  constructor(
    private readonly c: EngineCore,
    readonly ticketId: string,
  ) {}

  private owns(triggerId: string): void {
    const trigger = this.c.trigger(triggerId);
    const thread = this.c.s.intake.threads[trigger.primaryThread];
    if (!thread?.subscriptions.includes(this.ticketId)) {
      throw new EngineError('forbidden', `trigger ${triggerId} is not on a thread owned by this ticket`);
    }
  }

  read(resource: string, offset?: number, limit?: number): unknown {
    return readResource(this.c, { role: 'worker', ticketId: this.ticketId }, resource, offset, limit);
  }

  ack(triggerId: string, text: string): unknown {
    const c = this.c;
    return c.run(() => {
      this.owns(triggerId);
      const r = c.receipt(`${c.trigger(triggerId).sourceId}:${triggerId}`, 'ack', text, this.ticketId);
      return { receipt_id: r.id };
    });
  }

  /** Returns a follow-up that is outside this ticket's mandate: it re-enters the Router as a fresh, non-human trigger. */
  handback(triggerId: string, reason: string): unknown {
    const c = this.c;
    return c.run(() => {
      this.owns(triggerId);
      const original = c.trigger(triggerId);
      const res = c.ingestTrigger({
        sourceId: 'internal',
        externalId: `handback:${triggerId}`,
        primaryThread: `internal:handback:${this.ticketId}`,
        human: false,
        actor: `worker:${this.ticketId}`,
        payload: {
          type: 'handback',
          text: `Ticket ${this.ticketId} hands back trigger ${triggerId}: ${reason}\nOriginal message: ${triggerRawText(original)}`,
          fromTicket: this.ticketId,
          originalTriggerId: triggerId,
          originalHuman: original.human,
        },
      });
      return { trigger_id: res.trigger.id, duplicate: res.duplicate };
    });
  }

  report(input: ReportInput): unknown {
    const c = this.c;
    return c.run(() => {
      const rec = c.openTicket(this.ticketId);
      if (!input.summary.trim()) throw new EngineError('invalid', 'summary must not be empty');
      const mine = new Set(Object.values(c.s.prStack).filter((p) => p.ticketId === this.ticketId).map((p) => p.prKey));
      for (const k of input.pr_keys ?? []) if (!mine.has(k)) throw new EngineError('invalid', `pr_keys: ${k} is not linked to this ticket (use sa_pr_link first)`);
      if (input.reply_to_trigger_id) this.owns(input.reply_to_trigger_id);
      if (input.human_action !== undefined && !input.human_action.trim()) throw new EngineError('invalid', 'human_action must not be empty');

      const seq = rec.extra.nextSeq;
      const report: TicketReport = {
        seq,
        state: input.state,
        summary: input.summary,
        humanAction: input.human_action ?? null,
        prKeys: input.pr_keys ?? [],
        replyToTriggerId: input.reply_to_trigger_id ?? null,
        at: c.now(),
      };
      c.patchExtra(this.ticketId, { reports: [...rec.extra.reports, report], nextSeq: seq + 1, crashCount: 0 });
      if (input.human_action !== undefined) c.putCore(this.ticketId, setAttention(c.ticket(this.ticketId).core, input.human_action, c.now()));
      if (input.state === 'dropped') c.endTicket(this.ticketId, 'dropped', input.summary);

      if (input.human_action !== undefined) c.receipt(`ticket:${this.ticketId}`, 'attention', input.human_action, this.ticketId);
      else if (input.state === 'ready' || input.state === 'blocked' || input.state === 'failed') {
        c.receipt(`ticket:${this.ticketId}`, input.state, input.summary, this.ticketId);
      }
      if (input.reply_to_trigger_id) {
        c.receipt(`${c.trigger(input.reply_to_trigger_id).sourceId}:${input.reply_to_trigger_id}`, 'result', input.summary, this.ticketId);
      }
      return { seq, state: input.state, stage: 'recorded' };
    });
  }

  prLink(input: { repo: string; number: number; head_branch: string; base_branch: string; depends_on?: string[] }): unknown {
    const c = this.c;
    return c.run(() => {
      const rec = c.openTicket(this.ticketId);
      if (!rec.core.repos.includes(input.repo)) {
        throw new EngineError('forbidden', `repo ${input.repo} is outside this ticket's mandate (${rec.core.repos.join(', ') || 'none'})`);
      }
      const key = prKey(input.repo, input.number);
      const existing = Object.hasOwn(c.s.prStack, key) ? c.s.prStack[key] : undefined;
      if (existing?.ticketId && existing.ticketId !== this.ticketId) {
        throw new EngineError('forbidden', `PR ${key} belongs to another ticket`);
      }
      const res = upsertPr(c.s.prStack, {
        prKey: key,
        repo: input.repo,
        number: input.number,
        ticketId: this.ticketId,
        campaignId: rec.core.campaignId,
        headBranch: input.head_branch,
        baseBranch: input.base_branch,
        headSha: existing?.headSha ?? null,
        state: existing?.state ?? 'open',
        ciState: existing?.ciState ?? 'unknown',
        reviewState: existing?.reviewState ?? 'none',
        dependsOn: input.depends_on ?? [...(existing?.dependsOn ?? [])],
      });
      c.s = { ...c.s, prStack: res.stack, intake: followThread(c.s.intake, `github:${key}`, this.ticketId, 'owner', c.now()) };
      for (const t of res.triggers) c.ingestTrigger(t);
      return { pr_key: key, thread_key: `github:${key}`, notified: res.triggers.length };
    });
  }

  gpuAcquire(input: { target_id: string; slot_name: string; purpose: string; ttl_sec?: number; priority?: number }): unknown {
    const c = this.c;
    return c.run(() => {
      c.openTicket(this.ticketId);
      if (!c.policy.autonomy.autoRunLeasedGpuJobs) {
        throw new EngineError('forbidden', `policy revision ${c.policy.revision} does not allow running leased GPU jobs`);
      }
      const id = c.id('L');
      const res = requestLease(c.s.leases, {
        id,
        targetId: input.target_id,
        slotName: input.slot_name,
        ticketId: this.ticketId,
        purpose: input.purpose,
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.ttl_sec !== undefined ? { ttlSec: input.ttl_sec } : {}),
        now: c.now(),
      });
      c.applyLeaseResult(res, id);
      const lease = c.s.leases.leases.find((l) => l.id === id)!;
      return {
        lease_id: id,
        state: lease.state,
        gpus: lease.gpus,
        ...(lease.state === 'queued' ? { note: 'queued: you will be woken with an input when the lease is granted; end your turn meanwhile' } : {}),
      };
    });
  }

  gpuRelease(leaseId: string): unknown {
    const c = this.c;
    return c.run(() => {
      const lease = c.s.leases.leases.find((l) => l.id === leaseId);
      if (!lease || lease.ticketId !== this.ticketId) throw new EngineError('not_found', `lease ${leaseId} not found for this ticket`);
      if (lease.state === 'queued') c.applyLeaseResult(cancelQueued(c.s.leases, leaseId, c.now()));
      else if (lease.state === 'active') c.s = { ...c.s, leases: beginRelease(c.s.leases, leaseId, 'requested', c.now()) };
      const now = c.s.leases.leases.find((l) => l.id === leaseId)!;
      return {
        lease_id: leaseId,
        state: now.state,
        ...(now.state === 'releasing' ? { note: 'release fence: the lease frees its GPUs only after the remote is confirmed clean' } : {}),
      };
    });
  }

  jobSubmit(): never {
    throw new EngineError('unsupported', 'sa_job_submit is not enabled until M3 (managed remote jobs)');
  }

  jobStatus(): never {
    throw new EngineError('unsupported', 'sa_job_status is not enabled until M3 (managed remote jobs)');
  }

  metricRecord(input: {
    point: string;
    job_id?: string;
    repo_commits: Record<string, string>;
    metrics: Record<string, unknown>;
    passed_accuracy?: boolean;
    is_anti_pattern?: boolean;
    note?: string;
  }): unknown {
    const c = this.c;
    return c.run(() => {
      const rec = c.openTicket(this.ticketId);
      if (input.job_id !== undefined) {
        const row = c.store.read.prepare('SELECT 1 AS ok FROM remote_jobs WHERE id = ? AND ticket_id = ?').get(input.job_id, this.ticketId);
        if (!row) throw new EngineError('not_found', `job ${input.job_id} not found for this ticket (managed jobs arrive with M3)`);
      }
      const id = c.id('M');
      const ledger = recordMetric(c.s.campaigns, c.s.ledger, {
        id,
        campaignId: rec.core.campaignId,
        ticketId: this.ticketId,
        jobId: input.job_id ?? null,
        point: input.point,
        repoCommits: input.repo_commits,
        metrics: input.metrics,
        passedAccuracy: input.passed_accuracy ?? null,
        isAntiPattern: input.is_anti_pattern ?? false,
        note: input.note ?? null,
        now: c.now(),
      });
      c.s = { ...c.s, ledger };
      return { metric_id: id, campaign_id: rec.core.campaignId };
    });
  }

  threadFollow(threadKey: string, reason: string): unknown {
    const c = this.c;
    return c.run(() => {
      c.openTicket(this.ticketId);
      const source = threadKeySource(threadKey);
      // Console/web conversations and internal hand-backs are private to their tickets and the person: only shared
      // (public) sources can be followed on a Worker's own initiative.
      if (!FOLLOWABLE_SOURCES.includes(source)) {
        throw new EngineError('forbidden', `threads of source "${source}" are private and cannot be followed by a Worker (followable: ${FOLLOWABLE_SOURCES.join(', ')})`);
      }
      if (!reason.trim()) throw new EngineError('invalid', 'reason must not be empty');
      c.s = { ...c.s, intake: followThread(c.s.intake, threadKey, this.ticketId, 'context', c.now()) };
      return { thread_key: threadKey, mode: 'context' };
    });
  }
}
