import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginRelease,
  confirmRemoteClean as confirmCore,
  createLeaseBook,
  expireDue,
  heartbeatLease,
  markRunUnknown,
  overrideRelease,
  requestLease,
  restoreLeaseBook,
  startRun as startRunCore,
  type GpuLeaseBook,
  type RemoteCleanCheck,
} from '../../src/core/gpu-leases';
import { loadLeases, saveLease } from '../../src/store/leases';
import { MIGRATIONS } from '../../src/store/schema';
import { Store } from '../../src/store/sqlite';

// the book is exercised at fixed times well before any TTL here; the probe time doubles as the application time
const confirmRemoteClean = (b: GpuLeaseBook, id: string, c: RemoteCleanCheck) => confirmCore(b, id, c, c.at);
const startRun = (b: GpuLeaseBook, id: string, runId: string) => startRunCore(b, id, runId, 1_000);

const full = [0, 1, 2, 3, 4, 5, 6, 7];
const topology = {
  t1: { full, slotA: [0, 1, 2, 3] },
  t2: { full },
  t3: { full },
  t4: { full },
  t5: { full },
  t6: { full },
};
const tickets = ['act', 'rel', 'q', 'ok', 'exp', 'ovr', 'unk', 'z-first', 'a-second', 'late'].map((n) => `T-${n}`);

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-leases-'));
  store = Store.open(dir);
  store.atomic(({ db }) => {
    for (const t of Object.keys(topology)) db.prepare("INSERT INTO gpu_targets VALUES (?, '{}', '{}', 0)").run(t);
    tickets.forEach((id, i) => {
      db.prepare("INSERT INTO tickets VALUES (?, NULL, 'T', ?, 'default', 1, NULL, '{}', 'sess', NULL, 'd', '{}', NULL, NULL, '{}', 0, 0)").run(id, `short-${i}`);
    });
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let probe = 0;
const req = (book: GpuLeaseBook, id: string, targetId: string, over: { ttlSec?: number; priority?: number; slotName?: string; now?: number } = {}) =>
  requestLease(book, { id, targetId, slotName: over.slotName ?? 'full', ticketId: `T-${id}`, purpose: 'bench', now: over.now ?? 1_000, ...over }).book;
const clean = (b: GpuLeaseBook, id: string, at: number, over: Partial<RemoteCleanCheck> = {}): RemoteCleanCheck => ({
  releaseId: b.leases.find((l) => l.id === id)!.releaseId!,
  seq: ++probe,
  processGroupGone: true,
  maxVramPct: 0.25,
  at,
  ...over,
});

/** One book holding a lease in every interesting state. */
function everyState(): GpuLeaseBook {
  let b = createLeaseBook(topology);
  b = req(b, 'act', 't1', { ttlSec: 120, priority: 10 }); // active, renewed
  b = heartbeatLease(b, 'act', 'T-act', 5_000);
  b = req(b, 'rel', 't2', { ttlSec: 30 }); // releasing, bound to a run
  b = startRun(b, 'rel', 'run-77');
  b = req(b, 'q', 't1', { ttlSec: 600, priority: 3 }); // queued behind act
  b = req(b, 'ok', 't3'); // released after a clean confirmation
  b = beginRelease(b, 'ok', 'requested', 2_000);
  b = confirmRemoteClean(b, 'ok', clean(b, 'ok', 2_500)).book;
  b = req(b, 'exp', 't4', { ttlSec: 1 }); // expired after the fence, with its run
  b = startRun(b, 'exp', 'run-e');
  b = expireDue(b, 5_000);
  b = confirmRemoteClean(b, 'exp', clean(b, 'exp', 5_100, { runId: 'run-e', maxVramPct: 1 })).book;
  b = beginRelease(b, 'rel', 'job_done', 9_000);
  b = req(b, 'ovr', 't5'); // released by human override
  b = startRun(b, 'ovr', 'run-9');
  b = beginRelease(b, 'ovr', 'stopped', 3_000);
  b = overrideRelease(b, 'ovr', { trigger: { id: 't-9', sourceId: 'web', human: true }, by: 'blyu', reason: 'node lost', now: 4_000 }).book;
  b = req(b, 'unk', 't6'); // run unknown, still releasing
  b = markRunUnknown(b, 'unk');
  b = beginRelease(b, 'unk', 'stopped', 6_000);
  return b;
}

describe('gpu_leases schema (single initial migration)', () => {
  it('is one migration that already has the lease-state columns', () => {
    expect(MIGRATIONS).toHaveLength(1);
    expect(store.schemaVersion).toBe(1);
    const cols = (store.read.prepare('PRAGMA table_info(gpu_leases)').all() as { name: string }[]).map((c) => c.name);
    for (const c of ['seq', 'ttl_sec', 'heartbeat_at', 'run_ids_json', 'run_unknown', 'release_reason', 'release_id', 'releasing_at', 'clean_checks_json', 'override_json']) {
      expect(cols, c).toContain(c);
    }
  });

  it('enforces a unique, positive enqueue sequence', () => {
    const b = req(req(createLeaseBook(topology), 'act', 't1'), 'rel', 't2');
    const [a, r] = b.leases;
    saveLease(store, a!);
    expect(() => saveLease(store, { ...r!, seq: a!.seq })).toThrow(/UNIQUE/);
    expect(() => saveLease(store, { ...r!, seq: 0 })).toThrow(/CHECK/);
    saveLease(store, r!);
    expect(store.read.prepare('SELECT COUNT(*) AS n FROM gpu_leases').get()).toEqual({ n: 2 });
  });
});

describe('gpu_leases round trip', () => {
  it('every lease state round-trips exactly: queued (seq, ttl), active (heartbeat), releasing (runs), released/expired, override, run unknown', () => {
    const book = everyState();
    expect(book.leases.map((l) => l.state).sort()).toEqual(['active', 'expired', 'queued', 'releasing', 'releasing', 'released', 'released'].sort());
    for (const l of book.leases) saveLease(store, l);

    const loaded = loadLeases(store);
    expect(loaded).toHaveLength(book.leases.length);
    for (const l of book.leases) expect(loaded.find((x) => x.id === l.id), l.id).toEqual(l);
    const byId = Object.fromEntries(loaded.map((l) => [l.id, l]));
    expect(byId.q).toMatchObject({ state: 'queued', ttlSec: 600, priority: 3, seq: 3 });
    expect(byId.act).toMatchObject({ state: 'active', heartbeatAt: 5_000, expiresAt: 125_000 });
    expect(byId.rel).toMatchObject({ state: 'releasing', releaseReason: 'job_done', releaseId: 'rel@9000', runIds: ['run-77'], releasingAt: 9_000, cleanChecks: [] });
    expect(byId.ok!.cleanChecks).toEqual([expect.objectContaining({ releaseId: 'ok@2000', processGroupGone: true, maxVramPct: 0.25, at: 2_500 })]);
    expect(byId.exp).toMatchObject({ state: 'expired', releaseReason: 'expired', runIds: ['run-e'] });
    expect(byId.ovr!.override).toEqual({ by: 'blyu', reason: 'node lost', triggerId: 't-9', at: 4_000 });
    expect(byId.unk).toMatchObject({ state: 'releasing', runUnknown: true, runIds: [] });
    expect(byId.ok!.runUnknown).toBeUndefined();
  });

  it('saving again updates the row (queued -> active -> releasing -> released)', () => {
    let book = req(createLeaseBook(topology), 'act', 't1');
    book = req(book, 'q', 't1'); // queued behind act
    book.leases.forEach((l) => saveLease(store, l));
    expect(loadLeases(store).map((l) => [l.id, l.state])).toEqual([['act', 'active'], ['q', 'queued']]);
    book = beginRelease(book, 'act', 'requested', 2_000);
    const done = confirmRemoteClean(book, 'act', clean(book, 'act', 2_001));
    done.book.leases.forEach((l) => saveLease(store, l));
    expect(loadLeases(store).map((l) => [l.id, l.state])).toEqual([['act', 'released'], ['q', 'active']]);
  });
});

describe('hydration keeps the queue sequence', () => {
  it('a restored book continues the sequence and keeps FIFO order across a restart', () => {
    // one active lease holds GPUs; two requests queue behind it in the same millisecond, ids sorting against enqueue order
    let book = req(createLeaseBook(topology), 'act', 't1', { now: 0 });
    book = req(book, 'z-first', 't1', { now: 5 });
    book = req(book, 'a-second', 't1', { now: 5 });
    book.leases.forEach((l) => saveLease(store, l));
    store.close();

    store = Store.open(dir); // restart
    const loaded = loadLeases(store);
    expect(loaded.map((l) => [l.id, l.seq])).toEqual([['act', 1], ['z-first', 2], ['a-second', 3]]);
    let restored = restoreLeaseBook(topology, loaded);
    expect(restored.nextSeq).toBe(4);
    restored = req(restored, 'late', 't1', { now: 5 });
    expect(restored.leases.find((l) => l.id === 'late')!.seq).toBe(4);
    saveLease(store, restored.leases.find((l) => l.id === 'late')!);

    const rel = beginRelease(restored, 'act', 'requested', 6);
    const done = confirmRemoteClean(rel, 'act', clean(rel, 'act', 7));
    expect(done.granted).toEqual(['z-first']); // enqueue order, not id order
    expect(done.book.leases.find((l) => l.id === 'a-second')!.state).toBe('queued');
    // and a book restored from rows that were saved after the restart still derives 5 next
    expect(restoreLeaseBook(topology, loadLeases(store)).nextSeq).toBe(5);
  });
});
