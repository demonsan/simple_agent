import { describe, expect, it } from 'vitest';
import { OriginError } from '../../src/core/origin';
import {
  beginRelease,
  cancelQueued,
  confirmRemoteClean as confirmCore,
  createLeaseBook,
  expireDue,
  heartbeatLease,
  LeaseError,
  markRunUnknown,
  overrideRelease,
  requestLease,
  restoreLeaseBook,
  schedule,
  startRun as startRunCore,
  type GpuLeaseBook,
  type RemoteCleanCheck,
} from '../../src/core/gpu-leases';
import { github, human } from './helpers';

/** Test shims: by default the transition is applied at the probe's own time / at time 0 (before any TTL here). */
const confirmRemoteClean = (b: GpuLeaseBook, id: string, c: RemoteCleanCheck, now: number = Number.isFinite(c.at) ? c.at : 0) =>
  confirmCore(b, id, c, now);
const startRun = (b: GpuLeaseBook, id: string, runId: string, now = 0) => startRunCore(b, id, runId, now);

const topology = {
  'crusoe-046': { slotA: [0, 1, 2, 3], slotB: [4, 5, 6, 7], full: [0, 1, 2, 3, 4, 5, 6, 7] },
  'heliosr-1': { full: [0, 1, 2, 3, 4, 5, 6, 7] },
};

let seq = 0;
const req = (
  book: GpuLeaseBook,
  id: string,
  slotName: string,
  extra: { priority?: number; now?: number; targetId?: string; ttlSec?: number; urgentTrigger?: ReturnType<typeof human> } = {},
) =>
  requestLease(book, {
    id,
    targetId: extra.targetId ?? 'crusoe-046',
    slotName,
    ticketId: `T-${id}`,
    purpose: 'bench',
    now: extra.now ?? ++seq,
    ...(extra.priority !== undefined ? { priority: extra.priority } : {}),
    ...(extra.urgentTrigger ? { urgentTrigger: extra.urgentTrigger } : {}),
    ...(extra.ttlSec !== undefined ? { ttlSec: extra.ttlSec } : {}),
  });
const lease = (b: GpuLeaseBook, id: string) => b.leases.find((l) => l.id === id)!;
const state = (b: GpuLeaseBook, id: string) => lease(b, id).state;
let probe = 0;
/** A fresh, valid, clean observation for the lease's current release (probe sequence increases per call). */
const clean = (b: GpuLeaseBook, id: string, at: number, over: Partial<RemoteCleanCheck> = {}): RemoteCleanCheck => ({
  releaseId: lease(b, id).releaseId!,
  seq: ++probe,
  processGroupGone: true,
  maxVramPct: 0.5,
  at,
  ...over,
});

describe('slot conflicts by GPU-index intersection', () => {
  it('slotA [0-3] and slotB [4-7] run in parallel; full [0-7] waits for both', () => {
    const a = req(createLeaseBook(topology), 'A', 'slotA');
    expect(a.granted).toEqual(['A']);
    const b = req(a.book, 'B', 'slotB');
    expect(b.granted).toEqual(['B']);
    const f = req(b.book, 'F', 'full');
    expect(f.granted).toEqual([]);
    expect([state(f.book, 'A'), state(f.book, 'B'), state(f.book, 'F')]).toEqual(['active', 'active', 'queued']);

    // release A only: full still blocked by B
    let book = beginRelease(f.book, 'A', 'requested', 100);
    let r = confirmRemoteClean(book, 'A', clean(book, 'A', 101));
    expect(r.released).toBe(true);
    expect(r.granted).toEqual([]);
    expect(state(r.book, 'F')).toBe('queued');

    // release B: now full is granted atomically
    book = beginRelease(r.book, 'B', 'job_done', 102);
    r = confirmRemoteClean(book, 'B', clean(book, 'B', 103));
    expect(r.granted).toEqual(['F']);
    expect(state(r.book, 'F')).toBe('active');
  });

  it('different targets never conflict', () => {
    const a = req(createLeaseBook(topology), 'A', 'full');
    const b = req(a.book, 'H', 'full', { targetId: 'heliosr-1' });
    expect(b.granted).toEqual(['H']);
  });

  it('unknown slot (incl. inherited names) and duplicate id are rejected', () => {
    const book = createLeaseBook(topology);
    expect(() => req(book, 'X', 'nope')).toThrow(LeaseError);
    expect(() => req(book, 'X', 'constructor')).toThrow(LeaseError);
    expect(() => req(book, 'X', 'slotA', { targetId: 'toString' })).toThrow(LeaseError);
    expect(() => req(req(book, 'A', 'slotA').book, 'A', 'slotB')).toThrow(/exists/);
  });
});

