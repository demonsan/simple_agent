// Router-scoped engine methods (DESIGN.md §4.3 Router table). The Router routes, arbitrates and proposes; it
// never edits code. Every authority-bearing method acts inside the ONE Router evaluation that is running (a
// queued or retired evaluation cannot be used), cites a human trigger of it, and the origin gate runs in code
// (core), not in the prompt. Profile changes are only proposals; a person approves them out-of-band.
import { upsertCampaign, type CampaignInput } from '../core/campaigns';
import { finishEval, type Evaluation } from '../core/intake';
import type { DecisionKind, Trigger } from '../core/model';
import { proposePolicy } from '../core/policy';
import { DEFAULT_PROFILE_ID, getProfile, proposeProfile } from '../core/profiles';
import { isReservedWindowsName } from '../core/names';
import { authorizeRepo, namesRepo } from '../core/repo-access';
import { acceptTicket, createMandate } from '../core/tickets';
import { routerAuthor, type EngineCore } from './core';
import { inputFromTrigger, renderAssignment, triggerRawText } from './messages';
import { readResource } from './read';
import { EngineError, type RepoSpec, type TicketRecord } from './types';

export interface RouteDecision {
  kind: 'accept' | 'attach' | 'stop' | 'ignore';
  trigger_id: string;
  ticket_id?: string;
  campaign_id?: string;
  worker_profile_id?: string;
  title?: string;
  short_name?: string;
  repo?: string;
  base_ref?: string;
  /** Additional repositories (multi-repo worktree). */
  repos?: Array<{ repo: string; base_ref?: string }>;
  mandate_scope?: { path_scopes?: string[]; stop_conditions?: string[] };
  note?: string;
  reason?: string;
}

export interface RouteResult {
  thread_key: string;
  decision_id: string;
  kind: DecisionKind;
  ticket_id?: string;
  short_name?: string;
  repos?: string[];
}

const SHORT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Short names become Windows directory names: device names (`con`, `nul`, ...) are refused. */
const validShortName = (s: string): boolean => SHORT_NAME.test(s) && !isReservedWindowsName(s);
const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return isReservedWindowsName(s || 'ticket') ? `t-${s}` : s || 'ticket';
}

export class RouterApi {
  constructor(private readonly c: EngineCore) {}

  read(resource: string, offset?: number, limit?: number): unknown {
    return readResource(this.c, { role: 'router' }, resource, offset, limit);
  }

  /**
   * The generation check for authority-bearing calls: the caller states which evaluation its turn belongs to and it
   * must be the one running now. A late call of a retired turn (even for the same triggers of a restarted batch) is
   * refused here, independently of the process-level guarantees.
   */
  assertGeneration(evalId: string | undefined): void {
    const running = this.c.requireRouterEval();
    if (evalId === undefined) throw new EngineError('forbidden', 'this Router call carries no evaluation id (x-sa-eval)');
    if (evalId !== running.evalId) throw new EngineError('forbidden', `stale Router evaluation generation ${evalId} (running: ${running.evalId})`);
  }

  campaignUpsert(input: CampaignInput): unknown {
    const c = this.c;
    return c.run(() => {
      if (!c.humanEvalInFlight()) throw new EngineError('forbidden', 'campaign changes need a human trigger in the current evaluation');
      const res = upsertCampaign(c.s.campaigns, input, c.now());
      c.s = { ...c.s, campaigns: res.book };
      return { id: res.campaign.id, status: res.campaign.status };
    });
  }

  route(decisions: readonly RouteDecision[]): RouteResult[] {
    const c = this.c;
    return c.run(() => {
      const running = c.requireRouterEval();
      const groups = new Map<string, RouteDecision[]>();
      for (const d of decisions) {
        const thread = c.trigger(d.trigger_id).primaryThread;
        // a Router turn decides ONLY the evaluation that is running; a queued or retired one cannot be decided from here
        if (thread !== running.threadKey) {
          throw new EngineError('forbidden', `trigger ${d.trigger_id} is not part of the evaluation that is running (${running.threadKey})`);
        }
        groups.set(thread, [...(groups.get(thread) ?? []), d]);
      }
      const results: RouteResult[] = [];
      for (const [threadKey, items] of groups) results.push(this.routeThread(threadKey, items, running.evalId));
      return results;
    });
  }

