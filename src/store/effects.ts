import type { Store, Tx } from './sqlite';

/** Thrown by a handler to defer an effect without counting a failure. A non-finite or negative delay is a bug: it is recorded as a failure. */
export class Later extends Error {
  constructor(
    readonly delayMs = 1000,
    message = 'deferred',
  ) {
    super(message);
    this.name = 'Later';
  }
}

export interface Effect {
  kind: string;
  key: string;
  seq: number;
  generation: number;
  payload: unknown;
  attempts: number;
  dueAt: number;
  lastError: string | null;
}

export type EffectHandler = (effect: Effect) => Promise<void> | void;

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
}

export interface EffectQueueOptions {
  /** Kinds dispatched in strict FIFO: only the lowest-`seq` effect of such a kind is eligible. */
  orderedKinds?: Iterable<string>;
  backoff?: BackoffOptions;
  now?: () => number;
  /** Called after the enqueuing transaction commits (never after rollback). */
  onEnqueued?: () => void;
}

interface Row {
  kind: string;
  effect_key: string;
  seq: number;
  generation: number;
  payload_json: string;
  attempts: number;
  due_at: number;
  last_error: string | null;
}

const toEffect = (r: Row): Effect => ({
  kind: r.kind,
  key: r.effect_key,
  seq: r.seq,
  generation: r.generation,
  payload: JSON.parse(r.payload_json),
  attempts: r.attempts,
  dueAt: r.due_at,
  lastError: r.last_error,
});

const validDelay = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0;

/** Durable effects: written in the caller's transaction, dispatched by `Passes` after commit. */
export class EffectQueue {
  readonly orderedKinds: ReadonlySet<string>;
  private readonly backoff: BackoffOptions;
  private readonly now: () => number;

  constructor(
    readonly store: Store,
    private readonly opts: EffectQueueOptions = {},
  ) {
    this.orderedKinds = new Set(opts.orderedKinds ?? []);
    this.backoff = opts.backoff ?? { baseMs: 1000, maxMs: 5 * 60_000 };
    if (!validDelay(this.backoff.baseMs) || this.backoff.baseMs === 0 || !validDelay(this.backoff.maxMs) || this.backoff.maxMs < this.backoff.baseMs) {
      throw new RangeError('backoff needs finite 0 < baseMs <= maxMs');
    }
    this.now = opts.now ?? Date.now;
  }

  /** Inserts or replaces (same kind+key): new payload, `generation + 1`, attempts reset, keeps queue position unless new. */
  enqueue(kind: string, key: string, payload: unknown, dueAt = this.now()): void {
    this.store.atomic((tx) => this.enqueueIn(tx, kind, key, payload, dueAt));
  }