describe('release fence', () => {
  const activeFull = () => req(createLeaseBook(topology), 'A', 'full').book;

  it('a lease stuck in releasing still blocks overlapping requests', () => {
    let book = beginRelease(activeFull(), 'A', 'job_done', 10);
    expect(state(book, 'A')).toBe('releasing');
    const w = req(book, 'W', 'slotA', { now: 11 });
    expect(w.granted).toEqual([]);
    expect(state(w.book, 'W')).toBe('queued');
    // a failed clean check keeps it releasing and still blocks
    const bad = confirmRemoteClean(w.book, 'A', clean(w.book, 'A', 12, { maxVramPct: 40 }));
    expect(bad.released).toBe(false);
    expect(bad.granted).toEqual([]);
    expect(state(bad.book, 'A')).toBe('releasing');
    expect(lease(bad.book, 'A').cleanChecks).toMatchObject([{ maxVramPct: 40 }]);
    expect(schedule(bad.book, 5000).granted).toEqual([]);
    book = bad.book;
    // process group still alive: also blocked
    const alive = confirmRemoteClean(book, 'A', clean(book, 'A', 13, { processGroupGone: false, maxVramPct: 0 }));
    expect(alive.released).toBe(false);
    expect(state(alive.book, 'W')).toBe('queued');
  });

  it('released only after a clean confirmation (process gone and VRAM < 3%)', () => {
    const rel = beginRelease(activeFull(), 'A', 'requested', 10);
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { maxVramPct: 3 })).released).toBe(false);
    const ok = confirmRemoteClean(rel, 'A', clean(rel, 'A', 12));
    expect(ok.released).toBe(true);
    expect(ok.book.leases[0]).toMatchObject({ state: 'released', releasedAt: 12, cleanChecks: [{ processGroupGone: true }] });
  });

  it('a stale observation from before the release cannot open the fence', () => {
    const rel = beginRelease(activeFull(), 'A', 'requested', 100);
    const old = confirmRemoteClean(rel, 'A', clean(rel, 'A', 99)); // clean reading taken while the job still ran
    expect(old).toMatchObject({ released: false, rejected: 'stale' });
    expect(old.book).toBe(rel);
    expect(state(old.book, 'A')).toBe('releasing');
    // a reading quoting another release id (e.g. from an earlier lease on the same slot) is stale too
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 101, { releaseId: 'A@1' }))).toMatchObject({ released: false, rejected: 'stale' });
    // and a fresh one works
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 100)).released).toBe(true);
  });

  it('an observation for another run is unbound when the lease ran a run', () => {
    const rel = beginRelease(startRun(activeFull(), 'A', 'run-1'), 'A', 'job_done', 10);
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { runId: 'run-0' }))).toMatchObject({ released: false, rejected: 'unbound' });
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11))).toMatchObject({ released: false, rejected: 'unbound' }); // runId missing
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { runId: 'run-1' })).released).toBe(true);
  });

  it.each([
    ['negative VRAM', { maxVramPct: -1 }],
    ['NaN VRAM', { maxVramPct: Number.NaN }],
    ['infinite VRAM', { maxVramPct: Number.NEGATIVE_INFINITY }],
    ['VRAM above 100', { maxVramPct: 101 }],
    ['non-boolean process flag', { processGroupGone: 'yes' as never }],
    ['non-finite time', { at: Number.NaN }],
  ])('an invalid observation (%s) keeps the lease in releasing', (_n, over) => {
    const rel = beginRelease(activeFull(), 'A', 'requested', 10);
    const r = confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, over));
    expect(r).toMatchObject({ released: false, rejected: 'invalid' });
    expect(state(r.book, 'A')).toBe('releasing');
    expect(lease(r.book, 'A').cleanChecks).toEqual([]);
  });

  it('cannot skip the fence: confirm needs releasing; release needs active', () => {
    const book = activeFull();
    expect(() => confirmRemoteClean(book, 'A', { releaseId: 'x', seq: 1, processGroupGone: true, maxVramPct: 0, at: 2 })).toThrow(LeaseError);
    expect(() => beginRelease(req(book, 'W', 'slotA').book, 'W', 'requested', 3)).toThrow(LeaseError);
  });

  it('explicit human override releases without a clean check and unblocks the queue', () => {
    const stuck = req(beginRelease(activeFull(), 'A', 'job_done', 10), 'W', 'slotA', { now: 11 }).book;
    expect(() => overrideRelease(stuck, 'A', { trigger: github(), by: 'bot', reason: 'x', now: 20 })).toThrow(OriginError);
    expect(() => overrideRelease(activeFull(), 'A', { trigger: human(), by: 'b', reason: 'x', now: 20 })).toThrow(LeaseError);
    const r = overrideRelease(stuck, 'A', { trigger: human('t9'), by: 'blyu', reason: 'node lost', now: 20 });
    expect(state(r.book, 'A')).toBe('released');
    expect(lease(r.book, 'A').override).toMatchObject({ by: 'blyu', triggerId: 't9', reason: 'node lost' });
    expect(r.granted).toEqual(['W']);
  });

  it('TTL expiry goes through releasing, blocks like any release, and ends as expired only after the same fence', () => {
    let book = req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ttlSec: 60 }).book;
    expect(lease(book, 'A').expiresAt).toBe(60_000);
    expect(expireDue(book, 59_999)).toBe(book);
    book = expireDue(book, 60_000);
    expect(state(book, 'A')).toBe('releasing');
    const w = req(book, 'W', 'full', { now: 60_001 });
    expect(w.granted).toEqual([]);
    // a stale/invalid reading does not expire it either
    expect(confirmRemoteClean(w.book, 'A', clean(w.book, 'A', 60_002, { maxVramPct: -5 })).rejected).toBe('invalid');
    expect(state(w.book, 'A')).toBe('releasing');
    const r = confirmRemoteClean(w.book, 'A', clean(w.book, 'A', 60_002));
    expect(state(r.book, 'A')).toBe('expired');
    expect(r.granted).toEqual(['W']);
  });

  it('a queued request can be cancelled without touching the fence', () => {
    const w = req(activeFull(), 'W', 'slotA').book;
    const c = cancelQueued(w, 'W', 5);
    expect(state(c.book, 'W')).toBe('released');
    expect(state(c.book, 'A')).toBe('active');
  });
});

