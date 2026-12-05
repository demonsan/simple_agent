// Engine methods for the daemon's own runtime (effect handlers, executor events, startup recovery). Not
// reachable from any model tool or from the CLI.
import { expireDue } from '../core/gpu-leases';
import { finishEval, invalidateEval, startEval } from '../core/intake';
import type { Trigger } from '../core/model';
import type { PolicyDocument } from '../core/policy';
import { getProfile, type WorkerProfileRevision } from '../core/profiles';
import { authorizeRepo } from '../core/repo-access';
import { endAssignment, startAssignment } from '../core/tickets';
import { MAX_EVAL_RETRIES, type EngineCore } from './core';
import type { RouterEvalContext } from './messages';
import { kvGet, kvSet } from './persist';
import { EFFECT, EngineError, type RepoSpec, type TicketInput, type TicketRecord, type TicketReport, type WorktreeInfo, type WorktreeOwnership } from './types';
import { ticketStage } from './views';

export interface EvalStart {
  evalId: string;
  threadKey: string;
  triggers: Trigger[];
  context: RouterEvalContext;
}

export interface LaunchPlan {
  ticketId: string;
  assignmentId: string;
  record: TicketRecord;
  profile: WorkerProfileRevision;
  repoSpecs: readonly RepoSpec[];
  policy: PolicyDocument;
}

export type ExitReason = 'evicted' | 'stopped' | 'crashed' | 'exited';

/** Not yet sent to the Worker. */
const unsent = (i: TicketInput): boolean => i.acceptedAt === null && i.deliveredAt === null;
/** Acknowledged by Pi but not yet known to be part of the session. */
const unconfirmed = (i: TicketInput): boolean => i.acceptedAt !== null && i.deliveredAt === null;

export class SystemApi {
  constructor(private readonly c: EngineCore) {}

  get policy(): PolicyDocument {
    return this.c.policy;
  }

  get state() {
    return this.c.s;
  }

  // ---------- Router evaluations ----------

  /**
   * Starts the Eval for a thread's pending batch and makes it THE running Router evaluation (the only one Router
   * tools may act in). `paused`: the global switch is on; `busy`: another evaluation is running (they are strictly
   * serialized); `null`: nothing to do.
   */
  beginEval(threadKey: string): EvalStart | 'paused' | 'busy' | null {
    const c = this.c;
    return c.run(() => {
      const th = c.s.intake.threads[threadKey];
      if (!th || th.evaluating || th.pending.length === 0) return null;
      if (c.policy.paused) return 'paused' as const;
      if (c.routerEval()) return 'busy' as const;
      const open = th.subscriptions.some((id) => c.s.tickets[id] && !c.s.tickets[id]!.core.ended);
      if (open) {
        c.kick(threadKey); // owners take it directly
        return null;
      }
      const evalId = c.id('E');
      const started = startEval(c.s.intake, threadKey, evalId, c.policy.versionHash, c.now());
      if (!started) return null;
      c.s = { ...c.s, intake: started.state };
      c.beginRouterEval(threadKey, evalId, started.evaluation.triggerIds);
      const s = c.s;
      const pol = c.policy;
      return {
        evalId,
        threadKey,
        triggers: started.batch,
        context: {
          evalId,
          threadKey,
          triggers: started.batch,
          tickets: Object.values(s.tickets)
            .filter((t) => !t.core.ended)
            .map((t) => ({
              id: t.core.id,
              title: t.core.title,
              shortName: t.core.shortName,
              stage: ticketStage(s, t),
              repos: t.core.repos,
              profile: `${t.core.workerProfileId}@${t.core.workerProfileRevision}`,
            })),
          profiles: Object.values(s.profiles).map((h) => ({ id: h.at(-1)!.id, revision: h.at(-1)!.revision, description: h.at(-1)!.doc.description })),
          campaigns: Object.values(s.campaigns).map((x) => ({ id: x.id, name: x.name, status: x.status })),
          repos: c.repos.map((name) => ({
            name,
            access: (Object.hasOwn(pol.repoRules, name) ? pol.repoRules[name]!.defaultAccess : 'read_only') as string,
          })),
          policy: { revision: pol.revision, paused: pol.paused },
        },
      };
    });
  }

  evalOpen(threadKey: string, evalId: string): boolean {
    return this.c.s.intake.threads[threadKey]?.evaluating?.id === evalId;
  }

