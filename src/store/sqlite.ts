import { DatabaseSync, constants, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { join } from 'node:path';
import { acquireStateLock, type StateLock } from './lock';
import { MIGRATIONS } from './schema';

export interface StoreOptions {
  /** Called when an `afterCommit` callback throws; the commit is never undone. Its own errors are ignored. */
  onAfterCommitError?: (err: unknown) => void;
  /** Integer milliseconds, 0..2^31-1. */
  busyTimeoutMs?: number;
}

export class SchemaVersionError extends Error {
  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(
      `database schema version ${found} is newer than this build supports (${supported}); refusing to open it with an older binary`,
    );
    this.name = 'SchemaVersionError';
  }
}

export class TransactionClosedError extends Error {
  constructor() {
    super('transaction handle used after its atomic() callback returned');
    this.name = 'TransactionClosedError';
  }
}

/** SQLite ended the enclosing transaction by itself (e.g. `INSERT OR ROLLBACK`, `ON CONFLICT ROLLBACK`). */
export class TransactionAbortedError extends Error {
  constructor(options?: ErrorOptions) {
    super('SQLite aborted the enclosing transaction; all of its scopes are void and nothing was committed', options);
    this.name = 'TransactionAbortedError';
  }
}

// ---------------------------------------------------------------------------------------------------------
// Statement authorization. The connection is private; every statement is compiled under an authorizer whose
// verdict depends on who is asking (`mode`):
//   read    the read facade (`store.read`) and the resting state: SELECT and read-only PRAGMAs only
//   write   code inside `atomic` via `tx.db`: DML/DDL, but no transaction control (BEGIN/COMMIT/END/ROLLBACK/
//           SAVEPOINT/RELEASE), no ATTACH/DETACH and no PRAGMA setters (read-only PRAGMAs are fine)
//   control the Store's own bookkeeping (SAVEPOINT/RELEASE, query_only, migrations)
// The authorizer works on the compiled statement, so it sees through comments, string literals and
// multi-statement SQL, which a text filter would not.
// ---------------------------------------------------------------------------------------------------------

type Mode = 'read' | 'write' | 'control';

/** PRAGMAs readable without an argument (an argument would make it a setter). */
const READ_PRAGMAS = new Set([
  'user_version', 'journal_mode', 'foreign_keys', 'busy_timeout', 'query_only', 'schema_version',
  'page_count', 'page_size', 'data_version', 'freelist_count', 'defer_foreign_keys', 'database_list',
]);
/** PRAGMAs that only ever read, and take an object name as argument. */
const READ_PRAGMAS_WITH_ARG = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list',
]);

/** Statement wrapper that stops working once its transaction scope has ended or been aborted. */
export interface TxStatement {
  run(...params: SQLInputValue[]): ReturnType<StatementSync['run']>;
  get(...params: SQLInputValue[]): ReturnType<StatementSync['get']>;
  all(...params: SQLInputValue[]): ReturnType<StatementSync['all']>;
}

/**
 * Transaction-scoped database access, the only way to write. Every statement first re-checks that its scope is
 * still live and that SQLite still has the transaction open, so a handle cannot autocommit after the scope
 * ended, after an async continuation, or after SQLite aborted the transaction underneath it. Transaction
 * control belongs to the Store: `COMMIT`, `ROLLBACK`, `SAVEPOINT`, ... are refused ("not authorized").
 */
export class TxDb {
  private active = true;
  readonly #conn: DatabaseSync; // ES-private: not reachable from a handle held by a caller
  constructor(
    conn: DatabaseSync,
    private readonly validate: (tx: TxDb) => void,
    private readonly inWriteMode: <T>(f: () => T) => T,
  ) {
    this.#conn = conn;
  }

  /** @internal */
  revoke(): void {
    this.active = false;
  }

  /** @internal */
  get isActive(): boolean {
    return this.active;
  }