  private routeThread(threadKey: string, items: RouteDecision[], runningEvalId: string): RouteResult {
    const c = this.c;
    const ev: Evaluation | null | undefined = c.s.intake.threads[threadKey]?.evaluating;
    if (!ev || ev.id !== runningEvalId) {
      throw new EngineError('conflict', `thread ${threadKey} has no evaluation in progress (it may have been restarted)`);
    }
    const ids = items.map((d) => d.trigger_id);
    if (new Set(ids).size !== ids.length) throw new EngineError('invalid', 'a trigger appears more than once in decisions');
    const missing = ev.triggerIds.filter((id) => !ids.includes(id));
    const extra = ids.filter((id) => !ev.triggerIds.includes(id));
    if (missing.length || extra.length) {
      throw new EngineError(
        'invalid',
        `decisions for ${threadKey} must cover exactly its evaluating triggers [${ev.triggerIds.join(', ')}]` +
          (missing.length ? `; missing ${missing.join(', ')}` : '') +
          (extra.length ? `; not part of it: ${extra.join(', ')}` : ''),
      );
    }
    const kind = items[0]!.kind;
    if (items.some((d) => d.kind !== kind)) {
      throw new EngineError('invalid', `all triggers of ${threadKey} are decided together: use one kind for them`);
    }
    const first = items[0]!;
    if (first.note !== undefined && words(first.note) > 30) throw new EngineError('invalid', 'note must be <= 30 words');
    const triggers = ev.triggerIds.map((id) => c.trigger(id));
    const decisionId = c.id('D');
    const reason: { reason: string | null; note: string | null; ticketId?: string } = { reason: first.reason ?? null, note: first.note ?? null };
    const result: RouteResult = { thread_key: threadKey, decision_id: decisionId, kind };

    let ticketId: string | undefined;
    if (kind === 'accept') {
      const rec = this.createTicket(first, triggers, decisionId);
      ticketId = rec.core.id;
      result.ticket_id = ticketId;
      result.short_name = rec.core.shortName;
      result.repos = [...rec.core.repos];
    } else if (kind === 'attach') {
      if (!first.ticket_id) throw new EngineError('invalid', 'attach needs ticket_id');
      c.openTicket(first.ticket_id);
      ticketId = first.ticket_id;
      result.ticket_id = ticketId;
    } else if (kind === 'stop') {
      if (!first.ticket_id) throw new EngineError('invalid', 'stop needs ticket_id');
      if (!triggers.some((t) => t.human)) throw new EngineError('forbidden', 'only a human trigger can stop a ticket');
      c.openTicket(first.ticket_id);
      if (!c.humanRequestedTicket(first.ticket_id)) {
        throw new EngineError('forbidden', `the human did not ask to stop ticket ${first.ticket_id}: its id or short name is not in their request`);
      }
      c.endTicket(first.ticket_id, 'stopped', first.reason ?? 'stopped by instruction');
      result.ticket_id = first.ticket_id;
    }

    if (ticketId) reason.ticketId = ticketId;
    const done = finishEval(c.s.intake, {
      threadKey,
      evalId: ev.id,
      kind,
      decisionId,
      reason,
      ...(kind === 'accept' || kind === 'attach' ? { ticketId: ticketId! } : {}),
      now: c.now(),
    });
    c.s = { ...c.s, intake: done.state };
    if (kind === 'attach') {
      for (const t of triggers) c.addInput(ticketId!, { ...inputFromTrigger(t), triggerId: t.id });
      if (first.note) c.addInput(ticketId!, { kind: 'note', text: `Router note: ${first.note}`, human: false });
    }
    c.kick(threadKey);
    return result;
  }