describe('heartbeat / renewal', () => {
  const withTtl = () => req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ttlSec: 60 }).book;

  it('extends the expiry of the matching active lease', () => {
    const b = heartbeatLease(withTtl(), 'A', 'T-A', 30_000);
    expect(lease(b, 'A')).toMatchObject({ expiresAt: 90_000, heartbeatAt: 30_000 });
    expect(expireDue(b, 80_000)).toBe(b); // would have expired without the heartbeat
  });

  it('cannot revive a releasing or expired lease, nor renew another ticket\'s lease', () => {
    const b = withTtl();
    expect(() => heartbeatLease(b, 'A', 'T-other', 10)).toThrow(/belongs to/);
    expect(() => heartbeatLease(b, 'A', 'T-A', 60_000)).toThrow(/already expired/);
    const releasing = expireDue(b, 60_000);
    expect(() => heartbeatLease(releasing, 'A', 'T-A', 60_001)).toThrow(/only an active lease/);
    // the lease did not escape releasing and still blocks
    expect(state(releasing, 'A')).toBe('releasing');
    expect(req(releasing, 'W', 'full').granted).toEqual([]);
    const noTtl = req(createLeaseBook(topology), 'N', 'slotB', { now: 0 }).book;
    expect(() => heartbeatLease(noTtl, 'N', 'T-N', 1)).toThrow(/no ttl/);
  });
});

