// `sa_read` resources (DESIGN.md §4.3). The Worker scope can only see its own ticket, its campaign, its own
// PRs (and what they depend on), its own threads and the current policy: other tickets do not exist for it.
import { getProfile } from '../core/profiles';
import { currentPolicy } from '../core/policy';
import type { EngineCore } from './core';
import { EngineError, type TicketRecord } from './types';
import { needsPerson, ticketDetail, ticketStage, ticketSummary } from './views';

export type ReadScope = { role: 'router' } | { role: 'worker'; ticketId: string };

export function page<T>(items: readonly T[], offset = 0, limit = 50): { total: number; offset: number; items: T[] } {
  const o = Math.max(0, Math.trunc(offset));
  const l = Math.max(1, Math.min(200, Math.trunc(limit)));
  return { total: items.length, offset: o, items: items.slice(o, o + l) };
}

export function policyView(c: EngineCore) {
  const doc = currentPolicy(c.s.policy);
  return doc;
}

export function readResource(c: EngineCore, scope: ReadScope, resource: string, offset?: number, limit?: number): unknown {
  const parts = resource.split('/').filter((p) => p !== '');
  const [head, id, sub] = parts;
  const s = c.s;
  const worker = scope.role === 'worker' ? scope : null;
  const forbidden = (): never => {
    throw new EngineError('forbidden', `resource "${resource}" is not readable by this role`);
  };
  const ownTicket = (): TicketRecord => c.ticket(worker!.ticketId);
  const inputsOf = (rec: TicketRecord) => page(rec.extra.inputs, offset, limit);

  switch (head) {
    case 'overview': {
      if (worker) return forbidden();
      const tickets = Object.values(s.tickets).map((t) => ticketSummary(s, t));
      return {
        policy: { revision: currentPolicy(s.policy).revision, paused: currentPolicy(s.policy).paused },
        needsAttention: tickets.filter((t) => needsPerson(t.stage)).length,
        openTickets: tickets.filter((t) => t.stage !== 'ended').length,
        campaigns: Object.keys(s.campaigns).length,
        pendingProposals: s.policy.proposals.filter((p) => p.state === 'pending').length,
      };
    }
    case 'campaigns': {
      if (worker) return forbidden();
      return page(Object.values(s.campaigns), offset, limit);
    }
    case 'campaign': {
      const campaignId = worker ? ownTicket().core.campaignId : id;
      if (worker && (id !== undefined && id !== campaignId)) return forbidden();
      if (!campaignId) throw new EngineError('not_found', 'ticket has no campaign');
      const camp = Object.hasOwn(s.campaigns, campaignId) ? s.campaigns[campaignId] : undefined;
      if (!camp) throw new EngineError('not_found', `campaign ${campaignId} not found`);
      return { campaign: camp, metrics: page(s.ledger.filter((m) => m.campaignId === campaignId), offset, limit) };
    }
    case 'tickets': {
      if (worker) return forbidden();
      return page(Object.values(s.tickets).map((t) => ticketSummary(s, t)), offset, limit);
    }
    case 'ticket': {
      const rec = worker ? ownTicket() : c.ticket(id ?? '');
      if (worker && id === 'inputs') return inputsOf(rec);
      if (worker && id !== undefined && id !== rec.core.id) return forbidden();
      const subResource = worker && id === undefined ? undefined : sub;
      if (subResource === 'inputs') return inputsOf(rec);
      if (subResource === 'transcript') throw new EngineError('unsupported', 'transcripts are not exposed by the daemon in M2');
      if (subResource !== undefined) throw new EngineError('invalid', `unknown ticket sub-resource "${subResource}"`);
      return { ...ticketDetail(s, rec), reports: rec.extra.reports.slice(-10) };
    }
    case 'pr_stack': {
      const all = Object.values(s.prStack);
      if (!worker) return page(all, offset, limit);
      const mine = new Set(all.filter((p) => p.ticketId === worker.ticketId).map((p) => p.prKey));
      const keep = new Set(mine);
      const add = (key: string): void => {
        for (const dep of s.prStack[key]?.dependsOn ?? []) if (!keep.has(dep)) (keep.add(dep), add(dep));
      };
      for (const k of mine) add(k);
      return page(all.filter((p) => keep.has(p.prKey)), offset, limit);
    }
    case 'threads': {
      if (!worker) return page(Object.values(s.intake.threads), offset, limit);
      // a scoped projection: never the other tickets that subscribe to, or read, the same thread
      const mine = Object.values(s.intake.threads)
        .filter((t) => t.subscriptions.includes(worker.ticketId) || t.context.includes(worker.ticketId))
        .map((t) => ({
          threadKey: t.threadKey,
          sourceId: t.sourceId,
          mode: t.subscriptions.includes(worker.ticketId) ? ('owner' as const) : ('context' as const),
          pending: t.pending.length,
        }));
      return page(mine, offset, limit);
    }
    case 'gpu_status': {
      if (worker) return forbidden();
      return { topology: s.leases.topology, leases: s.leases.leases.filter((l) => l.state !== 'released' && l.state !== 'expired') };
    }
    case 'policy': {
      if (id === 'current' || id === undefined) return policyView(c);
      if (id === 'history' && !worker) return page(s.policy.revisions.map((r) => ({ ...r })), offset, limit);
      return forbidden();
    }
    case 'trigger': {
      if (worker) return forbidden();
      return c.trigger(id ?? '');
    }
    case 'profiles': {
      if (worker) return forbidden();
      return Object.values(s.profiles).map((h) => {
        const latest = h.at(-1)!;
        return { id: latest.id, revision: latest.revision, description: latest.doc.description };
      });
    }
    case 'profile': {
      if (worker) return forbidden();
      return getProfile(s.profiles, id ?? '');
    }
    default:
      throw new EngineError('invalid', `unknown resource "${resource}"`);
  }
}

export { ticketStage };