  /** `enqueue` inside the caller's transaction: no nested `Store.atomic`, one commit for state and effect. */
  enqueueIn(tx: Tx, kind: string, key: string, payload: unknown, dueAt = this.now()): void {
    if (typeof kind !== 'string' || kind === '' || typeof key !== 'string' || key === '') {
      throw new TypeError('effect kind and key must be non-empty strings');
    }
    if (!Number.isFinite(dueAt)) throw new RangeError('effect dueAt must be finite');
    {
      const { db } = tx;
      const existing = db
        .prepare('SELECT seq FROM effects WHERE kind = ? AND effect_key = ?')
        .get(kind, key) as { seq: number } | undefined;
      if (existing) {
        db.prepare(
          `UPDATE effects SET payload_json = ?, generation = generation + 1, attempts = 0,
             due_at = ?, last_error = NULL WHERE kind = ? AND effect_key = ?`,
        ).run(JSON.stringify(payload), dueAt, kind, key);
      } else {
        const { next } = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM effects').get() as {
          next: number;
        };
        db.prepare(
          `INSERT INTO effects (kind, effect_key, seq, payload_json, due_at) VALUES (?, ?, ?, ?, ?)`,
        ).run(kind, key, next, JSON.stringify(payload), dueAt);
      }
      if (this.opts.onEnqueued) this.store.afterCommit(this.opts.onEnqueued);
    }
  }

  pending(): Effect[] {
    const rows = this.store.read.prepare('SELECT * FROM effects ORDER BY seq').all() as unknown as Row[];
    return rows.map(toEffect);
  }

  /** Next dispatchable effect: due, and for ordered kinds also the head of its kind. */
  nextDue(now = this.now()): Effect | undefined {
    const rows = this.store.read
      .prepare('SELECT * FROM effects WHERE due_at <= ? ORDER BY seq')
      .all(now) as unknown as Row[];
    for (const row of rows) {
      if (this.orderedKinds.has(row.kind) && !this.isHead(row)) continue;
      return toEffect(row);
    }
    return undefined;
  }

  /** Earliest `due_at` among dispatchable effects, for scheduling the next pass. */
  nextDueAt(): number | undefined {
    const rows = this.store.read.prepare('SELECT * FROM effects ORDER BY seq').all() as unknown as Row[];
    let min: number | undefined;
    for (const row of rows) {
      if (this.orderedKinds.has(row.kind) && !this.isHead(row)) continue;
      if (min === undefined || row.due_at < min) min = row.due_at;
    }
    return min;
  }

  complete(effect: Effect): void {
    this.store.atomic(({ db }) =>
      void db
        .prepare('DELETE FROM effects WHERE kind = ? AND effect_key = ? AND generation = ?')
        .run(effect.kind, effect.key, effect.generation),
    );
  }

  /** Failure: `attempts + 1`, exponential backoff. */
  fail(effect: Effect, err: unknown): void {
    const attempts = effect.attempts + 1;
    const delay = Math.min(this.backoff.baseMs * 2 ** (attempts - 1), this.backoff.maxMs);
    const message = errorText(err);
    this.store.atomic(({ db }) =>
      void db
        .prepare(
          `UPDATE effects SET attempts = ?, due_at = ?, last_error = ?
           WHERE kind = ? AND effect_key = ? AND generation = ?`,
        )
        .run(attempts, this.now() + delay, message, effect.kind, effect.key, effect.generation),
    );
  }

  /** `Later`: reschedule without touching `attempts`. */
  defer(effect: Effect, delayMs: number): void {
    if (!validDelay(delayMs)) throw new RangeError(`invalid deferral delay ${String(delayMs)}`);
    this.store.atomic(({ db }) =>
      void db
        .prepare('UPDATE effects SET due_at = ? WHERE kind = ? AND effect_key = ? AND generation = ?')
        .run(this.now() + Math.max(1, delayMs), effect.kind, effect.key, effect.generation),
    );
  }

  private isHead(row: Row): boolean {
    const head = this.store.read.prepare('SELECT MIN(seq) AS s FROM effects WHERE kind = ?').get(row.kind) as {
      s: number;
    };
    return head.s === row.seq;
  }
}

type Thrown = { kind: 'later'; delayMs: unknown } | { kind: 'failure' } | { kind: 'unclassifiable' };

/**
 * Decides whether a handler's thrown value is a deferral. Never throws: `instanceof` and property reads can
 * run user code (a revoked Proxy, a throwing getter), and an exception here must not leave the row due with
 * zero attempts, blocking the queue. Such a value is an ordinary failure.
 */
function classifyThrown(err: unknown): Thrown {
  try {
    if (err instanceof Later) return { kind: 'later', delayMs: err.delayMs };
    return { kind: 'failure' };
  } catch {
    return { kind: 'unclassifiable' };
  }
}

function safeString(v: unknown): string {
  try {
    return String(v);
  } catch {
    return 'unprintable';
  }
}

/** Never throws: handlers may throw anything (null-prototype objects, throwing getters/toString, symbols). */
function errorText(err: unknown): string {
  try {
    const text = err instanceof Error ? err.message : String(err);
    return (typeof text === 'string' ? text : 'non-string error message').slice(0, 2000);
  } catch {
    try {
      return `unprintable error (${Object.prototype.toString.call(err)})`;
    } catch {
      return 'unprintable error';
    }
  }
}