  /** The Router did not decide: `timeout` retires the Eval id; `unavailable` records the outcome. The batch is re-queued. */
  failEval(threadKey: string, evalId: string, kind: 'timeout' | 'unavailable', detail: string): void {
    const c = this.c;
    c.run(() => {
      if (!this.evalOpen(threadKey, evalId)) return;
      if (kind === 'timeout') {
        c.s = { ...c.s, intake: invalidateEval(c.s.intake, threadKey, evalId, 'timeout', c.now()) };
      } else {
        const done = finishEval(c.s.intake, {
          threadKey,
          evalId,
          kind: 'unavailable',
          decisionId: c.id('D'),
          reason: { detail },
          now: c.now(),
        });
        c.s = { ...c.s, intake: done.state };
      }
      const th = c.s.intake.threads[threadKey]!;
      if (th.expiredCount >= MAX_EVAL_RETRIES) {
        const first = th.pending[0] ? c.s.intake.triggers[th.pending[0]] : undefined;
        if (first) c.receipt(`${first.sourceId}:${first.id}`, 'attention', `The Router could not decide ${threadKey} (${detail}); asking again may help.`);
      }
      c.kick(threadKey);
    });
  }

  // ---------- launching and delivering ----------

  launchPlan(ticketId: string): LaunchPlan | null {
    const c = this.c;
    const rec = Object.hasOwn(c.s.tickets, ticketId) ? c.s.tickets[ticketId] : undefined;
    if (!rec || rec.core.ended) return null;
    const cur = rec.core.assignments.at(-1);
    if (!cur || cur.state !== 'pending') return null;
    return {
      ticketId,
      assignmentId: cur.id,
      record: rec,
      profile: getProfile(c.s.profiles, rec.core.workerProfileId, rec.core.workerProfileRevision),
      repoSpecs: rec.extra.repoSpecs,
      policy: c.policy,
    };
  }

  /**
   * The repos this ticket may be provisioned and started with RIGHT NOW. The policy may have been tightened since
   * the ticket was accepted, so this runs before worktrees are created and before a Worker is started or resumed.
   */
  authorizeLaunch(ticketId: string): { ok: true } | { ok: false; reason: string } {
    const c = this.c;
    const rec = c.ticket(ticketId);
    for (const spec of rec.extra.repoSpecs) {
      const auth = authorizeRepo(c.policy, rec.core.mandate, spec.repo);
      if (!auth.ok) return { ok: false, reason: `policy revision ${c.policy.revision}: ${auth.reason}` };
    }
    return { ok: true };
  }

  /** Newly forbidden work does not start: the assignment ends and a person sees a `blocked` report. */
  launchBlocked(ticketId: string, assignmentId: string, reason: string): void {
    const c = this.c;
    c.run(() => {
      const rec = c.openTicket(ticketId);
      if (rec.core.assignments.at(-1)?.id === assignmentId) c.putCore(ticketId, endAssignment(rec.core, assignmentId, c.now(), `launch blocked: ${reason}`));
      this.syntheticReport(ticketId, 'blocked', `Worker not started: ${reason}`);
    });
  }

  /** Branch ownership is recorded BEFORE a branch is created (only an owned branch is ever re-attached). */
  recordWorktreeIntent(ticketId: string, intent: Record<string, WorktreeOwnership>): void {
    const c = this.c;
    c.run(() => {
      const rec = c.ticket(ticketId);
      const merged: Record<string, WorktreeOwnership> = { ...rec.extra.worktreeIntent };
      for (const [repo, i] of Object.entries(intent)) if (!Object.hasOwn(merged, repo)) merged[repo] = i;
      c.patchExtra(ticketId, { worktreeIntent: merged });
    });
  }

  recordWorkspace(ticketId: string, workspaceDir: string, worktrees: Record<string, WorktreeInfo>): void {
    const c = this.c;
    c.run(() => {
      c.putTicket({ ...c.ticket(ticketId), workspaceDir, worktrees });
    });
  }

  /** The Worker process could not be set up: end the assignment and surface a `failed` report to a person. */
  launchFailed(ticketId: string, assignmentId: string, reason: string): void {
    const c = this.c;
    c.run(() => {
      const rec = c.openTicket(ticketId);
      if (rec.core.assignments.at(-1)?.id === assignmentId) c.putCore(ticketId, endAssignment(rec.core, assignmentId, c.now(), `launch failed: ${reason}`));
      this.syntheticReport(ticketId, 'failed', `Worker launch failed: ${reason}`);
    });
  }

