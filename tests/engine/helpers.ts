import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type EngineOptions } from '../../src/engine';
import type { RouteDecision } from '../../src/engine/router-api';
import { EffectQueue } from '../../src/store/effects';
import { Store } from '../../src/store/sqlite';

export interface Harness {
  engine: Engine;
  store: Store;
  queue: EffectQueue;
  dir: string | null;
  clock: { t: number };
  close(): void;
}

/** File-backed (`dir`) or in-memory engine with a manual clock; ids are random unless `deterministic`. */
export function makeEngine(
  opts: { dir?: string; deterministic?: boolean } & Partial<Pick<EngineOptions, 'repos' | 'gpuTopology'>> = {},
): Harness {
  const clock = { t: 1_000_000 };
  const store = opts.dir ? Store.open(opts.dir) : Store.openMemory();
  const queue = new EffectQueue(store, { now: () => clock.t });
  let n = 0;
  const engine = new Engine({
    store,
    queue,
    now: () => clock.t,
    ...(opts.deterministic ? { newId: (p: string) => `${p}-${++n}`, newUuid: () => `uuid-${++n}` } : {}),
    ...(opts.repos ? { repos: opts.repos } : {}),
    ...(opts.gpuTopology ? { gpuTopology: opts.gpuTopology } : {}),
  });
  return { engine, store, queue, dir: opts.dir ?? null, clock, close: () => store.close() };
}

export function tempDir(prefix = 'sa-test-'): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** `ask` + start its Eval; returns the open evaluation's ids. */
export function askAndEval(h: Harness, text: string) {
  const { triggerId, threadKey } = h.engine.people.ask(text);
  const ev = h.engine.system.beginEval(threadKey);
  if (ev === null || ev === 'paused' || ev === 'busy') throw new Error(`no eval started: ${String(ev)}`);
  return { triggerId, threadKey, ev };
}

/** Widens policy so `repo` may be written (a person approves out-of-band). */
export function allowRepo(h: Harness, repo: string): void {
  const { triggerId, threadKey } = askAndEval(h, `allow ${repo}`);
  const base = h.engine.people.policyShow().revision;
  const res = h.engine.router.policyPropose({
    base_revision: base,
    patch: { repoRules: { [repo]: { defaultAccess: 'worktree_branch_pr' } } },
    reason: `allow ${repo}`,
    trigger_id: triggerId,
  }) as { proposal_id: string };
  h.engine.people.policyApprove(res.proposal_id);
  // the revision change restarted the in-flight Eval (DESIGN.md §5.2.3): evaluate again, then close it
  h.engine.system.beginEval(threadKey);
  h.engine.router.route([{ kind: 'ignore', trigger_id: triggerId, reason: 'policy handled' }]);
}

/** `ask` → accept as a new ticket on `repo`; returns the ticket id. */
export function acceptTicket(h: Harness, text: string, extra: Partial<RouteDecision> = {}): string {
  const { triggerId } = askAndEval(h, text);
  const [r] = h.engine.router.route([{ kind: 'accept', trigger_id: triggerId, ...extra }]);
  return r!.ticket_id!;
}