describe('priority queue without starvation', () => {
  it('higher priority goes first among waiters', () => {
    let book = req(createLeaseBook(topology), 'A', 'full', { now: 0 }).book;
    book = req(book, 'low', 'slotA', { now: 1, priority: 0 }).book;
    book = req(book, 'urgent', 'slotA', { now: 2, priority: 20, urgentTrigger: human() }).book;
    book = beginRelease(book, 'A', 'requested', 3);
    const r = confirmRemoteClean(book, 'A', clean(book, 'A', 4));
    expect(r.granted).toEqual(['urgent']);
    expect(state(r.book, 'low')).toBe('queued');
  });

  it('equal priority and equal timestamps are served in enqueue order', () => {
    let book = req(createLeaseBook(topology), 'A', 'full', { now: 0 }).book;
    // ids sort against enqueue order on purpose: "z-first" was enqueued first at the same millisecond
    book = req(book, 'z-first', 'slotA', { now: 5 }).book;
    book = req(book, 'a-second', 'slotA', { now: 5 }).book;
    book = beginRelease(book, 'A', 'requested', 6);
    const r = confirmRemoteClean(book, 'A', clean(book, 'A', 7));
    expect(r.granted).toEqual(['z-first']);
  });

  it('a waiting full request is not starved by a stream of later same-priority slotA/slotB requests', () => {
    let book = req(createLeaseBook(topology), 'A', 'slotA', { now: 0 }).book;
    book = req(book, 'F', 'full', { now: 1 }).book; // waits for A
    // later narrow requests could fit slotB right now, but must queue behind F's reservation
    const b = req(book, 'B', 'slotB', { now: 2 });
    expect(b.granted).toEqual([]);
    book = beginRelease(b.book, 'A', 'job_done', 3);
    const r = confirmRemoteClean(book, 'A', clean(book, 'A', 4));
    expect(r.granted).toEqual(['F']);
    expect(state(r.book, 'B')).toBe('queued');
  });

  it('aging lets an old low-priority full request outrank newer urgent ones', () => {
    const opts = { agingMs: 1000 };
    let book = req(createLeaseBook(topology, opts), 'A', 'slotA', { now: 0 }).book;
    book = req(book, 'F', 'full', { now: 1, priority: 0 }).book;
    book = req(book, 'U', 'slotB', { now: 25_000, priority: 20, urgentTrigger: human() }).book; // urgent, 0 waited
    // F has waited 24s -> effective 24 > 20: F reserves slotB too, so U does not jump ahead
    expect(state(book, 'U')).toBe('queued');
    // without aging (fresh urgent) the urgent request would have been granted immediately
    let fresh = req(createLeaseBook(topology, opts), 'A', 'slotA', { now: 0 }).book;
    fresh = req(fresh, 'F', 'full', { now: 1, priority: 0 }).book;
    fresh = req(fresh, 'U', 'slotB', { now: 2, priority: 20, urgentTrigger: human() }).book;
    expect(state(fresh, 'U')).toBe('active');
  });

  it('reservations do not chain: {2} runs while {0,1} waits for a releasing {0} and {1,2} waits behind it', () => {
    const topo = { t: { g0: [0], g01: [0, 1], g12: [1, 2], g2: [2] } };
    let book = req(createLeaseBook(topo), 'X', 'g0', { targetId: 't', now: 0 }).book;
    book = beginRelease(book, 'X', 'job_done', 1); // {0} releasing: still held
    const a = req(book, 'A', 'g01', { targetId: 't', now: 2 }); // blocked by held {0}: reserves {0,1}
    const b = req(a.book, 'B', 'g12', { targetId: 't', now: 3 }); // blocked only by A's reservation on 1: waits, no reservation
    const c = req(b.book, 'C', 'g2', { targetId: 't', now: 4 }); // nobody ahead needs GPU 2: must run
    expect(a.granted).toEqual([]);
    expect(b.granted).toEqual([]);
    expect(c.granted).toEqual(['C']);
    expect(state(c.book, 'A')).toBe('queued');
    expect(state(c.book, 'B')).toBe('queued');
  });
});

describe('validation of priority, aging and urgency', () => {
  it.each([[-1], [21], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])('rejects priority %s', (priority) => {
    expect(() => req(createLeaseBook(topology), 'A', 'slotA', { priority })).toThrow(LeaseError);
  });

  it('the human-urgent tier needs a local human trigger', () => {
    const book = createLeaseBook(topology);
    expect(() => req(book, 'A', 'slotA', { priority: 20 })).toThrow(/human trigger/);
    expect(() => req(book, 'A', 'slotA', { priority: 20, urgentTrigger: github() as never })).toThrow(OriginError);
    expect(req(book, 'A', 'slotA', { priority: 20, urgentTrigger: human() }).granted).toEqual(['A']);
    // the high tier is open to everyone
    expect(req(book, 'B', 'slotA', { priority: 10 }).granted).toEqual(['B']);
  });

  it.each([[0], [-5], [Number.NaN], [Number.POSITIVE_INFINITY]])('rejects agingMs %s', (agingMs) => {
    expect(() => createLeaseBook(topology, { agingMs })).toThrow(LeaseError);
  });

  it('rejects bad ttl and malformed topology', () => {
    expect(() => req(createLeaseBook(topology), 'A', 'slotA', { ttlSec: Number.NaN })).toThrow(LeaseError);
    expect(() => req(createLeaseBook(topology), 'A', 'slotA', { ttlSec: -1 })).toThrow(LeaseError);
    expect(() => createLeaseBook({ t: { s: [] } })).toThrow(LeaseError);
    expect(() => createLeaseBook({ t: { s: [0, -1] } })).toThrow(LeaseError);
  });
});