  private syntheticReport(ticketId: string, state: TicketReport['state'], summary: string): void {
    const c = this.c;
    const rec = c.ticket(ticketId);
    const seq = rec.extra.nextSeq;
    c.patchExtra(ticketId, {
      reports: [...rec.extra.reports, { seq, state, summary, humanAction: null, prKeys: [], replyToTriggerId: null, at: c.now() }],
      nextSeq: seq + 1,
    });
    c.receipt(`ticket:${ticketId}`, state, summary, ticketId);
  }

  assignmentStarted(ticketId: string, assignmentId: string, sessionFile: string | null): void {
    const c = this.c;
    c.run(() => {
      const rec = c.openTicket(ticketId);
      c.putTicket({ ...rec, core: startAssignment(rec.core, assignmentId, c.now()), sessionFile: sessionFile ?? rec.sessionFile });
      c.replayUnconfirmed(ticketId, assignmentId); // whatever another (replaced) assignment only acknowledged is this one's to send
      c.enqueue(EFFECT.delivery, ticketId, {});
    });
  }

  pendingInputs(ticketId: string): { rec: TicketRecord; inputs: TicketInput[] } | null {
    const rec = Object.hasOwn(this.c.s.tickets, ticketId) ? this.c.s.tickets[ticketId] : undefined;
    if (!rec || rec.core.ended) return null;
    return { rec, inputs: rec.extra.inputs.filter(unsent).sort((a, b) => a.seq - b.seq) };
  }

  /** Is `assignmentId` the ticket's current, running assignment (events and acks of any other one are stale)? */
  private isCurrentRunning(rec: TicketRecord | undefined, assignmentId: string): rec is TicketRecord {
    const cur = rec?.core.assignments.at(-1);
    return !!rec && !rec.core.ended && cur?.id === assignmentId && cur.state === 'running';
  }

  /**
   * Pi acknowledged the message over RPC. That is only an in-memory queue entry of the Worker process: the input
   * stays replayable until it is confirmed (`inputsConfirmed`). `handled`: Pi consumed it without a run.
   */
  inputAccepted(ticketId: string, inputId: string, assignmentId: string, handled = false, unverified = false): void {
    const c = this.c;
    c.run(() => {
      const rec = c.s.tickets[ticketId];
      if (!this.isCurrentRunning(rec, assignmentId)) return;
      const now = c.now();
      c.putTicket({
        ...rec,
        extra: {
          ...rec.extra,
          inputs: rec.extra.inputs.map((i) => {
            // an input already confirmed (the confirmation can overtake the acknowledgement) is never downgraded
            if (i.id !== inputId || i.deliveredAt !== null) return i;
            // `unverified` (the RPC timed out): no settle can ever correlate with it (`acceptedSeq` null), only its own text
            // found in the session file (`inputsConfirmed`) confirms it; otherwise it is replayed after a restart
            return { ...i, acceptedAt: now, acceptedAssignmentId: assignmentId, acceptedSeq: unverified ? null : rec.extra.settleSeq, ...(handled ? { deliveredAt: now } : {}) };
          }),
          deliveryFailed: null,
        },
      });
    });
  }

  /**
   * Inputs of `assignmentId` that are DURABLY in the Worker's session: the specific user messages were found in the
   * session file (the executor verifies that, `message_end` alone comes before the file is written). A confirmation
   * may overtake the acknowledgement of the same prompt, so an unsent input of this assignment's process counts too.
   * Never across assignments.
   */
  inputsConfirmed(ticketId: string, assignmentId: string, inputIds: readonly string[]): void {
    const c = this.c;
    c.run(() => {
      const rec = c.s.tickets[ticketId];
      if (!this.isCurrentRunning(rec, assignmentId)) return;
      const now = c.now();
      const hit = (i: TicketInput): boolean =>
        inputIds.includes(i.id) && i.deliveredAt === null && (i.acceptedAt === null || i.acceptedAssignmentId === assignmentId);
      if (!rec.extra.inputs.some(hit)) return;
      c.patchExtra(ticketId, {
        inputs: rec.extra.inputs.map((i) =>
          hit(i) ? { ...i, acceptedAt: i.acceptedAt ?? now, acceptedAssignmentId: assignmentId, acceptedSeq: i.acceptedSeq ?? rec.extra.settleSeq, deliveredAt: now } : i,
        ),
      });
    });
  }

