// Effect handlers: the daemon's side effects, dispatched after the engine's transaction committed.
//   assessment  ask the Router to decide a thread's pending batch
//   launch      worktrees -> prompt file -> Worker process (resumed from its session file when it has one)
//   delivery    hand queued inputs to the running Worker (turn slots, steer/follow-up)
//   teardown    stop the Worker of an ended ticket
//   gpu_grant   wake a Worker whose queued lease was granted
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Engine } from '../engine';
import { nudgePrompt, renderEvalPrompt, renderInputForDelivery, SKIP_MODEL_CHECK } from '../engine/messages';
import { EFFECT, type TicketRecord } from '../engine/types';
import type { LaunchPlan } from '../engine/system-api';
import { Later, type EffectHandler } from '../store/effects';
import { NoCapacityError, RouterTimeoutError, type PiExecutor } from './pi-executor';
import type { WorktreeManager } from './worktree';

export interface DispatchDeps {
  engine: Engine;
  executor: PiExecutor;
  worktrees: WorktreeManager;
  stateDir: string;
  /** Directory holding `router.md` and `worker-overlay.md`. */
  promptsDir: string;
  log: (msg: string) => void;
  /** Requests a Passes run (used when background work finishes). */
  wake: () => void;
  /** The daemon is shutting down: background handlers must not write state or start processes any more. */
  isClosing: () => boolean;
}

const POLL_MS = 250;

interface Run {
  generation: number;
  done: boolean;
  failed: boolean;
  error: unknown;
}

/**
 * Passes dispatches one effect at a time, but a Router evaluation or a Worker cold start takes seconds to minutes.
 * The wrapped handler runs in the background per effect key while the effect stays queued (crash-safe: a restart
 * simply runs it again); each dispatch only polls (`Later`) until the run is done, then completes or rethrows.
 * A newer generation of the same key (the effect was re-enqueued) waits for the older run to finish first.
 */
function background(handler: EffectHandler, wake: () => void, active: Set<Promise<unknown>>): EffectHandler {
  const runs = new Map<string, Run>();
  const start = (effect: Parameters<EffectHandler>[0]): void => {
    const run: Run = { generation: effect.generation, done: false, failed: false, error: null };
    runs.set(effect.key, run);
    const p: Promise<unknown> = Promise.resolve()
      .then(() => handler(effect))
      .catch((err: unknown) => {
        run.failed = true;
        run.error = err;
      })
      .finally(() => {
        run.done = true;
        active.delete(p);
        setTimeout(wake, POLL_MS + 20).unref();
      });
    active.add(p);
  };
  return (effect) => {
    const run = runs.get(effect.key);
    if (!run) {
      start(effect);
      throw new Later(POLL_MS);
    }
    if (!run.done) throw new Later(POLL_MS);
    runs.delete(effect.key);
    if (run.generation !== effect.generation) {
      start(effect); // the finished run was for an older generation of this effect
      throw new Later(POLL_MS);
    }
    if (run.failed) throw run.error;
  };
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The policy no longer allows this launch (checked right before a side effect). */
class LaunchBlockedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'LaunchBlockedError';
  }
}

/** The assignment this launch was for is gone (ticket stopped, retried, daemon closing). */
class LaunchSupersededError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'LaunchSupersededError';
  }
}

/** The appended system prompt of a Worker: generic overlay + ticket facts + the profile's charter. */
export function composeWorkerPrompt(overlay: string, plan: LaunchPlan, workspaceDir: string, worktrees: TicketRecord['worktrees']): string {
  const { record, profile, policy } = plan;
  const t = record.core;
  const lines = [
    overlay.trim(),
    '',
    `## Ticket ${t.id}: ${t.title}`,
    `${SKIP_MODEL_CHECK} You are running unattended as the dedicated SuperAgent for Ticket ${t.id}.`,
    `- short name: ${t.shortName}; workspace: ${workspaceDir}`,
    ...Object.entries(worktrees).map(([repo, w]) => `- worktree ${repo}: ${w.path} (branch ${w.branch}, from ${w.baseRef})`),
    ...(Object.keys(worktrees).length === 0 ? ['- no repositories: this ticket has only a scratch workspace'] : []),
    '',
    `## Mandate (policy revision ${policy.revision})`,
    `- repos: ${t.mandate.repos.join(', ') || 'none'}`,
    `- path scopes: ${t.mandate.pathScopes.join(', ') || 'whole worktrees'}`,
    `- allowed actions: ${t.mandate.allowedActions.join(', ') || 'none'}`,
    `- stop conditions: ${t.mandate.stopConditions.join(', ') || 'none'}`,
    `- always needs a person: ${policy.autonomy.requireHumanApproval.join(', ') || 'nothing'}`,
    ...policy.rules.filter((r) => r.enabled).map((r) => `- rule ${r.name}: ${r.instruction}`),
  ];
  if (profile.doc.charter.trim()) lines.push('', `## Direction (worker profile ${profile.id}@${profile.revision})`, profile.doc.charter.trim());
  return `${lines.join('\n')}\n`;
}