describe('out-of-order observations (probe sequence)', () => {
  const releasing = () => beginRelease(req(createLeaseBook(topology), 'A', 'full').book, 'A', 'requested', 5);

  it('an older clean observation delivered after a newer dirty one cannot open the fence', () => {
    const rel = releasing();
    const dirty = confirmRemoteClean(rel, 'A', { ...clean(rel, 'A', 20, { maxVramPct: 60, processGroupGone: false }), seq: 2 });
    expect(dirty).toMatchObject({ released: false });
    expect(dirty.rejected).toBeUndefined(); // valid and recorded, just not clean
    // the probe taken earlier (seq 1, at 10) arrives late and says "clean"
    const late = confirmRemoteClean(dirty.book, 'A', { ...clean(dirty.book, 'A', 10), seq: 1 });
    expect(late).toMatchObject({ released: false, rejected: 'stale' });
    expect(late.book).toBe(dirty.book);
    expect(state(late.book, 'A')).toBe('releasing');
    expect(lease(late.book, 'A').cleanChecks).toMatchObject([{ seq: 2, processGroupGone: false }]);
    // a genuinely newer clean probe does open it
    expect(confirmRemoteClean(dirty.book, 'A', { ...clean(dirty.book, 'A', 30), seq: 3 }).released).toBe(true);
  });

  it('same or lower sequence, or an earlier time, is stale; replays are rejected', () => {
    const rel = releasing();
    const first = confirmRemoteClean(rel, 'A', { ...clean(rel, 'A', 20, { maxVramPct: 50 }), seq: 5 });
    for (const over of [{ seq: 5, at: 21 }, { seq: 4, at: 21 }, { seq: 6, at: 19 }]) {
      expect(confirmRemoteClean(first.book, 'A', { ...clean(first.book, 'A', 25), ...over }), JSON.stringify(over)).toMatchObject({ rejected: 'stale' });
    }
    expect(confirmRemoteClean(first.book, 'A', { ...clean(first.book, 'A', 20), seq: 6 }).released).toBe(true); // same time, newer seq
  });

  it('rejects a missing or malformed sequence as invalid', () => {
    const rel = releasing();
    for (const seq of [-1, 1.5, Number.NaN, undefined as never]) {
      expect(confirmRemoteClean(rel, 'A', { ...clean(rel, 'A', 10), seq }).rejected).toBe('invalid');
    }
  });
});

describe('run binding across every release path', () => {
  const ran = (extra: { ttlSec?: number } = {}) => startRun(req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ...extra }).book, 'A', 'run-1');

  it('TTL expiry keeps the run bound: an unrelated run (or no run) cannot release an expired lease', () => {
    const exp = expireDue(ran({ ttlSec: 1 }), 5_000);
    expect(state(exp, 'A')).toBe('releasing');
    expect(lease(exp, 'A')).toMatchObject({ releaseReason: 'expired', runIds: ['run-1'] });
    expect(confirmRemoteClean(exp, 'A', clean(exp, 'A', 5_001, { runId: 'run-OTHER' }))).toMatchObject({ released: false, rejected: 'unbound' });
    expect(confirmRemoteClean(exp, 'A', clean(exp, 'A', 5_001))).toMatchObject({ released: false, rejected: 'unbound' });
    const ok = confirmRemoteClean(exp, 'A', clean(exp, 'A', 5_002, { runId: 'run-1' }));
    expect(ok.released).toBe(true);
    expect(state(ok.book, 'A')).toBe('expired');
  });

  it('every release path inherits the run (requested, job_done, stopped)', () => {
    for (const reason of ['requested', 'job_done', 'stopped'] as const) {
      const rel = beginRelease(ran(), 'A', reason, 10);
      expect(lease(rel, 'A').runIds, reason).toEqual(['run-1']);
      expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { runId: 'run-x' })).rejected, reason).toBe('unbound');
    }
  });

  it('a lease that never ran only accepts an observation that names no run', () => {
    const rel = beginRelease(req(createLeaseBook(topology), 'A', 'slotA').book, 'A', 'requested', 10);
    expect(lease(rel, 'A').runIds).toEqual([]);
    expect(lease(rel, 'A').runUnknown).toBeUndefined();
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { runId: 'run-1' }))).toMatchObject({ released: false, rejected: 'unbound' });
    expect(confirmRemoteClean(rel, 'A', clean(rel, 'A', 11)).released).toBe(true);
  });

  it('every run that executed needs its own clean confirmation', () => {
    const two = startRun(ran(), 'A', 'run-2');
    const rel = beginRelease(two, 'A', 'job_done', 10);
    const first = confirmRemoteClean(rel, 'A', clean(rel, 'A', 11, { runId: 'run-1' }));
    expect(first.released).toBe(false);
    expect(state(first.book, 'A')).toBe('releasing');
    const dirty2 = confirmRemoteClean(first.book, 'A', clean(first.book, 'A', 12, { runId: 'run-2', processGroupGone: false }));
    expect(dirty2.released).toBe(false);
    const clean2 = confirmRemoteClean(dirty2.book, 'A', clean(dirty2.book, 'A', 13, { runId: 'run-2' }));
    expect(clean2.released).toBe(true);
  });

  it('run unknown is not "never ran": no run confirmation (or none) releases it; only a human override does', () => {
    const unknown = beginRelease(markRunUnknown(req(createLeaseBook(topology), 'A', 'slotA').book, 'A'), 'A', 'expired', 10);
    expect(lease(unknown, 'A')).toMatchObject({ runUnknown: true, runIds: [] });
    for (const over of [{ runId: 'run-whatever' }, {}]) {
      const r = confirmRemoteClean(unknown, 'A', clean(unknown, 'A', 11, over));
      expect(r).toMatchObject({ released: false, rejected: 'unbound' });
      expect(state(r.book, 'A')).toBe('releasing');
    }
    const w = req(unknown, 'W', 'full');
    expect(w.granted).toEqual([]);
    const r = overrideRelease(w.book, 'A', { trigger: human('t1'), by: 'blyu', reason: 'ran something, id lost', now: 20 });
    expect(state(r.book, 'A')).toBe('expired');
    expect(r.granted).toEqual(['W']);
  });

  it('startRun only works on an active lease with a fresh non-empty id', () => {
    const active = req(createLeaseBook(topology), 'A', 'slotA').book;
    expect(() => startRun(active, 'A', '')).toThrow(LeaseError);
    expect(() => startRun(startRun(active, 'A', 'r'), 'A', 'r')).toThrow(/already started/);
    expect(() => startRun(beginRelease(active, 'A', 'requested', 5), 'A', 'r')).toThrow(/active/);
    expect(() => startRun(req(active, 'Q', 'full').book, 'Q', 'r')).toThrow(/active/);
  });
});

