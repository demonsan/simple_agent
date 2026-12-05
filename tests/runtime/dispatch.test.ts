// Effect handlers with stubbed process/worktree layers: the policy re-check IMMEDIATELY before each side effect (#7)
// and the shutdown fence for background handlers (#10). The stubs follow the contracts of the real layers:
// `WorktreeManager.ensure` runs `beforeCreate` right before it creates anything, `PiExecutor.startWorker` runs
// `guard` after its admission/eviction waits and right before it spawns.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeOwnership } from '../../src/engine/types';
import { createHandlers } from '../../src/runtime/dispatch';
import type { LaunchGuard, PiExecutor, WorkerSpec } from '../../src/runtime/pi-executor';
import type { WorktreeManager } from '../../src/runtime/worktree';
import { Later, type Effect } from '../../src/store/effects';
import { acceptTicket, allowRepo, askAndEval, makeEngine, type Harness } from '../engine/helpers';

const REPO = 'org/repo';
let h: Harness;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-dispatch-'));
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  writeFileSync(join(dir, 'prompts', 'worker-overlay.md'), 'overlay');
  h = makeEngine({ deterministic: true, repos: [REPO] });
  allowRepo(h, REPO);
});
afterEach(() => {
  h.close();
  rmSync(dir, { recursive: true, force: true });
});

interface SetupOpts {
  closing?: () => boolean;
  /** Runs while the worktree is being planned (an await in the real layer). */
  duringPlan?: () => void | Promise<void>;
  /** Runs after the worktree was created and before the Worker's admission. */
  afterCreate?: () => void | Promise<void>;
  /** Runs during the Worker's admission (after its guard, i.e. while the process is being spawned). */
  duringAdmission?: () => void | Promise<void>;
}

function setup(opts: SetupOpts = {}) {
  const started: string[] = [];
  const created: string[] = [];
  const planned: Array<{ name: string; ticketId: string }> = [];
  const executor = {
    startWorker: vi.fn(async (s: WorkerSpec, o?: { guard?: LaunchGuard }) => {
      await opts.duringAdmission?.(); // the waits of admission/eviction happen BEFORE the guard
      await o?.guard?.();
      started.push(s.ticketId);
      return { sessionFile: null };
    }),
    stopWorker: vi.fn(async () => []),
    hasWorker: () => false,
    withRouter: async (fn: (p: () => Promise<void>) => Promise<unknown>) => fn(async () => undefined),
  } as unknown as PiExecutor;
  const worktrees = {
    plan: vi.fn(async (name: string, _specs: unknown, ticketId: string) => {
      planned.push({ name, ticketId });
      await opts.duringPlan?.();
      return { [REPO]: { branch: 'sa/x', baseSha: 'abc123', ticketId, clone: 'C:/clone' } satisfies WorktreeOwnership };
    }),
    ensure: vi.fn(async (name: string, _specs: unknown, _own: unknown, o?: { beforeCreate?: () => void | Promise<void> }) => {
      await o?.beforeCreate?.();
      created.push(name);
      await opts.afterCreate?.();
      return { workspaceDir: join(dir, name), worktrees: { [REPO]: { path: join(dir, name, 'repo'), branch: 'sa/x', baseRef: 'HEAD' } } };
    }),
  } as unknown as WorktreeManager;
  const handlers = createHandlers({
    engine: h.engine,
    executor,
    worktrees,
    stateDir: dir,
    promptsDir: join(dir, 'prompts'),
    log: () => undefined,
    wake: () => undefined,
    isClosing: opts.closing ?? (() => false),
  });
  return { handlers, executor, worktrees, started, created, planned };
}

/** Runs a background handler to completion the way Passes does (poll with `Later` until it is done). */
async function runLaunch(handlers: ReturnType<typeof setup>['handlers'], ticketId: string): Promise<unknown> {
  const effect: Effect = { kind: 'launch', key: ticketId, seq: 1, generation: 1, payload: {}, attempts: 0, dueAt: 0, lastError: null };
  for (let i = 0; i < 40; i++) {
    try {
      return await handlers.handlers.launch!(effect);
    } catch (err) {
      if (!(err instanceof Later)) throw err;
      await handlers.idle();
    }
  }
  throw new Error('launch did not finish');
}

