import { describe, expect, it } from 'vitest';
import {
  emptyIntake,
  fanout,
  finishEval,
  followThread,
  IntakeError,
  ingest,
  invalidateEval,
  startEval,
  staleEvals,
  type IntakeState,
  type TriggerInput,
} from '../../src/core/intake';

const input = (externalId: string, extra: Partial<TriggerInput> = {}): TriggerInput => ({
  sourceId: 'console',
  externalId,
  primaryThread: 'console:main',
  human: true,
  actor: 'blyu',
  payload: { text: externalId },
  ...extra,
});

const finish = (s: IntakeState, evalId: string, kind: 'accept' | 'attach' | 'stop' | 'ignore' | 'unavailable', over = {}) =>
  finishEval(s, { threadKey: 'console:main', evalId, kind, decisionId: `d-${evalId}-${kind}`, reason: null, now: 9, ...over });

describe('trigger intake', () => {
  it('dedups on (source_id, external_id) and leaves state untouched', () => {
    const a = ingest(emptyIntake(), input('m1'), 'tr1', 1);
    expect(a.duplicate).toBe(false);
    const b = ingest(a.state, input('m1', { payload: { text: 'edited' } }), 'tr2', 2);
    expect(b.duplicate).toBe(true);
    expect(b.trigger.id).toBe('tr1');
    expect(b.state).toBe(a.state);
    expect(b.state.threads['console:main']!.pending).toEqual(['tr1']);
  });

  it('same external id from another source is a different trigger', () => {
    const a = ingest(emptyIntake(), input('m1'), 'tr1', 1);
    const b = ingest(a.state, input('m1', { sourceId: 'github', primaryThread: 'github:x' }), 'tr2', 2);
    expect(b.duplicate).toBe(false);
  });

  it('rejects an internal trigger id that is already used by another dedup key', () => {
    const a = ingest(emptyIntake(), input('m1'), 'tr1', 1);
    expect(() => ingest(a.state, input('m2'), 'tr1', 2)).toThrow(/already used/);
    // the original trigger and its dedup key are intact
    expect(a.state.triggers.tr1!.externalId).toBe('m1');
    expect(Object.keys(a.state.keys)).toHaveLength(1);
  });

  it('snapshots the trigger: later edits of the caller payload do not change the stored trigger', () => {
    const payload = { text: 'a', nested: { list: [1] } };
    const r = ingest(emptyIntake(), input('m1', { payload }), 'tr1', 1);
    payload.nested.list.push(2);
    payload.text = 'changed';
    expect(r.trigger.payload).toEqual({ text: 'a', nested: { list: [1] } });
    expect(Object.isFrozen(r.trigger)).toBe(true);
    expect(() => ((r.trigger.payload as { text: string }).text = 'x')).toThrow(TypeError);
  });

  it('validates trigger data and canonical thread keys', () => {
    const bad = (extra: Partial<TriggerInput>) => () => ingest(emptyIntake(), input('m1', extra), 'tr1', 1);
    expect(bad({ sourceId: '' })).toThrow(IntakeError);
    expect(bad({ externalId: ' ' })).toThrow(IntakeError);
    expect(bad({ actor: '' })).toThrow(IntakeError);
    expect(bad({ human: 'yes' as never })).toThrow(IntakeError);
    expect(bad({ primaryThread: 'main' })).toThrow(/invalid thread key/);
    expect(bad({ primaryThread: 'github:x' })).toThrow(/does not belong/); // key source must be the trigger's source
    expect(bad({ relatedThreads: ['nokey'] })).toThrow(/invalid thread key/);
    expect(() => ingest(emptyIntake(), input('m1'), '', 1)).toThrow(IntakeError);
  });

  it('inherited names are not triggers or threads', () => {
    const s = ingest(emptyIntake(), input('constructor'), 'constructor', 1).state;
    expect(s.triggers.constructor).toBeDefined();
    expect(() => fanout(emptyIntake(), 'constructor')).toThrow(/not found/);
    expect(startEval(emptyIntake(), 'constructor:x', 'e', 'h', 1)).toBeNull();
  });
});

