import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EffectQueue, Later, Passes, type Effect } from '../../src/store/effects';
import { Store } from '../../src/store/sqlite';
import { withBackdoor } from '../store/backdoor';

let dir: string;
let store: Store;
let clock: number;
const now = () => clock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-fx-'));
  store = Store.open(dir);
  clock = 1_000;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const queue = (over: ConstructorParameters<typeof EffectQueue>[1] = {}) =>
  new EffectQueue(store, { now, backoff: { baseMs: 1000, maxMs: 8000 }, ...over });
const row = (kind: string, key: string) =>
  store.read.prepare('SELECT * FROM effects WHERE kind = ? AND effect_key = ?').get(kind, key) as
    | { attempts: number; due_at: number; last_error: string | null; generation: number }
    | undefined;

describe('persistence and dispatch', () => {
  it('persists effects in the same transaction as state; rollback leaves neither', () => {
    const q = queue();
    expect(() =>
      store.atomic((tx) => {
        tx.db.prepare("INSERT INTO kv VALUES ('state', '1', 0)").run();
        q.enqueue('notice', 'n1', { text: 'hi' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(q.pending()).toEqual([]);
    expect(store.read.prepare('SELECT COUNT(*) AS n FROM kv').get()).toEqual({ n: 0 });

    store.atomic((tx) => {
      tx.db.prepare("INSERT INTO kv VALUES ('state', '1', 0)").run();
      q.enqueue('notice', 'n1', { text: 'hi' });
    });
    expect(q.pending()).toHaveLength(1);
    expect(store.read.prepare('SELECT COUNT(*) AS n FROM kv').get()).toEqual({ n: 1 });
  });

  it('wakes the passes loop only after the outermost commit, never after rollback', () => {
    let wakes = 0;
    const q = queue({ onEnqueued: () => wakes++ });
    store.atomic(() => {
      q.enqueue('notice', 'a', 1);
      expect(wakes).toBe(0);
    });
    expect(wakes).toBe(1);
    expect(() =>
      store.atomic(() => {
        q.enqueue('notice', 'b', 1);
        throw new Error('x');
      }),
    ).toThrow();
    expect(wakes).toBe(1);
  });

  it('dispatches via the handler for its kind and removes the effect on success', async () => {
    const q = queue();
    const seen: unknown[] = [];
    q.enqueue('notice', 'a', { n: 1 });
    q.enqueue('reply', 'b', { n: 2 });
    const done = await new Passes(q, { notice: (e) => void seen.push(['notice', e.payload]), reply: (e) => void seen.push(['reply', e.payload]) }).runOnce();
    expect(done).toBe(2);
    expect(seen).toEqual([['notice', { n: 1 }], ['reply', { n: 2 }]]);
    expect(q.pending()).toEqual([]);
  });

  it('re-enqueue of the same key replaces the payload and bumps generation', () => {
    const q = queue();
    q.enqueue('notice', 'a', 1);
    q.enqueue('notice', 'a', 2);
    expect(q.pending()).toHaveLength(1);
    expect(q.pending()[0]).toMatchObject({ payload: 2, generation: 2, attempts: 0 });
  });

  it('does not delete a re-enqueued effect when a stale dispatch completes', async () => {
    const q = queue();
    q.enqueue('notice', 'a', 'old');
    const calls: unknown[] = [];
    const passes = new Passes(q, {
      notice: (e) => {
        calls.push(e.payload);
        if (e.payload === 'old') q.enqueue('notice', 'a', 'new'); // replaced while the old one is in flight
        else throw new Error('stop here'); // keep the new one pending for inspection
      },
    });
    await passes.runOnce();
    // the stale completion did not delete the replacement; it was dispatched next and failed
    expect(calls).toEqual(['old', 'new']);
    expect(q.pending()).toMatchObject([{ payload: 'new', generation: 2, attempts: 1 }]);
  });
});

describe('retry, backoff and Later', () => {
  it('failure: attempts+1 with exponential backoff, capped; success clears it', async () => {
    const q = queue();
    q.enqueue('notice', 'a', 1);
    let fail = true;
    const passes = new Passes(q, {
      notice: () => {
        if (fail) throw new Error('down');
      },
    });
    const dues: number[] = [];
    for (let i = 1; i <= 5; i++) {
      await passes.runOnce();
      expect(row('notice', 'a')).toMatchObject({ attempts: i, last_error: 'down' });
      dues.push(row('notice', 'a')!.due_at - clock);
      await passes.runOnce(); // not due yet: no extra attempt
      expect(row('notice', 'a')!.attempts).toBe(i);
      clock = row('notice', 'a')!.due_at;
    }
    expect(dues).toEqual([1000, 2000, 4000, 8000, 8000]);
    fail = false;
    expect(await passes.runOnce()).toBe(1);
    expect(row('notice', 'a')).toBeUndefined();
  });

  it('Later defers without counting a failure', async () => {
    const q = queue();
    q.enqueue('gpu_grant', 'a', 1);
    let ready = false;
    const passes = new Passes(q, {
      gpu_grant: () => {
        if (!ready) throw new Later(5000);
      },
    });
    expect(await passes.runOnce()).toBe(0);
    expect(row('gpu_grant', 'a')).toMatchObject({ attempts: 0, due_at: clock + 5000, last_error: null });
    clock += 4999;
    await passes.runOnce();
    expect(row('gpu_grant', 'a')!.attempts).toBe(0);
    clock += 1;
    ready = true;
    expect(await passes.runOnce()).toBe(1);
  });

  it('a kind without a handler counts as a failure instead of vanishing', async () => {
    const q = queue();
    q.enqueue('mystery', 'a', 1);
    await new Passes(q, {}).runOnce();
    expect(row('mystery', 'a')).toMatchObject({ attempts: 1 });
    expect(row('mystery', 'a')!.last_error).toMatch(/no handler/);
  });
});

describe('ordered kinds are strict FIFO', () => {
  it('a failing head blocks later effects of its kind, but not other kinds', async () => {
    const q = queue({ orderedKinds: ['delivery'] });
    q.enqueue('delivery', 'd1', 1);
    q.enqueue('delivery', 'd2', 2);
    q.enqueue('notice', 'n1', 3);
    const order: string[] = [];
    let failD1 = true;
    const passes = new Passes(q, {
      delivery: (e: Effect) => {
        if (e.key === 'd1' && failD1) throw new Error('worker busy');
        order.push(e.key);
      },
      notice: (e: Effect) => void order.push(e.key),
    });
    await passes.runOnce();
    expect(order).toEqual(['n1']); // d2 must not overtake d1
    expect(q.pending().map((e) => e.key)).toEqual(['d1', 'd2']);

    clock += 1000;
    failD1 = false;
    await passes.runOnce();
    expect(order).toEqual(['n1', 'd1', 'd2']);
  });

  it('a Later head also blocks followers until it completes', async () => {
    const q = queue({ orderedKinds: ['delivery'] });
    q.enqueue('delivery', 'd1', 1);
    q.enqueue('delivery', 'd2', 2);
    const order: string[] = [];
    let defer = true;
    const passes = new Passes(q, {
      delivery: (e) => {
        if (e.key === 'd1' && defer) throw new Later(100);
        order.push(e.key);
      },
    });
    await passes.runOnce();
    expect(order).toEqual([]);
    expect(row('delivery', 'd1')!.attempts).toBe(0);
    clock += 100;
    defer = false;
    await passes.runOnce();
    expect(order).toEqual(['d1', 'd2']);
  });

  it('unordered kinds are not blocked by a failing sibling', async () => {
    const q = queue();
    q.enqueue('notice', 'a', 1);
    q.enqueue('notice', 'b', 2);
    const done: string[] = [];
    await new Passes(q, {
      notice: (e) => {
        if (e.key === 'a') throw new Error('x');
        done.push(e.key);
      },
    }).runOnce();
    expect(done).toEqual(['b']);
  });
});

describe('restart recovery', () => {
  it('pending effects are dispatched again after the DB is reopened', async () => {
    const q1 = queue({ orderedKinds: ['delivery'] });
    store.atomic(() => {
      q1.enqueue('delivery', 'd1', { n: 1 });
      q1.enqueue('delivery', 'd2', { n: 2 });
      q1.enqueue('notice', 'n1', { n: 3 });
    });
    // d1 is attempted and fails, then the process "crashes"
    await new Passes(q1, { delivery: () => { throw new Error('crash'); }, notice: () => {} }).runOnce();
    store.close();

    store = Store.open(dir); // simulated restart
    clock += 60_000;
    const q2 = queue({ orderedKinds: ['delivery'] });
    expect(q2.pending().map((e) => e.key)).toEqual(['d1', 'd2']);
    expect(q2.pending()[0]).toMatchObject({ attempts: 1, lastError: 'crash', payload: { n: 1 } });

    const seen: string[] = [];
    await new Passes(q2, { delivery: (e) => void seen.push(e.key) }).runOnce();
    expect(seen).toEqual(['d1', 'd2']);
    expect(q2.pending()).toEqual([]);
  });

  it('wake() runs a pass; timer-driven start/stop works', async () => {
    const q = queue();
    q.enqueue('notice', 'a', 1);
    const seen: string[] = [];
    const passes = new Passes(q, { notice: (e) => void seen.push(e.key) }, { intervalMs: 20 });
    passes.wake();
    await new Promise((r) => setTimeout(r, 30));
    expect(seen).toEqual(['a']);

    q.enqueue('notice', 'b', 1);
    passes.start();
    await new Promise((r) => setTimeout(r, 100));
    await passes.stop();
    expect(seen).toEqual(['a', 'b']);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('dispatch happens only at the commit boundary', () => {
  it('wake() inside a transaction does not run handlers; a rollback means they never run', async () => {
    const q = queue();
    const seen: string[] = [];
    const passes = new Passes(q, { notice: (e) => void seen.push(e.key) });
    expect(() =>
      store.atomic(() => {
        q.enqueue('notice', 'ghost', 1);
        passes.wake(); // would read the uncommitted row and call the handler
        expect(seen).toEqual([]);
      }),
    ).not.toThrow();
    // committed: the deferred wake fires after the outermost commit
    await sleep(20);
    expect(seen).toEqual(['ghost']);

    seen.length = 0;
    expect(() =>
      store.atomic(() => {
        q.enqueue('notice', 'rolled-back', 1);
        passes.wake();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    await sleep(20);
    expect(seen).toEqual([]);
    expect(q.pending()).toEqual([]);
  });

  it('runOnce() inside a transaction rejects without calling a handler', async () => {
    const q = queue();
    let called = 0;
    const passes = new Passes(q, { notice: () => void called++ });
    let outcome: Promise<number> | undefined;
    store.atomic(() => {
      q.enqueue('notice', 'a', 1);
      outcome = passes.runOnce();
      outcome.catch(() => undefined);
    });
    await expect(outcome).rejects.toThrow(/inside a transaction/);
    expect(called).toBe(0);
    // after the commit it works normally
    expect(await passes.runOnce()).toBe(1);
    expect(called).toBe(1);
  });
});

describe('single-flight', () => {
  it('a handler that wakes the runner (directly and via a follow-up enqueue) is not dispatched twice', async () => {
    let passes!: Passes;
    const q = queue({ onEnqueued: () => passes.wake() });
    const calls: string[] = [];
    passes = new Passes(q, {
      notice: (e) => {
        calls.push(e.key);
        if (e.key === 'a') {
          passes.wake(); // reentrant wake while 'a' is not yet acknowledged
          q.enqueue('notice', 'b', 2); // follow-up whose onEnqueued wakes the runner again
        }
      },
    });
    q.enqueue('notice', 'a', 1);
    await sleep(30);
    expect(calls).toEqual(['a', 'b']); // each exactly once
    expect(q.pending()).toEqual([]);
    expect(await passes.runOnce()).toBe(0);
  });

  it('concurrent runOnce() calls share one pass', async () => {
    const q = queue();
    const calls: string[] = [];
    q.enqueue('notice', 'a', 1);
    const passes = new Passes(q, { notice: async (e) => { await sleep(10); calls.push(e.key); } });
    const [x, y] = await Promise.all([passes.runOnce(), passes.runOnce()]);
    expect(calls).toEqual(['a']);
    expect(x).toBe(y);
  });
});

describe('stop()', () => {
  it('quiesces: a wake that queued a rerun during the pass does not start another pass after stop()', async () => {
    const q = queue();
    q.enqueue('notice', 'a', 1);
    q.enqueue('notice', 'b', 2, clock + 500); // not due yet
    const calls: string[] = [];
    let stopping: Promise<void> | undefined;
    const passes = new Passes(q, {
      notice: (e) => {
        calls.push(e.key);
        if (e.key === 'a') {
          passes.wake(); // asks for another pass while this one runs
          stopping = passes.stop(); // ... but the runner is being stopped
          clock += 1000; // 'b' becomes due
        }
      },
    });
    await passes.runOnce();
    await stopping;
    await sleep(30);
    expect(calls).toEqual(['a']);
    expect(q.pending().map((e) => e.key)).toEqual(['b']);
    // closing the store after stop() is safe: nothing touches it any more
    store.close();
    await sleep(30);
    expect(calls).toEqual(['a']);
    store = Store.open(dir); // so afterEach can close it
    // restart is explicit
    const again = new Passes(queue(), { notice: (e) => void calls.push(e.key) });
    expect(await again.runOnce()).toBe(1);
    expect(calls).toEqual(['a', 'b']);
  });

  it('stop() prevents timer ticks and wake(); start() is the explicit way back', async () => {
    const q = queue();
    const seen: string[] = [];
    const passes = new Passes(q, { notice: (e) => void seen.push(e.key) }, { intervalMs: 10 });
    passes.start();
    await passes.stop();
    q.enqueue('notice', 'a', 1);
    passes.wake();
    await sleep(40);
    expect(seen).toEqual([]);
    expect(await passes.runOnce()).toBe(0);
    passes.start();
    await sleep(60);
    await passes.stop();
    expect(seen).toEqual(['a']);
  });
});

describe('invalid retry values and handler lookup', () => {
  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [-5]])('Later(%s) is recorded as a failure and does not abort the pass', async (delay) => {
    const q = queue();
    q.enqueue('gpu_grant', 'bad', 1);
    q.enqueue('notice', 'good', 2);
    const done: string[] = [];
    const passes = new Passes(q, {
      gpu_grant: () => {
        throw new Later(delay);
      },
      notice: (e) => void done.push(e.key),
    });
    await expect(passes.runOnce()).resolves.toBe(1); // the pass completed: 'good' ran
    expect(done).toEqual(['good']);
    expect(row('gpu_grant', 'bad')).toMatchObject({ attempts: 1 });
    expect(row('gpu_grant', 'bad')!.last_error).toMatch(/invalid Later delay/);
    expect(Number.isFinite(row('gpu_grant', 'bad')!.due_at)).toBe(true);
    clock += 1000; // next pass still works
    await expect(passes.runOnce()).resolves.toBe(0);
    expect(row('gpu_grant', 'bad')).toMatchObject({ attempts: 2 });
  });

  it('inherited object names are not handlers', async () => {
    const q = queue();
    for (const kind of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) q.enqueue(kind, 'k', 1);
    await expect(new Passes(q, {}).runOnce()).resolves.toBe(0);
    for (const kind of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(row(kind, 'k'), kind).toMatchObject({ attempts: 1 });
      expect(row(kind, 'k')!.last_error).toMatch(/no handler/);
    }
    // a real handler registered under such a name is found (own property)
    const q2 = queue();
    q2.enqueue('constructor', 'z', 1);
    const seen: string[] = [];
    const handlers = new Map([['constructor', (e: Effect) => void seen.push(e.key)]]);
    await new Passes(q2, handlers).runOnce();
    expect(seen).toEqual(['z']);
  });

  it('validates backoff and due times', () => {
    for (const backoff of [{ baseMs: Number.NaN, maxMs: 10 }, { baseMs: 0, maxMs: 10 }, { baseMs: 10, maxMs: 5 }, { baseMs: -1, maxMs: 5 }, { baseMs: 1, maxMs: Number.POSITIVE_INFINITY }]) {
      expect(() => new EffectQueue(store, { backoff }), JSON.stringify(backoff)).toThrow(RangeError);
    }
    const q = queue();
    expect(() => q.enqueue('notice', 'a', 1, Number.NaN)).toThrow(RangeError);
    expect(() => q.enqueue('', 'a', 1)).toThrow(TypeError);
    expect(() => q.enqueue('notice', '', 1)).toThrow(TypeError);
    expect(q.pending()).toEqual([]);
  });
});

describe('the commit boundary is SQLite\'s real state, not our bookkeeping', () => {
  /** Reopens the store with a handle on its otherwise private connection, to issue a BEGIN the API cannot express. */
  function chaos() {
    store.close();
    const b = withBackdoor(() => Store.open(dir));
    store = b.store;
    b.allowAll();
    return b.conn;
  }

  it('a raw BEGIN behind the store\'s back blocks dispatch until it ends', async () => {
    const conn = chaos();
    const q = queue();
    q.enqueue('notice', 'a', 1);
    const sawTransaction: boolean[] = [];
    const passes = new Passes(q, { notice: () => void sawTransaction.push(store.inTransaction) });
    conn.exec('BEGIN');
    passes.wake();
    await sleep(30);
    expect(sawTransaction).toEqual([]); // not dispatched inside the unmanaged transaction
    await expect(passes.runOnce()).rejects.toThrow(/inside a transaction/);
    expect(sawTransaction).toEqual([]);
    conn.exec('ROLLBACK');
    await sleep(40); // the runner polls until SQLite is idle, then dispatches
    expect(sawTransaction).toEqual([false]);
    expect(q.pending()).toEqual([]);
    await passes.stop();
  });

  it('a BEGIN issued after the pass was requested but before its first handler is caught at dispatch time', async () => {
    const conn = chaos();
    const q = queue();
    q.enqueue('notice', 'a', 1);
    const sawTransaction: boolean[] = [];
    const passes = new Passes(q, { notice: () => void sawTransaction.push(store.inTransaction) });
    const pass = passes.runOnce(); // outside a transaction: accepted ...
    conn.exec('BEGIN'); // ... then a raw transaction opens before the runner's initial yield completes
    expect(await pass).toBe(0);
    expect(sawTransaction).toEqual([]);
    conn.exec('ROLLBACK');
    await sleep(40);
    expect(sawTransaction).toEqual([false]);
    await passes.stop();
  });
});

describe('arbitrary thrown values', () => {
  const thrown: Array<[string, () => unknown]> = [
    ['a null-prototype object', () => Object.create(null)],
    ['an object whose toString throws', () => ({ toString: () => { throw new Error('nope'); } })],
    ['an Error whose message getter throws', () => Object.defineProperty(new Error('x'), 'message', { get() { throw new Error('nope'); } })],
    ['a symbol', () => Symbol('boom')],
    [
      'a revoked Proxy (instanceof throws)',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
    ['a Proxy whose getPrototypeOf trap throws', () => new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } })],
    [
      'a Later whose delayMs getter throws',
      () =>
        Object.defineProperty(new Later(1), 'delayMs', {
          get() {
            throw new Error('getter');
          },
        }),
    ],
    ['undefined', () => undefined],
    ['a huge string', () => 'x'.repeat(100_000)],
  ];

  it.each(thrown)('%s is recorded as a failure that backs off, and the next row still runs', async (_name, make) => {
    const q = queue();
    q.enqueue('gpu_grant', 'bad', 1);
    q.enqueue('notice', 'good', 2);
    const done: string[] = [];
    const passes = new Passes(q, {
      gpu_grant: () => {
        throw make();
      },
      notice: (e) => void done.push(e.key),
    });
    await expect(passes.runOnce()).resolves.toBe(1); // the pass was not aborted by formatting the error
    expect(done).toEqual(['good']);
    const bad = row('gpu_grant', 'bad')!;
    expect(bad.attempts).toBe(1);
    expect(bad.due_at).toBeGreaterThan(clock); // backed off instead of staying due
    expect(typeof bad.last_error).toBe('string');
    expect(bad.last_error!.length).toBeLessThanOrEqual(2000);
    await expect(passes.runOnce()).resolves.toBe(0); // nothing is stuck blocking the queue
  });
});