async function tightenToReadOnly(): Promise<void> {
  const { triggerId, threadKey } = askAndEval(h, 'make the repo read only');
  h.engine.router.policyPropose({
    base_revision: h.engine.people.policyShow().revision,
    patch: { repoRules: { [REPO]: { defaultAccess: 'read_only' } } },
    reason: 'lock it',
    trigger_id: triggerId,
  });
  h.engine.system.beginEval(threadKey);
  h.engine.router.route([{ kind: 'ignore', trigger_id: h.engine.core.routerEval()!.triggerIds[0]! }]);
}

describe('#7 the launch is re-checked IMMEDIATELY before each side effect', () => {
  it('a repo that became read-only after acceptance: nothing is planned, created or started, and a person sees `blocked`', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    await tightenToReadOnly();
    const s = setup();
    await runLaunch(s.handlers, t);
    expect(s.worktrees.plan).not.toHaveBeenCalled();
    expect(s.worktrees.ensure).not.toHaveBeenCalled();
    expect(s.executor.startWorker).not.toHaveBeenCalled();
    expect(h.engine.people.ticketShow(t)).toMatchObject({ stage: 'person/blocked' });
    expect(h.engine.people.inbox()).toContainEqual(expect.objectContaining({ type: 'blocked', ticketId: t }));
  });

  it('tightened while the worktree is being PLANNED: no worktree is created (guard right before `git worktree add`) and no Worker starts', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    const s = setup({ duringPlan: tightenToReadOnly });
    await runLaunch(s.handlers, t);
    expect(s.worktrees.plan).toHaveBeenCalledTimes(1);
    expect(s.worktrees.ensure).toHaveBeenCalledTimes(1); // it was entered, and refused before it created anything
    expect(s.created).toEqual([]);
    expect(s.started).toEqual([]);
    expect(h.engine.people.ticketShow(t)).toMatchObject({ stage: 'person/blocked' });
  });

  it('tightened while the Worker waits for ADMISSION (slot / eviction): the guard refuses the spawn, nothing starts', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    const s = setup({ duringAdmission: tightenToReadOnly });
    await runLaunch(s.handlers, t);
    expect(s.created).toEqual(['edit-the-repo']); // the worktree already existed (it was allowed then) ...
    expect(s.executor.startWorker).toHaveBeenCalledTimes(1);
    expect(s.started).toEqual([]); // ... but the Worker is not spawned
    expect(h.engine.people.ticketShow(t)).toMatchObject({ stage: 'person/blocked' });
    expect(h.engine.core.ticket(t).core.assignments.at(-1)).toMatchObject({ state: 'ended' });
  });

  it('an assignment that was replaced (retry) during the wait is superseded silently: nothing is created or started for the old one', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    const s = setup({ duringPlan: () => h.engine.people.retry(t, 'start over') });
    await runLaunch(s.handlers, t);
    expect(s.created).toEqual([]);
    expect(s.started).toEqual([]);
    const rec = h.engine.core.ticket(t);
    expect(rec.extra.reports).toEqual([]); // no `blocked`/`failed` report for a launch that was merely replaced
    expect(rec.core.assignments.at(-1)!.state).toBe('pending'); // the NEW assignment is untouched, its own launch will run
  });

  it('ownership is recorded before ensure creates anything, with the ticket id and clone, and is passed to it', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    const order: string[] = [];
    const s = setup({
      duringPlan: () => void order.push('plan'),
      afterCreate: () => void order.push(`created, intent recorded: ${JSON.stringify(h.engine.core.ticket(t).extra.worktreeIntent)}`),
    });
    await runLaunch(s.handlers, t);
    expect(s.planned).toEqual([{ name: 'edit-the-repo', ticketId: t }]);
    expect(order).toEqual(['plan', `created, intent recorded: ${JSON.stringify({ [REPO]: { branch: 'sa/x', baseSha: 'abc123', ticketId: t, clone: 'C:/clone' } })}`]);
    expect(s.started).toEqual([t]);
    expect(h.engine.core.ticket(t).extra.worktreeIntent[REPO]).toEqual({ branch: 'sa/x', baseSha: 'abc123', ticketId: t, clone: 'C:/clone' });
  });
});