describe('Eval batches and decisions', () => {
  it('batches pending triggers per thread and evaluates them serially', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = ingest(s, input('m2'), 'tr2', 2).state;
    s = ingest(s, input('o1', { primaryThread: 'console:other' }), 'tr3', 3).state;

    const started = startEval(s, 'console:main', 'e1', 'h1', 4)!;
    expect(started.batch.map((t) => t.id)).toEqual(['tr1', 'tr2']);
    s = started.state;
    expect(s.threads['console:main']!.pending).toEqual([]);
    expect(startEval(s, 'console:main', 'e2', 'h1', 5)).toBeNull(); // busy

    // arrives during the evaluation: waits for the next batch
    s = ingest(s, input('m3'), 'tr4', 6).state;
    expect(s.threads['console:main']!.pending).toEqual(['tr4']);
    expect(startEval(s, 'console:other', 'e3', 'h1', 6)!.batch.map((t) => t.id)).toEqual(['tr3']);
    expect(startEval(emptyIntake(), 'none:x', 'e', 'h', 1)).toBeNull();
  });

  it.each(['accept', 'attach'] as const)('%s subscribes the ticket and records the decision with the eval policy version', (kind) => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'policy-h1', 2)!.state;
    const done = finish(s, 'e1', kind, { reason: { why: 'ok' }, ticketId: 'T1' });
    expect(done.decision).toMatchObject({ kind, evalId: 'e1', triggerIds: ['tr1'], policyVersion: 'policy-h1', dismissed: false });
    expect(done.state.threads['console:main']).toMatchObject({ subscriptions: ['T1'], evaluating: null });
    expect(done.state.decisions).toHaveLength(1);
  });

  it.each(['stop', 'ignore'] as const)('%s consumes the batch without subscribing', (kind) => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    const done = finish(s, 'e1', kind);
    expect(done.state.threads['console:main']).toMatchObject({ subscriptions: [], pending: [], evaluating: null });
  });

  it('unavailable puts the batch back in front of the queue', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    s = ingest(s, input('m2'), 'tr2', 3).state;
    const done = finish(s, 'e1', 'unavailable', { reason: 'timeout' });
    expect(done.state.threads['console:main']).toMatchObject({ pending: ['tr1', 'tr2'], evaluating: null, expiredCount: 1 });
  });

  it('accept without ticketId or without an evaluation is rejected', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    expect(() => finish(s, 'e1', 'ignore')).toThrow(IntakeError);
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    expect(() => finish(s, 'e1', 'accept')).toThrow(/ticketId/);
  });

  it('a late result of an older Eval cannot decide a newer batch', () => {
    // e1 evaluates tr1 and comes back unavailable (batch re-queued) ...
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    s = finish(s, 'e1', 'unavailable').state;
    // ... a replacement e2 starts with a newly arrived trigger in the batch
    s = ingest(s, input('m2'), 'tr2', 3).state;
    const e2 = startEval(s, 'console:main', 'e2', 'h', 4)!;
    expect(e2.batch.map((t) => t.id)).toEqual(['tr1', 'tr2']);
    s = e2.state;
    // the straggling e1 result must be rejected and leave e2's batch untouched
    expect(() => finish(s, 'e1', 'ignore')).toThrow(/not the current evaluation/);
    expect(s.threads['console:main']!.evaluating!.id).toBe('e2');
    expect(s.decisions).toHaveLength(1);
    // e2 completes normally
    expect(finish(s, 'e2', 'ignore').decision.triggerIds).toEqual(['tr1', 'tr2']);
  });

  it('reuse of a finished or retired eval id is rejected', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    s = invalidateEval(s, 'console:main', 'e1', 'timeout', 3);
    s = ingest(s, input('m2'), 'tr2', 4).state;
    expect(() => startEval(s, 'console:main', 'e1', 'h', 5)).toThrow(/already used/);
  });

  it('rejects duplicate decision ids', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    s = finish(s, 'e1', 'ignore', { decisionId: 'dup' }).state;
    s = ingest(s, input('m2'), 'tr2', 3).state;
    s = startEval(s, 'console:main', 'e2', 'h', 4)!.state;
    expect(() => finish(s, 'e2', 'ignore', { decisionId: 'dup' })).toThrow(/decision dup exists/);
    expect(s.decisions).toHaveLength(1);
  });

  it('invalidate (timeout / policy revision) re-queues the batch; the retired eval can no longer finish', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'old', 2)!.state;
    expect(staleEvals(s, 'old')).toEqual([]);
    expect(staleEvals(s, 'new')).toEqual([{ threadKey: 'console:main', evalId: 'e1' }]);
    const inv = invalidateEval(s, 'console:main', 'e1', 'policy_changed', 3);
    expect(inv.threads['console:main']).toMatchObject({ pending: ['tr1'], evaluating: null, expiredCount: 0 });
    expect(() => finish(inv, 'e1', 'ignore')).toThrow(IntakeError);
    expect(() => invalidateEval(inv, 'console:main', 'e1', 'timeout', 4)).toThrow(IntakeError);
    // timeouts count as expired
    const t = invalidateEval(s, 'console:main', 'e1', 'timeout', 3);
    expect(t.threads['console:main']!.expiredCount).toBe(1);
  });
});