describe('time validation (heartbeat and every transition)', () => {
  const withTtl = () => req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ttlSec: 60 }).book;

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])('heartbeat with now=%s is rejected and the lease is unchanged', (now) => {
    const b = withTtl();
    expect(() => heartbeatLease(b, 'A', 'T-A', now)).toThrow(/finite/);
    expect(lease(b, 'A')).toMatchObject({ expiresAt: 60_000 });
    expect(lease(b, 'A').heartbeatAt).toBeUndefined();
    // and it can still expire
    expect(state(expireDue(b, 60_000), 'A')).toBe('releasing');
  });

  it('a ttl whose expiry would not be finite is rejected up front, so a lease can never be unable to expire', () => {
    expect(() => req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ttlSec: Number.MAX_VALUE })).toThrow(LeaseError);
    expect(() => req(createLeaseBook(topology), 'A', 'slotA', { now: 1.7e308, ttlSec: 1e305 })).toThrow(LeaseError);
  });

  it('other transitions reject non-finite times as well', () => {
    const b = withTtl();
    expect(() => expireDue(b, Number.NaN)).toThrow(LeaseError);
    expect(() => beginRelease(b, 'A', 'requested', Number.NaN)).toThrow(LeaseError);
    expect(() => schedule(b, Number.NaN)).toThrow(LeaseError);
    expect(() => req(b, 'X', 'slotB', { now: Number.NaN })).toThrow(LeaseError);
    const q = req(b, 'W', 'full').book;
    expect(() => cancelQueued(q, 'W', Number.NaN)).toThrow(LeaseError);
    const rel = beginRelease(b, 'A', 'requested', 5);
    expect(() => overrideRelease(rel, 'A', { trigger: human(), by: 'b', reason: 'r', now: Number.NaN })).toThrow(LeaseError);
    expect(state(rel, 'A')).toBe('releasing');
  });
});