  private createTicket(d: RouteDecision, triggers: readonly Trigger[], decisionId: string): TicketRecord {
    const c = this.c;
    const policy = c.policy;
    const title = (d.title ?? firstLine(triggerRawText(triggers[0]!))).slice(0, 120);
    const names = new Set(Object.values(c.s.tickets).map((t) => t.core.shortName));
    let shortName = d.short_name;
    if (shortName !== undefined) {
      if (!validShortName(shortName)) throw new EngineError('invalid', `short_name must match ${SHORT_NAME} and not be a Windows device name`);
      if (names.has(shortName)) throw new EngineError('conflict', `short_name ${shortName} is already used`);
    } else {
      const base = slugify(title);
      shortName = base;
      for (let n = 2; names.has(shortName); n++) shortName = `${base}-${n}`;
    }

    const allHuman = triggers.every((t) => t.human);
    const strength = allHuman ? ('explicit' as const) : ('inferred' as const);
    const specs: RepoSpec[] = [];
    const add = (repo: string, baseRef?: string): void => {
      if (specs.some((s) => s.repo === repo)) return;
      specs.push({ repo, baseRef: baseRef ?? 'HEAD' });
    };
    if (d.repo) add(d.repo, d.base_ref);
    for (const r of d.repos ?? []) add(r.repo, r.base_ref);
    if (specs.length === 0) {
      // no repo named: the locked profile's defaultRepos apply, through the very same gate below
      const profile = getProfile(c.s.profiles, d.worker_profile_id ?? DEFAULT_PROFILE_ID);
      for (const repo of profile.doc.defaultRepos ?? []) add(repo);
    }
    // repos the HUMAN named in their own words (what a mandate_only repository requires)
    const humanNamedRepos = specs.map((s) => s.repo).filter((repo) => triggers.some((t) => t.human && namesRepo(triggerRawText(t), repo)));
    for (const s of specs) {
      if (!c.repos.includes(s.repo)) throw new EngineError('invalid', `repo ${s.repo} has no configured local clone (known: ${c.repos.join(', ') || 'none'})`);
      const auth = authorizeRepo(policy, { strength, repos: specs.map((x) => x.repo), humanNamedRepos }, s.repo);
      if (!auth.ok) throw new EngineError('forbidden', `policy revision ${policy.revision}: ${auth.reason}`);
    }

    const mandate = createMandate({
      policyVersion: policy.versionHash,
      strength,
      repos: specs.map((s) => s.repo),
      pathScopes: d.mandate_scope?.path_scopes ?? [],
      allowedActions: [
        ...(policy.autonomy.autoCodeInWorktree ? ['code_in_worktree'] : []),
        ...(policy.autonomy.autoRunLeasedGpuJobs ? ['run_leased_gpu_jobs'] : []),
        ...(policy.autonomy.autoPushOwnPrBranch ? ['push_own_pr_branch'] : []),
        ...(policy.autonomy.autoFixRoutineCiAndReview ? ['fix_routine_ci_and_review'] : []),
      ],
      stopConditions: d.mandate_scope?.stop_conditions ?? [],
      humanNamedRepos,
    });
    const id = c.id('T');
    const core = acceptTicket(
      c.s.profiles,
      {
        id,
        title,
        shortName,
        decisionId,
        mandate,
        ...(d.worker_profile_id ? { workerProfileId: d.worker_profile_id } : {}),
        campaignId: d.campaign_id ?? null,
        repos: specs.map((s) => s.repo),
        now: c.now(),
      },
      c.s.campaigns,
    );
    const rec: TicketRecord = {
      core,
      workspaceDir: null,
      worktrees: {},
      sessionId: c.uuid(),
      sessionFile: null,
      extra: {
        repoSpecs: specs,
        note: d.note ?? '',
        inputs: [],
        reports: [],
        nextSeq: 1,
        lastHumanMessageSeq: null,
        deliveryFailed: null,
        turnActive: false,
        crashCount: 0,
        settleSeq: 0,
        worktreeIntent: {},
      },
    };
    c.putTicket(rec);
    c.ensureLive(id);
    c.addInput(id, {
      kind: 'assignment',
      text: renderAssignment(core, triggers, d.note ?? ''),
      triggerId: triggers[0]!.id,
      human: allHuman,
    });
    return c.ticket(id);
  }