describe('related threads and read-only context (DESIGN.md §3.1)', () => {
  const pr = 'github:ROCm/ATOM#1';

  it('one canonical trigger; related threads get a context reference, not a pending entry', () => {
    const r = ingest(emptyIntake(), input('c1', { relatedThreads: [pr, 'console:main'] }), 'tr1', 1);
    expect(r.trigger.relatedThreads).toEqual([pr]); // own thread filtered out
    expect(Object.keys(r.state.triggers)).toEqual(['tr1']);
    expect(r.state.threads['console:main']!.pending).toEqual(['tr1']);
    expect(r.state.threads[pr]).toMatchObject({ pending: [], related: ['tr1'], sourceId: 'github' });
    // no Eval for the related thread
    expect(startEval(r.state, pr, 'e', 'h', 2)).toBeNull();
  });

  it('owners (subscriptions) are distinct from read-only context', () => {
    let s = ingest(emptyIntake(), input('c1', { relatedThreads: [pr] }), 'tr1', 1).state;
    s = followThread(s, 'console:main', 'T-owner', 'owner', 2);
    s = followThread(s, 'console:main', 'T-ctx', 'context', 2);
    s = followThread(s, pr, 'T-pr-owner', 'owner', 2);
    s = followThread(s, pr, 'T-pr-ctx', 'context', 2);
    const f = fanout(s, 'tr1');
    expect(f.owners).toEqual(['T-owner']);
    expect(f.context.sort()).toEqual(['T-ctx', 'T-pr-ctx', 'T-pr-owner']);
  });

  it('context never downgrades an owner; owner promotes context', () => {
    let s = followThread(emptyIntake(), 'console:main', 'T1', 'owner', 1);
    s = followThread(s, 'console:main', 'T1', 'context', 2);
    expect(s.threads['console:main']).toMatchObject({ subscriptions: ['T1'], context: [] });
    s = followThread(s, 'console:main', 'T2', 'context', 3);
    s = followThread(s, 'console:main', 'T2', 'owner', 4);
    expect(s.threads['console:main']).toMatchObject({ subscriptions: ['T1', 'T2'], context: [] });
    // a ticket that both owns and appears as related context is listed once, as owner
    s = ingest(s, input('c1', { relatedThreads: [pr] }), 'tr1', 5).state;
    s = followThread(s, pr, 'T1', 'context', 6);
    expect(fanout(s, 'tr1')).toEqual({ owners: ['T1', 'T2'], context: [] });
  });

  it('accept subscribes as owner (and removes prior context membership)', () => {
    let s = followThread(emptyIntake(), 'console:main', 'T1', 'context', 1);
    s = ingest(s, input('m1'), 'tr1', 2).state;
    s = startEval(s, 'console:main', 'e1', 'h', 3)!.state;
    s = finish(s, 'e1', 'accept', { ticketId: 'T1' }).state;
    expect(s.threads['console:main']).toMatchObject({ subscriptions: ['T1'], context: [] });
  });
});