  /** A turn began (`agent_start`): fenced by assignment, so a late event of a replaced process changes nothing. */
  turnStarted(ticketId: string, assignmentId: string): void {
    const c = this.c;
    c.run(() => {
      const rec = c.s.tickets[ticketId];
      if (this.isCurrentRunning(rec, assignmentId) && !rec.extra.turnActive) c.patchExtra(ticketId, { turnActive: true });
    });
  }

  deliveryFailed(ticketId: string, error: string): void {
    const c = this.c;
    c.run(() => {
      if (!c.s.tickets[ticketId]) return;
      c.patchExtra(ticketId, { deliveryFailed: { at: c.now(), error: error.slice(0, 500) } });
      c.receipt(`ticket:${ticketId}`, 'delivery', `Could not deliver messages to the Worker: ${error}`, ticketId);
    });
  }

  /**
   * `agent_settled`. A run that COMPLETED (not aborted) drained the queue, so what this assignment's process
   * acknowledged BEFORE the settle is in its session; what was acknowledged after it (a late reply to a prompt) is not
   * proven. An ABORTED run proves nothing: its unconfirmed inputs go back to unsent and are sent again.
   * Fenced like `turnStarted`.
   */
  turnSettled(ticketId: string, assignmentId: string, aborted = false): void {
    const c = this.c;
    c.run(() => {
      const rec = c.s.tickets[ticketId];
      if (!this.isCurrentRunning(rec, assignmentId)) return;
      const now = c.now();
      const seq = rec.extra.settleSeq;
      c.putTicket({
        ...rec,
        extra: {
          ...rec.extra,
          turnActive: false,
          settleSeq: seq + 1,
          inputs: rec.extra.inputs.map((i) => {
            if (!unconfirmed(i) || i.acceptedAssignmentId !== assignmentId) return i;
            if (aborted) return { ...i, acceptedAt: null, acceptedAssignmentId: null, acceptedSeq: null };
            return i.acceptedSeq === seq ? { ...i, deliveredAt: now } : i;
          }),
        },
      });
      if (aborted && c.ticket(ticketId).extra.inputs.some((i) => i.acceptedAt === null && i.deliveredAt === null)) c.enqueue(EFFECT.delivery, ticketId, {});
    });
  }

  // ---------- Worker process lifecycle ----------

  /**
   * The Worker process of `assignmentId` is gone. A late event for an older assignment (a replaced Worker) is
   * ignored. Unexpected exits relaunch with a recovery note, up to three times in a row.
   */
  workerExited(ticketId: string, assignmentId: string, reason: ExitReason): void {
    const c = this.c;
    c.run(() => {
      const rec = c.s.tickets[ticketId];
      if (!rec) return;
      const cur = rec.core.assignments.at(-1);
      if (!cur || cur.id !== assignmentId || cur.state === 'ended') return;
      const wasTurn = rec.extra.turnActive;
      c.putTicket({ ...rec, core: endAssignment(rec.core, assignmentId, c.now(), `worker ${reason}`), extra: { ...rec.extra, turnActive: false } });
      c.replayUnconfirmed(ticketId);
      if (c.ticket(ticketId).core.ended) return;
      const hasUndelivered = c.ticket(ticketId).extra.inputs.some((i) => i.deliveredAt === null);
      if (reason === 'crashed' || reason === 'exited') {
        const crashes = rec.extra.crashCount + 1;
        c.patchExtra(ticketId, { crashCount: crashes });
        if (crashes >= 3) {
          this.syntheticReport(ticketId, 'failed', `Worker process exited unexpectedly ${crashes} times in a row; not restarting automatically.`);
          return;
        }
        if (wasTurn || hasUndelivered) {
          c.addInput(ticketId, {
            kind: 'recovery',
            text: 'Your process exited unexpectedly while you were working. Your session was resumed. Check the worktree (git status), then continue and report with sa_report.',
            human: false,
          });
        }
      } else if (hasUndelivered) {
        c.ensureLive(ticketId);
      }
    });
  }