export interface PassesOptions {
  intervalMs?: number;
  /** Safety cap on dispatches per `runOnce`. */
  maxPerPass?: number;
  onError?: (err: unknown) => void;
}

/**
 * Passes loop: dispatches due effects to per-kind handlers; runs on a timer and on demand via `wake()`.
 * Effects are only ever dispatched outside a transaction (the commit boundary is enforced here, not left
 * to callers): `wake()` inside a transaction is deferred to `afterCommit`, `runOnce()` inside one rejects.
 */
export class Passes {
  private readonly handlers: ReadonlyMap<string, EffectHandler>;
  private timer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private rerun = false;
  private stopped = false;

  constructor(
    private readonly queue: EffectQueue,
    handlers: Readonly<Record<string, EffectHandler>> | ReadonlyMap<string, EffectHandler>,
    private readonly opts: PassesOptions = {},
  ) {
    // Map / own entries only: an inherited name such as `constructor` is not a handler.
    this.handlers = handlers instanceof Map ? handlers : new Map(Object.entries(handlers));
  }

  /** (Re)starts the timer; the explicit way back after `stop()`. */
  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => this.wake(), this.opts.intervalMs ?? 2000);
    this.timer.unref();
  }

  /** Quiesces: no timer tick, wake or queued rerun starts another pass; resolves when the running one ended. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.rerun = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await this.running?.catch(() => undefined);
  }

  /** Request a pass (single-flight; a request during a pass triggers one more pass). */
  wake(): void {
    if (this.stopped) return;
    const { store } = this.queue;
    if (store.hasUnmanagedTransaction) {
      // a BEGIN issued behind the store's back has no commit hook to wait for: poll until SQLite is idle
      this.retryLater();
      return;
    }
    if (store.inTransaction) {
      store.afterCommit(() => this.wake());
      return;
    }
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.runOnce().catch((err: unknown) => this.opts.onError?.(err));
  }

  private retryLater(): void {
    if (this.retryTimer || this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.wake();
    }, 5);
    this.retryTimer.unref();
  }

  /** Dispatch everything currently due. Resolves to the number of effects completed successfully. */
  runOnce(): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    if (this.queue.store.inTransaction) {
      return Promise.reject(new Error('runOnce() inside a transaction: effects are dispatched only after commit'));
    }
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    const run = this.pass();
    this.running = run; // `pass` yields before the first handler, so this is published first
    return run;
  }

  private async pass(): Promise<number> {
    await Promise.resolve();
    try {
      return await this.drain();
    } finally {
      this.running = null;
      if (this.rerun) {
        this.rerun = false;
        this.wake();
      }
    }
  }

  private async drain(): Promise<number> {
    let done = 0;
    for (let i = 0; i < (this.opts.maxPerPass ?? 1000); i++) {
      if (this.stopped) break;
      // Re-check at dispatch time, after the runner's initial yield: SQLite's real state, not our bookkeeping.
      if (this.queue.store.inTransaction) {
        this.retryLater();
        break;
      }
      const effect = this.queue.nextDue();
      if (!effect) break;
      const handler = this.handlers.get(effect.kind);
      if (!handler) {
        this.queue.fail(effect, new Error(`no handler for effect kind "${effect.kind}"`));
        continue;
      }
      let ok = false;
      try {
        await handler(effect);
        ok = true;
      } catch (err) {
        const verdict = classifyThrown(err);
        if (verdict.kind === 'later') {
          if (validDelay(verdict.delayMs)) this.queue.defer(effect, verdict.delayMs);
          else this.queue.fail(effect, new Error(`invalid Later delay ${safeString(verdict.delayMs)}`));
        } else if (verdict.kind === 'unclassifiable') {
          this.queue.fail(effect, new Error('handler threw a value that could not be inspected'));
        } else {
          this.queue.fail(effect, err);
        }
      }
      if (ok) {
        this.queue.complete(effect);
        done++;
      }
    }
    return done;
  }
}