  exec(sql: string): void {
    this.validate(this);
    this.inWriteMode(() => this.#conn.exec(sql));
  }

  prepare(sql: string): TxStatement {
    this.validate(this);
    const st = this.inWriteMode(() => this.#conn.prepare(sql));
    return {
      run: (...p) => (this.validate(this), this.inWriteMode(() => st.run(...p))),
      get: (...p) => (this.validate(this), this.inWriteMode(() => st.get(...p))),
      all: (...p) => (this.validate(this), this.inWriteMode(() => st.all(...p))),
    };
  }
}

export interface Tx {
  readonly db: TxDb;
}

/** A read-only statement: it can only fetch rows. */
export interface ReadStatement {
  get(...params: SQLInputValue[]): ReturnType<StatementSync['get']>;
  all(...params: SQLInputValue[]): ReturnType<StatementSync['all']>;
}

/**
 * Read facade over the store's connection. It cannot write, change connection settings (`PRAGMA query_only`,
 * `journal_mode`, ...), attach databases or control transactions: the authorizer refuses all of that when the
 * statement is compiled, and the facade hands out nothing but `get`/`all`.
 */
export class ReadDb {
  readonly #conn: DatabaseSync; // ES-private: the facade exposes no way back to the connection
  constructor(
    conn: DatabaseSync,
    private readonly inReadMode: <T>(f: () => T) => T,
  ) {
    this.#conn = conn;
  }

  prepare(sql: string): ReadStatement {
    const st = this.inReadMode(() => this.#conn.prepare(sql));
    return {
      get: (...p) => this.inReadMode(() => st.get(...p)),
      all: (...p) => this.inReadMode(() => st.all(...p)),
    };
  }
}

/** Compile-time rejection of async callbacks: a Promise result requires an impossible extra argument. */
type SyncOnly<T> = [T] extends [never] ? [] : [T] extends [PromiseLike<unknown>] ? [never] : [];

/**
 * `node:sqlite` wrapper. `atomic` nests via `SAVEPOINT sa_tx_<depth>`;
 * `afterCommit` callbacks run only after the outermost savepoint is released.
 *
 * The connection is private. Writes only happen inside `atomic`, through the scoped `tx.db` handle; outside it
 * the connection is `query_only`. Reads go through `store.read`. A transaction opened behind the store's back
 * is not possible through this API; if one is ever found open, `atomic` and `afterCommit` refuse to run and
 * it counts as `inTransaction`.
 */
export class Store {
  private depth = 0;
  private pending: Array<() => void> = [];
  private scopes: TxDb[] = [];
  private closed = false;
  private broken: unknown = null;
  private mode: Mode = 'read';
  readonly #conn: DatabaseSync; // ES-private: no property of the store (or of anything it hands out) leads to it
  /** Read-only access to the database. */
  readonly read: ReadDb;

  private constructor(
    conn: DatabaseSync,
    private readonly lock: StateLock | null,
    private readonly opts: StoreOptions,
  ) {
    this.#conn = conn;
    this.read = new ReadDb(conn, (f) => this.as('read', f));
    conn.setAuthorizer((action, arg1, arg2) => this.authorize(action, arg1, arg2));
  }

  /** Opens `<stateDir>/simple-agent.db` under the state-dir lock and migrates it. */
  static open(stateDir: string, opts: StoreOptions = {}): Store {
    const lock = acquireStateLock(stateDir);
    try {
      return Store.init(new DatabaseSync(join(stateDir, 'simple-agent.db')), lock, opts);
    } catch (err) {
      lock.release();
      throw err;
    }
  }

  /** In-memory store (no state-dir lock), mainly for tests. */
  static openMemory(opts: StoreOptions = {}): Store {
    return Store.init(new DatabaseSync(':memory:'), null, opts);
  }

  private static init(db: DatabaseSync, lock: StateLock | null, opts: StoreOptions): Store {
    try {
      const busy = opts.busyTimeoutMs ?? 5000;
      if (!Number.isInteger(busy) || busy < 0 || busy > 2_147_483_647) {
        throw new RangeError(`busyTimeoutMs must be an integer in 0..2147483647, got ${String(busy)}`);
      }
      db.exec(`PRAGMA busy_timeout = ${busy}`);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA foreign_keys = ON');
      const store = new Store(db, lock, opts); // installs the authorizer: from here on every statement is vetted
      store.migrate();
      store.control(() => db.exec('PRAGMA query_only = ON'));
      return store;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private authorize(action: number, arg1: string | null, arg2: string | null): number {
    const { SQLITE_OK: OK, SQLITE_DENY: DENY } = constants;
    if (this.mode === 'control') return OK;
    if (action === constants.SQLITE_PRAGMA) {
      const name = (arg1 ?? '').toLowerCase();
      // No caller-settable PRAGMAs at all. In particular `defer_foreign_keys` is not one: a caller that could turn it
      // ON, insert an orphan and turn it OFF again would commit the orphan (and, set in a nested scope, the setting
      // survives that scope's rollback). Deferred checking, where needed, is declared in the schema
      // (`DEFERRABLE INITIALLY DEFERRED`), which a caller cannot switch off.
      if (READ_PRAGMAS.has(name)) return arg2 === null ? OK : DENY;
      return READ_PRAGMAS_WITH_ARG.has(name) ? OK : DENY;
    }
    if (this.mode === 'read') {
      return action === constants.SQLITE_SELECT ||
        action === constants.SQLITE_READ ||
        action === constants.SQLITE_FUNCTION ||
        action === constants.SQLITE_RECURSIVE
        ? OK
        : DENY;
    }
    // write
    return action === constants.SQLITE_TRANSACTION ||
      action === constants.SQLITE_SAVEPOINT ||
      action === constants.SQLITE_ATTACH ||
      action === constants.SQLITE_DETACH
      ? DENY
      : OK;
  }

  private as<T>(mode: Mode, f: () => T): T {
    const prev = this.mode;
    this.mode = mode;
    try {
      return f();
    } finally {
      this.mode = prev;
    }
  }

  private control<T>(f: () => T): T {
    return this.as('control', f);
  }

  private ctl(sql: string): void {
    this.control(() => this.#conn.exec(sql));
  }

  private migrate(): void {
    const from = this.schemaVersion;
    if (from > MIGRATIONS.length) throw new SchemaVersionError(from, MIGRATIONS.length);
    for (let v = from; v < MIGRATIONS.length; v++) {
      this.atomic(() => {
        this.ctl(MIGRATIONS[v]!);
        this.ctl(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  get schemaVersion(): number {
    return this.control(() => (this.#conn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  }

  /** True inside `atomic` or whenever SQLite itself has a transaction open. */
  get inTransaction(): boolean {
    return this.depth > 0 || this.#conn.isTransaction;
  }

  /** True only for a transaction that was not opened by `atomic`. */
  get hasUnmanagedTransaction(): boolean {
    return this.depth === 0 && this.#conn.isTransaction;
  }

  /**
   * Runs `fn` inside a savepoint: commit on return, roll back (this scope only) on throw. A failure of the
   * commit itself (e.g. a deferred foreign-key violation) rolls the scope back, drops its `afterCommit`
   * callbacks and is rethrown. If SQLite aborts the whole transaction underneath the scopes, every
   * outstanding handle is revoked, their callbacks are discarded and the outermost `atomic` throws
   * `TransactionAbortedError`. The callback must be synchronous (an async function is refused before it is
   * invoked; a callback returning a thenable - object or function - is rolled back and rejected); the `tx`
   * handle it receives stops working when the callback returns.
   */
  atomic<T>(fn: (tx: Tx) => T, ..._sync: SyncOnly<T>): T {
    if (this.closed) throw new Error('store is closed');
    if (this.broken) throw new Error('store is unusable after a failed rollback; close and reopen it', { cause: this.broken });
    if (Object.prototype.toString.call(fn) === '[object AsyncFunction]') {
      throw new TypeError('Store.atomic callback must be synchronous (async function refused before it was invoked)');
    }
    if (this.depth === 0) {
      if (this.#conn.isTransaction) throw new Error('an unmanaged transaction is open on this connection');
      this.ctl('PRAGMA query_only = OFF');
    } else if (!this.#conn.isTransaction) {
      this.abortAll();
      throw new TransactionAbortedError();
    }
    const name = `sa_tx_${this.depth}`;
    const callbackMark = this.pending.length;
    const tx = new TxDb(this.#conn, (t) => this.validateHandle(t), (f) => this.as('write', f));
    try {
      this.ctl(`SAVEPOINT ${name}`);
    } catch (err) {
      if (this.depth === 0) this.finishOutermost();
      throw err;
    }
    this.depth++;
    this.scopes.push(tx);
    let result: T;
    try {
      result = this.as('write', () => fn({ db: tx }));
      if (isThenable(result)) {
        try {
          (result as PromiseLike<unknown>).then(undefined, () => undefined); // no unhandled rejection
        } catch {
          // not a real promise
        }
        throw new TypeError('Store.atomic callback must be synchronous');
      }
      // Inside the protected path: for the outermost scope this is the COMMIT and may fail.
      if (!this.#conn.isTransaction) {
        this.abortAll();
        throw new TransactionAbortedError();
      }
      this.ctl(`RELEASE ${name}`);
    } catch (err) {
      tx.revoke();
      this.scopes.pop();
      this.depth--;
      if (this.pending.length > callbackMark) this.pending.length = callbackMark;
      this.recover(name);
      if (this.depth === 0) this.finishOutermost();
      throw err;
    }
    tx.revoke();
    this.scopes.pop();
    this.depth--;
    if (this.depth === 0) {
      this.finishOutermost();
      this.flushAfterCommit();
    }
    return result;
  }

  /**
   * Runs `cb` after the outermost commit; discarded on rollback; immediate outside a transaction.
   * Refused while an unmanaged transaction is open: there is no commit of ours to wait for, and running
   * the hook now would run it before the data it announces is committed.
   */
  afterCommit(cb: () => void): void {
    if (this.depth === 0) {
      if (this.#conn.isTransaction) {
        throw new Error('afterCommit() during an unmanaged transaction: the hook would run before the commit');
      }
      this.runCallback(cb);
    } else this.pending.push(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.#conn.close();
    } finally {
      this.lock?.release();
    }
  }

  /** Called before every scoped statement. */
  private validateHandle(tx: TxDb): void {
    if (!tx.isActive) throw new TransactionClosedError();
    if (!this.#conn.isTransaction) {
      this.abortAll();
      throw new TransactionAbortedError();
    }
  }

  /** SQLite ended the transaction: void every outstanding scope and its hooks, and stop all writes. */
  private abortAll(): void {
    for (const s of this.scopes) s.revoke();
    this.pending = [];
    try {
      this.ctl('PRAGMA query_only = ON');
    } catch {
      // closed or broken connection
    }
  }

  /** Back to the resting state: no live scope, writes refused outside `atomic`. */
  private finishOutermost(): void {
    this.scopes = [];
    try {
      this.ctl('PRAGMA query_only = ON');
    } catch {
      // closed or broken connection
    }
  }

  /**
   * Undo a failed scope. If SQLite already ended the transaction there is nothing to undo: just void the
   * remaining scopes. If undoing fails, abandon the whole transaction and make the store unusable.
   */
  private recover(name: string): void {
    if (!this.#conn.isTransaction) {
      this.abortAll();
      return;
    }
    try {
      this.ctl(`ROLLBACK TO ${name}`);
      this.ctl(`RELEASE ${name}`);
    } catch (err) {
      this.broken = err;
      try {
        this.ctl('ROLLBACK');
      } catch {
        // connection is beyond saving; broken stays set
      }
      this.abortAll();
    }
  }

  private flushAfterCommit(): void {
    const callbacks = this.pending;
    this.pending = [];
    for (const cb of callbacks) this.runCallback(cb);
  }

  private runCallback(cb: () => void): void {
    try {
      cb();
    } catch (err) {
      try {
        if (this.opts.onAfterCommitError) this.opts.onAfterCommitError(err);
        else console.error('afterCommit callback failed', err);
      } catch {
        // the reporter must not turn a committed transaction into a failure or skip other callbacks
      }
    }
  }
}

/** A promise-like value: an object or a function with a `then` method. Unreadable `then` counts as thenable. */
function isThenable(v: unknown): boolean {
  if ((typeof v !== 'object' && typeof v !== 'function') || v === null) return false;
  try {
    return typeof (v as { then?: unknown }).then === 'function';
  } catch {
    return true;
  }
}