export interface Handlers {
  handlers: Record<string, EffectHandler>;
  /** Resolves when no background handler run is in flight (shutdown waits for it, up to a cap). */
  idle(): Promise<void>;
}

export function createHandlers(d: DispatchDeps): Handlers {
  const { engine, executor } = d;
  const active = new Set<Promise<unknown>>();
  const sys = engine.system;

  // The WHOLE assessment (start of the Eval, prompt, nudge, completion) holds the Router: evaluations are strictly
  // serialized, so the one that is running is the only one Router tools can act in.
  const assessment: EffectHandler = async (effect) => {
    const threadKey = effect.key;
    await executor.withRouter(async (prompt) => {
      const start = sys.beginEval(threadKey);
      if (start === null) return;
      if (start === 'paused') throw new Later(5_000);
      if (start === 'busy') throw new Later(1_000);
      const timeoutMs = sys.policy.limits.evalTimeoutMs;
      try {
        await prompt(renderEvalPrompt(start.context), timeoutMs);
        if (sys.evalOpen(threadKey, start.evalId)) await prompt(nudgePrompt(start.evalId), timeoutMs);
      } catch (err) {
        if (d.isClosing()) return; // shutting down: the interrupted Eval is re-queued by the next start's recovery
        d.log(`router evaluation of ${threadKey} failed: ${message(err)}`);
        sys.failEval(threadKey, start.evalId, err instanceof RouterTimeoutError ? 'timeout' : 'unavailable', message(err));
        return;
      }
      if (sys.evalOpen(threadKey, start.evalId)) sys.failEval(threadKey, start.evalId, 'unavailable', 'the Router ended its turn without calling sa_route');
    });
  };

  const launch: EffectHandler = async (effect) => {
    const ticketId = effect.key;
    const plan = sys.launchPlan(ticketId);
    if (!plan) return;
    if (plan.policy.paused) throw new Later(5_000);
    const t = plan.record.core;
    // the policy may have been tightened since the ticket was accepted (or since its last launch)
    const auth = sys.authorizeLaunch(ticketId);
    if (!auth.ok) {
      sys.launchBlocked(ticketId, plan.assignmentId, auth.reason);
      return;
    }
    // Re-checked IMMEDIATELY before each side effect (creating a worktree, spawning the Worker), after every wait
    // (planning, admission, eviction): the policy or the assignment may have changed meanwhile.
    const guard = (): void => {
      if (d.isClosing()) throw new LaunchSupersededError('shutting down');
      const now = sys.launchPlan(ticketId);
      if (!now || now.assignmentId !== plan.assignmentId) throw new LaunchSupersededError('the ticket ended or its assignment changed');
      if (now.policy.paused) throw new Later(5_000);
      const a = sys.authorizeLaunch(ticketId);
      if (!a.ok) throw new LaunchBlockedError(a.reason);
    };
    try {
      // branch ownership is persisted BEFORE any branch is created
      const missing = plan.repoSpecs.filter((s) => !Object.hasOwn(plan.record.extra.worktreeIntent, s.repo));
      if (missing.length > 0) {
        const intent = await d.worktrees.plan(t.shortName, missing, ticketId);
        if (d.isClosing()) return;
        sys.recordWorktreeIntent(ticketId, intent);
      }
      const ownership = sys.requireTicket(ticketId).extra.worktreeIntent;
      const ws = await d.worktrees.ensure(t.shortName, plan.repoSpecs, ownership, { beforeCreate: guard });
      if (d.isClosing()) return; // shutdown: no state is written after it began; the next start recovers
      sys.recordWorkspace(ticketId, ws.workspaceDir, ws.worktrees);
      const promptFile = join(d.stateDir, 'prompts', `worker-${ticketId}.md`);
      mkdirSync(join(d.stateDir, 'prompts'), { recursive: true });
      const overlay = readFileSync(join(d.promptsDir, 'worker-overlay.md'), 'utf8');
      writeFileSync(promptFile, composeWorkerPrompt(overlay, plan, ws.workspaceDir, ws.worktrees));
      const doc = plan.profile.doc;
      const resume = plan.record.sessionFile && existsSync(plan.record.sessionFile) ? plan.record.sessionFile : null;
      const started = await executor.startWorker(
        {
          ticketId,
          assignmentId: plan.assignmentId,
          cwd: ws.workspaceDir,
          sessionId: plan.record.sessionId,
          resumeSessionFile: resume,
          promptFile,
          skills: doc.skills ?? [],
          ...(doc.model ? { model: doc.model } : {}),
          ...(doc.thinking ? { thinking: doc.thinking } : {}),
        },
        { guard },
      );
      if (d.isClosing()) {
        await executor.stopWorker(ticketId, 'stopped');
        return;
      }
      try {
        sys.assignmentStarted(ticketId, plan.assignmentId, started.sessionFile);
      } catch (err) {
        await executor.stopWorker(ticketId, 'stopped'); // the ticket ended or was retried while the process was starting
        d.log(`launch of ${ticketId} superseded: ${message(err)}`);
      }
    } catch (err) {
      if (d.isClosing()) return;
      if (err instanceof LaunchSupersededError) return; // retried/stopped meanwhile: the newer assignment has its own launch
      if (err instanceof LaunchBlockedError) {
        sys.launchBlocked(ticketId, plan.assignmentId, err.message);
        return;
      }
      if (err instanceof Later) throw err;
      if (err instanceof NoCapacityError) throw new Later(2_000);
      d.log(`launch of ${ticketId} failed (attempt ${effect.attempts + 1}): ${message(err)}`);
      if (effect.attempts >= 2) {
        sys.launchFailed(ticketId, plan.assignmentId, message(err));
        return;
      }
      throw err;
    }
  };

  const delivery: EffectHandler = async (effect) => {
    const ticketId = effect.key;
    const pending = sys.pendingInputs(ticketId);
    if (!pending || pending.inputs.length === 0) return;
    const cur = pending.rec.core.assignments.at(-1);
    if (!cur || cur.state === 'ended') {
      sys.ensureLive(ticketId); // evicted or exited: a launch resumes it and re-queues this delivery
      return;
    }
    if (!executor.hasWorker(ticketId) || executor.workerAssignment(ticketId) !== cur.id) throw new Later(1_000);
    for (const input of pending.inputs) {
      let result: 'accepted' | 'handled' | 'unknown' | 'no_slot';
      try {
        result = await executor.deliver(ticketId, renderInputForDelivery(input), {
          steer: input.kind === 'steer',
          human: input.human,
          inputId: input.id,
        });
      } catch (err) {
        if (d.isClosing()) return;
        if (effect.attempts >= 4) {
          sys.deliveryFailed(ticketId, message(err));
          return;
        }
        throw err;
      }
      if (result === 'no_slot') throw new Later(1_000);
      if (d.isClosing()) return;
      // accepted is only an in-memory queue entry of the Worker process: the input stays replayable until confirmed; an
      // unknown outcome (the RPC timed out) is recorded as such: no settle may ever confirm it
      sys.inputAccepted(ticketId, input.id, cur.id, result === 'handled', result === 'unknown');
    }
  };

  const teardown: EffectHandler = async (effect) => {
    if (sys.ticketEnded(effect.key)) await executor.stopWorker(effect.key, 'stopped');
  };

  const gpuGrant: EffectHandler = (effect) => {
    sys.leaseGranted(effect.key);
  };

  return {
    handlers: {
      [EFFECT.assessment]: background(assessment, d.wake, active),
      [EFFECT.launch]: background(launch, d.wake, active),
      [EFFECT.delivery]: background(delivery, d.wake, active),
      [EFFECT.teardown]: background(teardown, d.wake, active),
      [EFFECT.gpuGrant]: gpuGrant,
    },
    async idle() {
      while (active.size > 0) await Promise.allSettled([...active]);
    },
  };
}