describe('#10 background handlers are fenced at shutdown', () => {
  it('after shutdown began, a launch writes no state and starts no Worker', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    let closing = false;
    const s = setup({
      afterCreate: () => {
        closing = true; // the daemon starts shutting down while git is working
      },
      closing: () => closing,
    });
    await runLaunch(s.handlers, t);
    expect(s.executor.startWorker).not.toHaveBeenCalled();
    const rec = h.engine.core.ticket(t);
    expect(rec.workspaceDir).toBeNull(); // nothing recorded after the fence
    expect(rec.core.assignments.at(-1)!.state).toBe('pending'); // still recoverable by the next start
  });

  it('a Worker that finished starting after shutdown began is stopped, not registered', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    let closing = false;
    const s = setup({ closing: () => closing });
    (s.executor as unknown as { startWorker: unknown }).startWorker = vi.fn(async () => {
      closing = true;
      return { sessionFile: null };
    });
    await runLaunch(s.handlers, t);
    expect(s.executor.stopWorker).toHaveBeenCalledWith(t, 'stopped');
    expect(h.engine.core.ticket(t).core.assignments.at(-1)!.state).toBe('pending');
  });
});

describe('#5 (round 3) delivery records the outcome kind the executor reported', () => {
  const runDelivery = async (s: ReturnType<typeof setup>, ticketId: string): Promise<void> => {
    const effect: Effect = { kind: 'delivery', key: ticketId, seq: 1, generation: 1, payload: {}, attempts: 0, dueAt: 0, lastError: null };
    for (let i = 0; i < 40; i++) {
      try {
        await s.handlers.handlers.delivery!(effect);
        return;
      } catch (err) {
        if (!(err instanceof Later)) throw err;
        await s.handlers.idle();
      }
    }
    throw new Error('delivery did not finish');
  };

  it('`unknown` (the prompt RPC timed out) is recorded as unverified: a settle never confirms it; `accepted` is bound to the settle sequence', async () => {
    const t = acceptTicket(h, 'edit the repo', { repo: REPO });
    const s = setup();
    await runLaunch(s.handlers, t); // the assignment is running now
    const a = h.engine.core.ticket(t).core.assignments.at(-1)!.id;
    const ex = s.executor as unknown as Record<string, unknown>;
    ex.hasWorker = () => true;
    ex.workerAssignment = () => a;
    const outcomes: Array<'accepted' | 'unknown'> = ['unknown', 'accepted'];
    ex.deliver = vi.fn(async () => outcomes.shift() ?? 'accepted');
    h.engine.system.turnStarted(t, a);
    const inputs = h.engine.core.ticket(t).extra.inputs;
    h.engine.people.steer(t, 'human follow-up');
    const all = h.engine.core.ticket(t).extra.inputs;
    const [first, human] = [all[0]!, all.find((i) => i.kind === 'steer')!];
    expect(inputs.length).toBeGreaterThan(0);
    await runDelivery(s, t);
    const after = h.engine.core.ticket(t).extra.inputs;
    expect(after.find((i) => i.id === first.id)).toMatchObject({ acceptedAt: expect.any(Number), acceptedSeq: null }); // unknown
    expect(after.find((i) => i.id === human.id)).toMatchObject({ acceptedAt: expect.any(Number), acceptedSeq: 0 }); // accepted
    h.engine.system.turnSettled(t, a); // the earlier run settles
    const settled = h.engine.core.ticket(t).extra.inputs;
    expect(settled.find((i) => i.id === first.id)!.deliveredAt).toBeNull();
    expect(settled.find((i) => i.id === human.id)!.deliveredAt).not.toBeNull();
  });
});