describe('restoreLeaseBook keeps the enqueue sequence', () => {
  it('derives the next sequence from the loaded leases and preserves FIFO order', () => {
    let book = req(createLeaseBook(topology), 'A', 'full', { now: 0 }).book;
    book = req(book, 'z-first', 'slotA', { now: 5 }).book;
    book = req(book, 'a-second', 'slotA', { now: 5 }).book;
    expect(book.leases.map((l) => l.seq)).toEqual([1, 2, 3]);
    // "restart": persisted rows come back in arbitrary order, then the book is rebuilt
    const restored = restoreLeaseBook(topology, [...book.leases].reverse());
    expect(restored.nextSeq).toBe(4);
    expect(restored.leases.map((l) => l.id)).toEqual(['A', 'z-first', 'a-second']);
    const after = req(restored, 'D', 'slotB', { now: 5 });
    expect(after.book.leases.find((l) => l.id === 'D')!.seq).toBe(4);
    // FIFO among equals survives: z-first (seq 2) beats a-second (seq 3) after A releases
    const rel = beginRelease(after.book, 'A', 'requested', 6);
    const done = confirmRemoteClean(rel, 'A', clean(rel, 'A', 7));
    expect(done.granted).toEqual(expect.arrayContaining(['z-first']));
    expect(state(done.book, 'a-second')).toBe('queued');
  });

  it('rejects duplicate ids, duplicate or non-positive sequences', () => {
    const book = req(req(createLeaseBook(topology), 'A', 'slotA').book, 'B', 'slotB').book;
    const [a, b] = book.leases;
    expect(() => restoreLeaseBook(topology, [a!, a!])).toThrow(/duplicate lease id/);
    expect(() => restoreLeaseBook(topology, [a!, { ...b!, seq: a!.seq }])).toThrow(/duplicate lease seq/);
    expect(() => restoreLeaseBook(topology, [{ ...a!, seq: 0 }])).toThrow(/positive integer/);
    expect(restoreLeaseBook(topology, []).nextSeq).toBe(1);
  });

  it('detaches restored leases from the caller\'s objects and rejects non-JSON ones', () => {
    const book = req(createLeaseBook(topology), 'A', 'slotA').book;
    const mutable = structuredClone(book.leases[0]!) as unknown as { gpus: number[] };
    const restored = restoreLeaseBook(topology, [mutable as never]);
    mutable.gpus.push(99);
    expect(restored.leases[0]!.gpus).toEqual([0, 1, 2, 3]);
    expect(() => restoreLeaseBook(topology, [{ ...book.leases[0]!, purpose: new Map() as never }])).toThrow(LeaseError);
  });
});

describe('release time is when the transition is applied, not when the probe was taken', () => {
  it('a late-delivered older probe cannot move the release (and the successor\'s TTL) into the past', () => {
    // run A and run B ran on one lease; the release starts at 10
    let book = req(createLeaseBook(topology), 'L', 'full', { now: 0 }).book;
    book = startRun(book, 'L', 'run-A');
    book = startRun(book, 'L', 'run-B');
    book = beginRelease(book, 'L', 'job_done', 10);
    // a successor asks for the GPUs at t=50 with a 30 s TTL
    book = req(book, 'W', 'slotA', { now: 50, ttlSec: 30 }).book;
    expect(state(book, 'W')).toBe('queued');

    // run A's probe was taken at 100 and delivered at 101: still waiting for run B
    const a = confirmCore(book, 'L', clean(book, 'L', 100, { runId: 'run-A' }), 101);
    expect(a.released).toBe(false);
    // run B's probe was taken EARLIER (at 20) but is delivered only now, at 150
    const b = confirmCore(a.book, 'L', clean(a.book, 'L', 20, { runId: 'run-B' }), 150);
    expect(b.released).toBe(true);
    expect(lease(b.book, 'L')).toMatchObject({ state: 'released', releasedAt: 150 }); // not 20
    expect(b.granted).toEqual(['W']);
    expect(lease(b.book, 'W')).toMatchObject({ grantedAt: 150, expiresAt: 150 + 30_000 }); // not 20 + 30_000
  });

  it('the evidence timestamp stays on the recorded observation', () => {
    const rel = beginRelease(req(createLeaseBook(topology), 'L', 'slotA', { now: 0 }).book, 'L', 'requested', 10);
    const done = confirmCore(rel, 'L', clean(rel, 'L', 40), 77);
    expect(lease(done.book, 'L').cleanChecks[0]).toMatchObject({ at: 40 });
    expect(lease(done.book, 'L').releasedAt).toBe(77);
  });

  it('a dirty-then-clean sequence releases at the time of the clean delivery', () => {
    const rel = beginRelease(req(createLeaseBook(topology), 'L', 'slotA', { now: 0 }).book, 'L', 'requested', 10);
    const dirty = confirmCore(rel, 'L', clean(rel, 'L', 15, { maxVramPct: 50 }), 16);
    const ok = confirmCore(dirty.book, 'L', clean(dirty.book, 'L', 30), 31);
    expect(lease(ok.book, 'L')).toMatchObject({ state: 'released', releasedAt: 31 });
  });

  it('requires a finite application time', () => {
    const rel = beginRelease(req(createLeaseBook(topology), 'L', 'slotA', { now: 0 }).book, 'L', 'requested', 10);
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => confirmCore(rel, 'L', clean(rel, 'L', 11), now)).toThrow(LeaseError);
    }
  });
});