describe('replay of a known event (dedup before validation)', () => {
  it('returns the canonical trigger even when the replay omits other fields', () => {
    const first = ingest(emptyIntake(), input('m1'), 'tr1', 1);
    const replays: Array<Partial<TriggerInput>> = [
      { actor: undefined },
      { human: undefined },
      { primaryThread: undefined },
      { payload: undefined },
    ];
    for (const over of replays) {
      const replay = ingest(first.state, { ...input('m1'), ...over } as TriggerInput, '', 2);
      expect(replay.duplicate, JSON.stringify(over)).toBe(true);
      expect(replay.trigger).toBe(first.trigger);
      expect(replay.state).toBe(first.state);
    }
    // a bare key is enough to identify the event
    const bare = ingest(first.state, { sourceId: 'console', externalId: 'm1' } as TriggerInput, 'tr-x', 2);
    expect(bare).toMatchObject({ duplicate: true, trigger: { id: 'tr1' } });
  });

  it('still validates everything for a NEW event, and the key parts for a replay', () => {
    const first = ingest(emptyIntake(), input('m1'), 'tr1', 1);
    expect(() => ingest(first.state, { ...input('m2'), actor: undefined } as never, 'tr2', 2)).toThrow(/actor/);
    expect(() => ingest(first.state, { ...input('m2'), human: undefined } as never, 'tr2', 2)).toThrow(/human/);
    expect(() => ingest(first.state, input('m2'), '', 2)).toThrow(/trigger id/);
    expect(() => ingest(first.state, { ...input('m1'), externalId: '' }, 'tr2', 2)).toThrow(/externalId/);
    expect(() => ingest(first.state, { ...input('m1'), sourceId: undefined } as never, 'tr2', 2)).toThrow(/sourceId/);
  });
});

describe('payloads must be finite, acyclic JSON (what a persistence round trip returns)', () => {
  class Custom {
    x = 1;
  }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const bad: Array<[string, unknown]> = [
    ['a Map', { m: new Map([['a', 1]]) }],
    ['a Set', new Set([1])],
    ['a Date', { when: new Date(0) }],
    ['a class instance', { c: new Custom() }],
    ['a function', { f: () => 1 }],
    ['an undefined field', { a: undefined }],
    ['NaN', { n: Number.NaN }],
    ['Infinity', [Number.POSITIVE_INFINITY]],
    ['a bigint', { b: 1n }],
    ['a symbol', { s: Symbol('s') }],
    ['a cycle', cyclic],
    ['a typed array', { t: new Uint8Array(2) }],
  ];

  it.each(bad)('rejects %s with an IntakeError and leaves the state untouched', (_n, payload) => {
    const base = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    expect(() => ingest(base, input('m2', { payload }), 'tr2', 2)).toThrow(IntakeError);
    expect(() => ingest(base, input('m2', { payload }), 'tr2', 2)).toThrow(/unsupported value/);
    expect(base.triggers.tr2).toBeUndefined();
  });

  it('rejects a non-finite timestamp too', () => {
    expect(() => ingest(emptyIntake(), input('m1'), 'tr1', Number.NaN)).toThrow(IntakeError);
  });

  it('stored payloads are detached, deeply immutable and survive JSON exactly', () => {
    const payload = { a: [1, { b: 'x' }], n: null, t: true, deep: { deeper: { k: 1 } } };
    const r = ingest(emptyIntake(), input('m1', { payload }), 'tr1', 1);
    expect(JSON.parse(JSON.stringify(r.trigger))).toEqual(r.trigger);
    expect(() => ((r.trigger.payload as typeof payload).deep.deeper.k = 2)).toThrow(TypeError);
    expect(() => (r.trigger.payload as typeof payload).a.push(3)).toThrow(TypeError);
    payload.deep.deeper.k = 99;
    expect((r.trigger.payload as typeof payload).deep.deeper.k).toBe(1);
  });

  it('keeps a "__proto__" key as an ordinary own key', () => {
    const payload = JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}');
    const r = ingest(emptyIntake(), input('m1', { payload }), 'tr1', 1);
    const stored = r.trigger.payload as Record<string, unknown>;
    expect(Object.hasOwn(stored, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a decision reason is validated the same way and a rejected one leaves the evaluation in place', () => {
    let s = ingest(emptyIntake(), input('m1'), 'tr1', 1).state;
    s = startEval(s, 'console:main', 'e1', 'h', 2)!.state;
    expect(() => finish(s, 'e1', 'ignore', { reason: new Map() })).toThrow(IntakeError);
    expect(s.threads['console:main']!.evaluating!.id).toBe('e1');
    expect(finish(s, 'e1', 'ignore', { reason: undefined }).decision.reason).toBeNull(); // undefined is normalized
  });
});