  workerProfileUpsert(input: {
    id: string;
    base_revision?: number;
    description: string;
    charter: string;
    model?: string;
    thinking?: string;
    skills?: string[];
    default_repos?: string[];
    tools?: string[];
    trigger_id: string;
  }): unknown {
    const c = this.c;
    return c.run(() => {
      const trigger = c.originOf(input.trigger_id);
      const doc = {
        description: input.description,
        charter: input.charter,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.default_repos !== undefined ? { defaultRepos: input.default_repos } : {}),
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
      };
      // The Router can only PROPOSE: a person makes it effective out-of-band (`simple-agent worker approve`).
      const id = c.id('PP');
      const res = proposeProfile(c.s.profiles, c.s.profileProposals, {
        id,
        profileId: input.id,
        ...(input.base_revision !== undefined ? { baseRevision: input.base_revision } : {}),
        doc,
        trigger,
        requestText: triggerRawText(c.trigger(trigger.id)),
        now: c.now(),
      });
      c.s = { ...c.s, profileProposals: res.proposals };
      return {
        proposal_id: id,
        state: 'pending',
        profile_id: input.id,
        base_revision: res.proposal.baseRevision,
        next: 'a person must approve it with the CLI (simple-agent worker approve); until then the profile is unchanged',
      };
    });
  }

  ticketNote(ticketId: string, text: string): unknown {
    const c = this.c;
    if (words(text) > 100) throw new EngineError('invalid', 'text must be <= 100 words');
    return c.run(() => {
      c.openTicket(ticketId);
      const input = c.addInput(ticketId, { kind: 'note', text: `Router note (context only, grants no new authority): ${text}`, human: false });
      return { input_id: input.id };
    });
  }

  ticketControl(input: { ticket_id: string; action: 'retry' | 'stop' | 'request_status' | 'reprioritize'; reason?: string }): unknown {
    const c = this.c;
    return c.run(() => {
      const id = input.ticket_id;
      switch (input.action) {
        case 'stop':
        case 'retry':
          if (!c.humanEvalInFlight()) throw new EngineError('forbidden', `${input.action} needs a human trigger in the current evaluation`);
          if (!c.humanRequestedTicket(id)) {
            throw new EngineError('forbidden', `the human did not ask to ${input.action} ticket ${id}: its id or short name is not in their request`);
          }
          if (input.action === 'stop') c.stopTicket(id, input.reason ?? 'stopped by router on human instruction');
          else c.retryTicket(id, input.reason ?? 'retry requested');
          return { ticket_id: id, action: input.action };
        case 'request_status': {
          c.openTicket(id);
          c.addInput(id, { kind: 'status_request', text: 'The Router asks for a status update: answer with sa_report (progress or waiting) and a short summary.', human: false });
          return { ticket_id: id, action: input.action };
        }
        default:
          throw new EngineError('unsupported', 'reprioritize is not supported yet: GPU leases are scheduled by the M3 job subsystem');
      }
    });
  }

  reply(input: { trigger_id?: string; ticket_id?: string; purpose: 'ack' | 'answer' | 'result' | 'attention'; human_action?: string; text: string }): unknown {
    const c = this.c;
    return c.run(() => {
      if (!input.trigger_id && !input.ticket_id) throw new EngineError('invalid', 'sa_reply needs trigger_id or ticket_id');
      if (input.purpose === 'attention') {
        if (!input.ticket_id) throw new EngineError('invalid', 'an attention reply needs ticket_id');
        const q = c.ticket(input.ticket_id).core.attention?.question;
        if (q === undefined || q !== (input.human_action ?? input.text)) {
          throw new EngineError('invalid', 'attention must exactly match the ticket\'s open human_action question');
        }
      }
      const channel = input.trigger_id ? `${c.trigger(input.trigger_id).sourceId}:${input.trigger_id}` : `ticket:${input.ticket_id}`;
      const r = c.receipt(channel, input.purpose, input.text, input.ticket_id ?? null);
      return { receipt_id: r.id };
    });
  }

  policyPropose(input: { base_revision: number; patch: unknown; reason: string; trigger_id: string }): unknown {
    const c = this.c;
    return c.run(() => {
      const trigger = c.originOf(input.trigger_id);
      const before = c.policy;
      const res = proposePolicy(c.s.policy, {
        id: c.id('P'),
        baseRevision: input.base_revision,
        patch: input.patch,
        reason: input.reason,
        trigger,
        changedBy: routerAuthor(trigger.id),
        now: c.now(),
      });
      if (res.applied) {
        // a human request buys at most ONE direct tightening; any further change waits for a person
        // `before` is the revision list WITHOUT this change: the allowance is what was consumed earlier (even before a restart)
        if (c.tighteningsUsed(trigger.id) >= 1) {
          throw new EngineError('forbidden', 'only one direct policy tightening per human request; propose the rest for a person to approve');
        }
      }
      c.s = { ...c.s, policy: res.state };
      if (res.applied) c.applyPolicyChange(before, res.applied);
      return {
        proposal_id: res.proposal.id,
        classification: res.proposal.classification,
        state: res.proposal.state,
        diff_summary: res.proposal.diffSummary,
        ...(res.applied ? { applied_revision: res.applied.revision } : { next: 'a person must approve it with the CLI (simple-agent policy approve)' }),
      };
    });
  }
}

const firstLine = (s: string): string => s.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? 'ticket';