describe('a run cannot start at or after expiry (before the sweep)', () => {
  const withTtl = () => req(createLeaseBook(topology), 'A', 'slotA', { now: 0, ttlSec: 60 }).book; // expires at 60_000

  it('rejects a start at the expiry instant and after it, even though the lease is still marked active', () => {
    const b = withTtl();
    expect(state(b, 'A')).toBe('active'); // the expiry sweep has not run
    expect(() => startRunCore(b, 'A', 'late', 60_000)).toThrow(/expired/);
    expect(() => startRunCore(b, 'A', 'later', 90_000)).toThrow(/expired/);
    expect(lease(b, 'A').runIds).toEqual([]);
    // the sweep then finds a lease that never ran
    const swept = expireDue(b, 90_000);
    expect(lease(swept, 'A')).toMatchObject({ state: 'releasing', runIds: [] });
  });

  it('allows a start just before expiry, and a heartbeat moves the deadline', () => {
    const b = withTtl();
    expect(lease(startRunCore(b, 'A', 'ok', 59_999), 'A').runIds).toEqual(['ok']);
    const renewed = heartbeatLease(b, 'A', 'T-A', 30_000); // expires at 90_000 now
    expect(lease(startRunCore(renewed, 'A', 'ok', 80_000), 'A').runIds).toEqual(['ok']);
    expect(() => startRunCore(renewed, 'A', 'x', 90_000)).toThrow(/expired/);
  });

  it('a lease without a TTL never blocks a start on expiry; the time must still be finite', () => {
    const noTtl = req(createLeaseBook(topology), 'N', 'slotB', { now: 0 }).book;
    expect(lease(startRunCore(noTtl, 'N', 'r', 1e12), 'N').runIds).toEqual(['r']);
    expect(() => startRunCore(noTtl, 'N', 'r2', Number.NaN)).toThrow(LeaseError);
  });
});

describe('the book does not keep or freeze the caller\'s observation object', () => {
  it('copies the validated fields: the caller\'s object stays mutable and later edits do not leak in', () => {
    const rel = beginRelease(req(createLeaseBook(topology), 'L', 'slotA', { now: 0 }).book, 'L', 'requested', 10);
    const mine = { ...clean(rel, 'L', 20, { maxVramPct: 40 }), probeHost: 'node-7', raw: { smi: 'x' } } as RemoteCleanCheck & Record<string, unknown>;
    const r = confirmCore(rel, 'L', mine, 21);
    expect(r.released).toBe(false);
    expect(Object.isFrozen(mine)).toBe(false);
    mine.maxVramPct = 0; // a later edit by the caller...
    mine.processGroupGone = true;
    (mine as { at: number }).at = 999;
    const stored = lease(r.book, 'L').cleanChecks[0]!;
    expect(stored.maxVramPct).toBe(40); // ... does not rewrite history
    expect(stored.processGroupGone).toBe(true);
    expect(stored.at).toBe(20);
    expect(stored).not.toBe(mine);
    expect(Object.keys(stored).sort()).toEqual(['at', 'maxVramPct', 'processGroupGone', 'releaseId', 'seq']); // no extras
    expect(Object.isFrozen(stored)).toBe(true);
  });

  it('a runId is carried over, and omitted when absent', () => {
    let b = startRun(req(createLeaseBook(topology), 'L', 'slotA', { now: 0 }).book, 'L', 'run-1');
    b = beginRelease(b, 'L', 'job_done', 10);
    const withRun = confirmCore(b, 'L', clean(b, 'L', 11, { runId: 'run-1', maxVramPct: 30 }), 12);
    expect(Object.keys(lease(withRun.book, 'L').cleanChecks[0]!).sort()).toEqual(['at', 'maxVramPct', 'processGroupGone', 'releaseId', 'runId', 'seq']);
    const none = beginRelease(req(createLeaseBook(topology), 'M', 'slotA', { now: 0 }).book, 'M', 'requested', 10);
    const bare = confirmCore(none, 'M', clean(none, 'M', 11, { maxVramPct: 30 }), 12);
    expect(Object.keys(lease(bare.book, 'M').cleanChecks[0]!)).not.toContain('runId');
  });
});