  /**
   * Daemon restart: every assignment that was live belonged to a process that no longer exists. Interrupted
   * ones (a turn was active) restart with a recovery note; idle ones resume lazily on their next input.
   */
  recoverOnStart(): { restarted: string[] } {
    const c = this.c;
    return c.run(() => {
      const restarted: string[] = [];
      for (const rec of Object.values(c.s.tickets)) {
        if (rec.core.ended) continue;
        const id = rec.core.id;
        const cur = rec.core.assignments.at(-1);
        if (cur?.state === 'running') {
          const wasTurn = rec.extra.turnActive;
          c.putTicket({ ...rec, core: endAssignment(rec.core, cur.id, c.now(), 'daemon restarted'), extra: { ...rec.extra, turnActive: false } });
          c.replayUnconfirmed(id); // acknowledged by the old process but never confirmed: replay by id
          const undelivered = c.ticket(id).extra.inputs.some((i) => i.deliveredAt === null);
          if (wasTurn) {
            c.addInput(id, {
              kind: 'recovery',
              text: 'The daemon restarted while you were working. Your session was resumed. Check the worktree (git status), then continue and report with sa_report.',
              human: false,
            });
            restarted.push(id);
          } else if (undelivered) c.ensureLive(id);
        } else if (cur?.state === 'pending') {
          c.enqueue(EFFECT.launch, id, { assignmentId: cur.id });
        } else if (rec.extra.inputs.some((i) => i.deliveredAt === null)) c.ensureLive(id);
      }
      for (const th of Object.values(c.s.intake.threads)) {
        if (th.evaluating) c.s = { ...c.s, intake: invalidateEval(c.s.intake, th.threadKey, th.evaluating.id, 'policy_changed', c.now()) };
      }
      // interrupted Evals are re-queued without counting as Router failures (invalidated like a policy restart)
      c.kickAll();
      return { restarted };
    });
  }

  // ---------- GPU ----------

  /** Expires due leases (they start releasing, per the fence) and tells their tickets. */
  sweepLeases(): string[] {
    const c = this.c;
    return c.run(() => {
      const before = new Set(c.s.leases.leases.filter((l) => l.state === 'releasing').map((l) => l.id));
      c.s = { ...c.s, leases: expireDue(c.s.leases, c.now()) };
      const expired = c.s.leases.leases.filter((l) => l.state === 'releasing' && !before.has(l.id));
      for (const l of expired) {
        const rec = c.s.tickets[l.ticketId];
        if (rec && !rec.core.ended) {
          c.addInput(l.ticketId, { kind: 'gpu_expired', text: `GPU lease ${l.id} (${l.targetId}/${l.slotName}) expired and is being released. Stop using those GPUs.`, human: false });
        }
      }
      return expired.map((l) => l.id);
    });
  }

  leaseGranted(leaseId: string): void {
    const c = this.c;
    c.run(() => {
      const lease = c.s.leases.leases.find((l) => l.id === leaseId);
      const rec = lease ? c.s.tickets[lease.ticketId] : undefined;
      if (!lease || lease.state !== 'active' || !rec || rec.core.ended) return;
      c.addInput(lease.ticketId, {
        kind: 'gpu_granted',
        text: `GPU lease ${lease.id} was granted: ${lease.targetId}/${lease.slotName} (GPUs ${lease.gpus.join(',')})${lease.expiresAt ? `, expires at ${new Date(lease.expiresAt).toISOString()}` : ''}.`,
        human: false,
      });
    });
  }

  /** An open ticket without a live assignment gets one (and a launch). */
  ensureLive(ticketId: string): void {
    const c = this.c;
    c.run(() => {
      if (c.s.tickets[ticketId] && !c.s.tickets[ticketId]!.core.ended) c.ensureLive(ticketId);
    });
  }

  /** A non-human context message for a Worker (e.g. an auto-cancelled dialog). */
  notifyWorker(ticketId: string, text: string): void {
    const c = this.c;
    c.run(() => {
      if (c.s.tickets[ticketId] && !c.s.tickets[ticketId]!.core.ended) c.addInput(ticketId, { kind: 'note', text, human: false });
    });
  }

  // ---------- misc ----------

  ticketEnded(ticketId: string): boolean {
    const rec = this.c.s.tickets[ticketId];
    return !rec || rec.core.ended !== null;
  }

  routerSessionId(): string {
    const c = this.c;
    const existing = kvGet<{ id: string }>(c.store, 'router.session');
    if (existing) return existing.id;
    const id = c.uuid();
    c.store.atomic((tx) => kvSet(tx, 'router.session', { id }, c.now()));
    return id;
  }

  requireTicket(ticketId: string): TicketRecord {
    const rec = this.c.s.tickets[ticketId];
    if (!rec) throw new EngineError('not_found', `ticket ${ticketId} not found`);
    return rec;
  }
}
