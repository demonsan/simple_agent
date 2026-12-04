import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireStateLock } from '../../src/store/lock';
import { SchemaVersionError, Store, TransactionAbortedError, TransactionClosedError, type Tx } from '../../src/store/sqlite';
import { withBackdoor } from './backdoor';

let dir: string;
let store: Store | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-store-'));
});
afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const count = (s: Store, table = 'kv'): number =>
  (s.read.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const kvKeys = (s: Store) => (s.read.prepare('SELECT k FROM kv ORDER BY k').all() as { k: string }[]).map((r) => r.k);
const put = (s: Store, k: string): void => {
  s.atomic(({ db }) => void db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run(k, '1'));
};
const tick = () => new Promise<void>((r) => setTimeout(r, 5));

describe('schema and pragmas', () => {
  it('creates every DESIGN.md §3.4 table, including worker_profiles and policy_proposals', () => {
    store = Store.open(dir);
    const names = (store.read.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (r) => r.name,
    );
    for (const t of [
      'triggers', 'threads', 'decisions', 'campaigns', 'tickets', 'pr_nodes', 'gpu_targets', 'gpu_leases',
      'remote_jobs', 'metric_records', 'policy_revisions', 'policy_proposals', 'worker_profiles', 'effects',
      'outbox_receipts', 'kv',
    ]) {
      expect(names, t).toContain(t);
    }
  });

  it('enables WAL, foreign keys and busy_timeout', () => {
    store = Store.open(dir);
    const one = (sql: string) => Object.values(store!.read.prepare(sql).get() as object)[0];
    expect(one('PRAGMA journal_mode')).toBe('wal');
    expect(one('PRAGMA foreign_keys')).toBe(1);
    expect(one('PRAGMA busy_timeout')).toBe(5000);
  });

  it('migrates idempotently across reopen', () => {
    store = Store.open(dir);
    const v = store.schemaVersion;
    expect(v).toBeGreaterThanOrEqual(1);
    put(store, 'keep');
    store.close();
    store = Store.open(dir);
    expect(store.schemaVersion).toBe(v);
    expect(count(store)).toBe(1);
  });

  it('fails closed on a database newer than this build knows, and frees the lock', () => {
    store = Store.open(dir);
    const known = store.schemaVersion;
    store.close();
    const other = new DatabaseSync(join(dir, 'simple-agent.db')); // a newer build's connection
    other.exec(`PRAGMA user_version = ${known + 5}`);
    other.close();
    let err: unknown;
    try {
      Store.open(dir);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SchemaVersionError);
    expect((err as SchemaVersionError).message).toMatch(/newer than this build/);
    expect(err).toMatchObject({ found: known + 5, supported: known });
    // the failed open did not leak the state-dir lock
    acquireStateLock(dir).release();
    store = undefined;
  });

  it('enforces UNIQUE(source_id, external_id) and foreign keys', () => {
    store = Store.openMemory();
    const ins = () =>
      store!.atomic(
        ({ db }) =>
          void db.prepare("INSERT INTO triggers VALUES (?, 'github', 'ext-1', 'th', 0, 'a', 0, '{}', '{}')").run(`id-${Math.random()}`),
      );
    ins();
    expect(ins).toThrow(/UNIQUE/);
    expect(() =>
      store!.atomic(
        ({ db }) =>
          void db
            .prepare("INSERT INTO gpu_leases (id, seq, target_id, slot_name, gpus_json, ticket_id, state, purpose, requested_at) VALUES ('l',1,'nope','s','[]','nope','queued','p',0)")
            .run(),
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  it('keeps RemoteJob.kind and metrics free-form (no enum constraints)', () => {
    store = Store.openMemory();
    store.atomic(({ db }) => {
      db.prepare("INSERT INTO campaigns VALUES ('c','n','active','{}',0,0)").run();
      db.prepare(
        "INSERT INTO tickets VALUES ('t','c','T','s','default',1,NULL,'{}','sess',NULL,'d','{}',NULL,NULL,'{}',0,0)",
      ).run();
      db.prepare("INSERT INTO gpu_targets VALUES ('g','{}','{}',0)").run();
      for (const kind of ['optest', 'bench_900s', 'my brand new kind 🚀']) {
        db.prepare("INSERT INTO remote_jobs VALUES (?, 't', NULL, 'g', NULL, ?, ?, 'running', NULL, '{}', 0, 0)").run(`j-${kind}`, kind, `run-${kind}`);
      }
      db.prepare("INSERT INTO metric_records VALUES ('m', 'c', 't', NULL, 'TP4-c16', '{}', ?, NULL, 0, NULL, 0)").run(
        JSON.stringify({ throughput: 1234.5, ttft_p90: 0.3, some_new_metric: { nested: [1, 2] } }),
      );
    });
    expect(count(store, 'remote_jobs')).toBe(3);
    expect(count(store, 'metric_records')).toBe(1);
  });
});

describe('options', () => {
  it.each([[-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [2 ** 31], ['5000' as never]])('rejects busyTimeoutMs %s', (busyTimeoutMs) => {
    expect(() => Store.openMemory({ busyTimeoutMs })).toThrow(RangeError);
  });

  it('applies a valid busyTimeoutMs', () => {
    store = Store.openMemory({ busyTimeoutMs: 1234 });
    expect(Object.values(store.read.prepare('PRAGMA busy_timeout').get() as object)[0]).toBe(1234);
  });
});

describe('atomic', () => {
  it('commits on return and returns the value', () => {
    store = Store.openMemory();
    expect(store.atomic(() => (put(store!, 'a'), 42))).toBe(42);
    expect(count(store)).toBe(1);
  });

  it('rolls back everything on throw and rethrows', () => {
    store = Store.openMemory();
    expect(() =>
      store!.atomic(() => {
        put(store!, 'a');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(count(store)).toBe(0);
    expect(store.inTransaction).toBe(false);
  });

  it('nested failure rolls back only the inner savepoint when the outer catches it', () => {
    store = Store.openMemory();
    store.atomic(() => {
      put(store!, 'outer');
      try {
        store!.atomic(() => {
          put(store!, 'inner');
          throw new Error('inner');
        });
      } catch {
        // swallowed
      }
      put(store!, 'outer2');
    });
    expect(kvKeys(store)).toEqual(['outer', 'outer2']);
  });

  it('an uncaught inner failure rolls back the whole outer transaction', () => {
    store = Store.openMemory();
    expect(() =>
      store!.atomic(() => {
        put(store!, 'outer');
        store!.atomic(() => {
          put(store!, 'inner');
          throw new Error('inner');
        });
      }),
    ).toThrow('inner');
    expect(count(store)).toBe(0);
  });
});

describe('commit-time failure (outermost RELEASE)', () => {
  const orphanTicket = (tx: Tx) => {
    // A schema-declared deferred FK: the violation only surfaces when the outermost savepoint is released (the
    // commit). The deferral is part of the constraint, not a connection setting a caller could flip.
    tx.db.exec('CREATE TABLE d_parent (id INTEGER PRIMARY KEY); CREATE TABLE d_child (pid INTEGER REFERENCES d_parent(id) DEFERRABLE INITIALLY DEFERRED)');
    tx.db.prepare('INSERT INTO d_child VALUES (99)').run();
  };
  const tableExists = (s: Store, name: string) =>
    s.read.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(name).length > 0;

  it('rolls the scope back, leaves no open transaction and does not leak callbacks into the next call', () => {
    store = Store.openMemory();
    const log: string[] = [];
    expect(() =>
      store!.atomic((tx) => {
        put(store!, 'doomed');
        store!.afterCommit(() => log.push('failed-scope'));
        store!.atomic(() => store!.afterCommit(() => log.push('failed-inner')));
        orphanTicket(tx);
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(store.inTransaction).toBe(false); // wrapper and SQLite agree: nothing left open
    expect(count(store)).toBe(0);
    expect(tableExists(store, 'd_child')).toBe(false); // the whole scope, DDL included, was rolled back
    expect(log).toEqual([]);

    // the next call is independent: only its own callback fires, after its own commit
    store.atomic(() => {
      put(store!, 'fine');
      store!.afterCommit(() => log.push(`second rows=${count(store!)}`));
    });
    expect(log).toEqual(['second rows=1']);
    expect(store.inTransaction).toBe(false);
  });

  it('a failing commit of a nested-then-outer scope reports the original error and still works afterwards', () => {
    store = Store.openMemory();
    let seen: unknown;
    try {
      store.atomic(() => store!.atomic((tx) => orphanTicket(tx)));
    } catch (e) {
      seen = e;
    }
    expect(String(seen)).toMatch(/FOREIGN KEY/);
    expect(() => store!.atomic(() => put(store!, 'after'))).not.toThrow();
    expect(count(store)).toBe(1);
  });
});

describe('SQLite aborts the enclosing transaction underneath the scopes (ON CONFLICT ROLLBACK)', () => {
  it('no outstanding handle can autocommit afterwards; the outer atomic throws and nothing is committed', () => {
    store = Store.openMemory();
    const log: string[] = [];
    let innerError: unknown;
    let outerWrite: unknown;
    let readFacadeWrite: unknown;
    let nestedAtomic: unknown;
    expect(() =>
      store!.atomic((outer) => {
        outer.db.prepare("INSERT INTO kv VALUES ('a', '1', 0)").run();
        store!.afterCommit(() => log.push('outer-hook'));
        try {
          store!.atomic((inner) => {
            store!.afterCommit(() => log.push('inner-hook'));
            // primary-key conflict with ROLLBACK resolution: SQLite ends the WHOLE transaction
            inner.db.prepare("INSERT OR ROLLBACK INTO kv VALUES ('a', '2', 0)").run();
          });
        } catch (e) {
          innerError = e;
        }
        // the outer scope carries on and tries to write through its still-"live" handle
        try {
          outer.db.prepare("INSERT INTO kv VALUES ('late', '1', 0)").run();
        } catch (e) {
          outerWrite = e;
        }
        try {
          store!.read.prepare("INSERT INTO kv VALUES ('late-read', '1', 0)").get();
        } catch (e) {
          readFacadeWrite = e;
        }
        try {
          store!.atomic(() => undefined);
        } catch (e) {
          nestedAtomic = e;
        }
      }),
    ).toThrow(TransactionAbortedError);
    expect(String(innerError)).toMatch(/UNIQUE|constraint/i);
    expect(outerWrite).toBeInstanceOf(TransactionClosedError); // revoked when the abort was detected
    expect(String(readFacadeWrite)).toMatch(/not authorized/i);
    expect(nestedAtomic).toBeInstanceOf(TransactionAbortedError);
    expect(kvKeys(store)).toEqual([]); // not even 'late' persisted
    expect(log).toEqual([]); // hooks of every aborted scope are discarded
    expect(store.inTransaction).toBe(false);
    // the store is fine afterwards
    store.atomic((tx) => {
      tx.db.prepare("INSERT INTO kv VALUES ('after', '1', 0)").run();
      store!.afterCommit(() => log.push('after-hook'));
    });
    expect(kvKeys(store)).toEqual(['after']);
    expect(log).toEqual(['after-hook']);
  });

  it('a handle used right after the abort is refused even before its scope has unwound', () => {
    store = Store.openMemory();
    let handle: Tx | undefined;
    let seen: unknown;
    expect(() =>
      store!.atomic((outer) => {
        handle = outer;
        // abort the transaction directly in the outer scope (no inner atomic involved)
        try {
          outer.db.prepare("INSERT OR ROLLBACK INTO kv VALUES ('a','1',0)").run();
          outer.db.prepare("INSERT OR ROLLBACK INTO kv VALUES ('a','2',0)").run();
        } catch {
          // swallowed on purpose
        }
        try {
          outer.db.prepare("INSERT INTO kv VALUES ('b','1',0)").run();
        } catch (e) {
          seen = e;
        }
      }),
    ).toThrow(TransactionAbortedError);
    expect(seen).toBeInstanceOf(TransactionAbortedError);
    expect(() => handle!.db.exec('SELECT 1')).toThrow(TransactionClosedError);
    expect(kvKeys(store)).toEqual([]);
  });
});

describe('transaction control is reserved for the Store (tx.db)', () => {
  const single = [
    'COMMIT', 'END', 'END TRANSACTION', 'COMMIT TRANSACTION', 'ROLLBACK', 'ROLLBACK TRANSACTION', 'BEGIN',
    'BEGIN IMMEDIATE', 'BEGIN EXCLUSIVE TRANSACTION', 'SAVEPOINT mine', 'RELEASE mine', 'RELEASE SAVEPOINT sa_tx_0',
    'ROLLBACK TO sa_tx_0', 'ROLLBACK TO SAVEPOINT sa_tx_0', '/* sneaky */ COMMIT', '-- sneaky\nCOMMIT',
    '  \n\t commit  ', 'ATTACH DATABASE \':memory:\' AS evil', 'DETACH DATABASE main',
    'PRAGMA query_only = OFF', 'PRAGMA journal_mode = DELETE', 'PRAGMA foreign_keys = OFF',
    'PRAGMA defer_foreign_keys = ON', 'PRAGMA defer_foreign_keys = OFF', 'PRAGMA defer_foreign_keys = 1',
    'PRAGMA defer_foreign_keys = 0', 'PRAGMA defer_foreign_keys=false', 'PRAGMA main.defer_foreign_keys = ON',
    'PRAGMA busy_timeout = 1', 'PRAGMA user_version = 7', 'PRAGMA writable_schema = ON', 'PRAGMA wal_checkpoint(TRUNCATE)',
  ];
  const multi = [
    "INSERT INTO kv VALUES ('m','1',0); COMMIT",
    "INSERT INTO kv VALUES ('m','1',0);\n-- x\n; END;",
    "INSERT INTO kv VALUES ('m','1',0); /* c */ ROLLBACK; INSERT INTO kv VALUES ('n','1',0)",
    "INSERT INTO kv VALUES ('m','1',0); RELEASE sa_tx_0",
    "SELECT 1; PRAGMA query_only = OFF; INSERT INTO kv VALUES ('m','1',0)",
  ];

  it.each([...single, ...multi])('exec(%j) is refused, and the callback can still be rolled back', (sql) => {
    store = Store.openMemory();
    const log: string[] = [];
    let denied: unknown;
    expect(() =>
      store!.atomic((tx) => {
        tx.db.prepare("INSERT INTO kv VALUES ('first', '1', 0)").run();
        store!.afterCommit(() => log.push('hook'));
        try {
          tx.db.exec(sql);
        } catch (e) {
          denied = e;
        }
        throw new Error('callback failed after the attempt');
      }),
    ).toThrow('callback failed after the attempt'); // not TransactionAbortedError: the transaction was never ended
    expect(String(denied), sql).toMatch(/not authorized/i);
    expect(kvKeys(store)).toEqual([]); // nothing committed, not even the earlier insert
    expect(log).toEqual([]);
    expect(store.inTransaction).toBe(false);
  });

  it.each(single)('prepare(%j) is refused', (sql) => {
    store = Store.openMemory();
    expect(() =>
      store!.atomic((tx) => {
        expect(() => tx.db.prepare(sql)).toThrow(/not authorized/i);
      }),
    ).not.toThrow();
  });

  it('a callback cannot commit its own work early and then fail: the row does not persist, the hook does not run', () => {
    store = Store.openMemory();
    const log: string[] = [];
    expect(() =>
      store!.atomic((tx) => {
        store!.afterCommit(() => log.push('hook'));
        tx.db.prepare("INSERT INTO kv VALUES ('early', '1', 0)").run();
        try {
          tx.db.exec('COMMIT');
        } catch {
          // refused
        }
        throw new Error('later failure');
      }),
    ).toThrow('later failure');
    expect(kvKeys(store)).toEqual([]);
    expect(log).toEqual([]);
  });

  it('legitimate SQL that merely mentions control words still works', () => {
    store = Store.openMemory();
    store.atomic((tx) => {
      tx.db.exec("INSERT INTO kv VALUES ('COMMIT; END; ROLLBACK', '1', 0); -- COMMIT\n/* ROLLBACK */ INSERT INTO kv VALUES ('b', '2', 0)");
      expect(tx.db.prepare('PRAGMA user_version').get()).toBeDefined();
      expect(tx.db.prepare('PRAGMA defer_foreign_keys').get()).toBeDefined(); // reading it is fine
      expect(tx.db.prepare('PRAGMA table_info(kv)').all().length).toBeGreaterThan(0);
    });
    expect(kvKeys(store)).toEqual(['COMMIT; END; ROLLBACK', 'b']);
  });
});

describe('foreign-key deferral cannot be switched by a caller', () => {
  const setup = (s: Store) =>
    s.atomic((tx) =>
      tx.db.exec('CREATE TABLE d_parent (id INTEGER PRIMARY KEY); CREATE TABLE d_child (pid INTEGER REFERENCES d_parent(id) DEFERRABLE INITIALLY DEFERRED)'),
    );
  const orphanTicket = (tx: Tx) =>
    tx.db
      .prepare("INSERT INTO tickets VALUES ('t','no-such-campaign','T','s','default',1,NULL,'{}','sess',NULL,'d','{}',NULL,NULL,'{}',0,0)")
      .run();

  it('ON -> orphan -> OFF cannot commit the orphan and its callback does not run', () => {
    store = Store.openMemory();
    const log: string[] = [];
    const steps: string[] = [];
    expect(() =>
      store!.atomic((tx) => {
        store!.afterCommit(() => log.push('hook'));
        try {
          tx.db.exec('PRAGMA defer_foreign_keys = ON'); // refused: the attack cannot even start
          steps.push('on');
        } catch (e) {
          steps.push(`on refused: ${String(e)}`);
        }
        // the ordinary (immediate) foreign key still rejects the orphan on the spot
        try {
          orphanTicket(tx);
          steps.push('orphan inserted');
        } catch (e) {
          steps.push(`orphan refused: ${String(e)}`);
        }
        try {
          tx.db.exec('PRAGMA defer_foreign_keys = OFF');
          steps.push('off');
        } catch (e) {
          steps.push(`off refused: ${String(e)}`);
        }
      }),
    ).not.toThrow(); // the callback itself finishes; nothing bad was written
    expect(steps.some((s) => s === 'on' || s === 'off' || s === 'orphan inserted'), steps.join(' | ')).toBe(false);
    expect(steps[0]).toMatch(/not authorized/i);
    expect(steps[1]).toMatch(/FOREIGN KEY/);
    expect(steps[2]).toMatch(/not authorized/i);
    expect(count(store, 'tickets')).toBe(0); // the orphan was never stored
    expect(log).toEqual(['hook']); // the (empty) transaction legitimately committed
    // and it did NOT commit anything: no ticket row exists
    expect(store.read.prepare('SELECT COUNT(*) AS n FROM tickets').get()).toEqual({ n: 0 });
  });

  it('a failed deferral attempt followed by an orphan write makes the transaction fail as a whole, with no callback', () => {
    store = Store.openMemory();
    const log: string[] = [];
    expect(() =>
      store!.atomic((tx) => {
        store!.afterCommit(() => log.push('hook'));
        tx.db.exec('PRAGMA defer_foreign_keys = ON'); // throws: not authorized
        orphanTicket(tx);
      }),
    ).toThrow(/not authorized/i);
    expect(count(store, 'tickets')).toBe(0);
    expect(log).toEqual([]);
  });

  it('enabling it in a nested scope cannot survive that scope\'s rollback (it cannot be enabled at all)', () => {
    store = Store.openMemory();
    const log: string[] = [];
    let nestedAttempt: unknown;
    expect(() =>
      store!.atomic((outer) => {
        store!.afterCommit(() => log.push('outer-hook'));
        try {
          store!.atomic((inner) => {
            inner.db.exec('PRAGMA defer_foreign_keys = ON');
          });
        } catch (e) {
          nestedAttempt = e;
        }
        // had the setting leaked out of the rolled-back scope, this orphan would be deferred and could be committed
        orphanTicket(outer);
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(String(nestedAttempt)).toMatch(/not authorized/i);
    expect(count(store, 'tickets')).toBe(0);
    expect(log).toEqual([]);
    expect(Object.values(store.read.prepare('PRAGMA defer_foreign_keys').get() as object)[0]).toBe(0);
  });

  it('schema-declared DEFERRABLE INITIALLY DEFERRED constraints still defer to the commit, and the caller cannot turn that off', () => {
    store = Store.openMemory();
    setup(store);
    const log: string[] = [];
    // a parent inserted after the child is fine: the check waits for the commit
    store.atomic((tx) => {
      tx.db.prepare('INSERT INTO d_child VALUES (1)').run();
      tx.db.prepare('INSERT INTO d_parent VALUES (1)').run();
    });
    expect(count(store, 'd_child')).toBe(1);
    // an orphan survives until the commit and is then rejected as a whole; trying to disable deferral is refused
    expect(() =>
      store!.atomic((tx) => {
        store!.afterCommit(() => log.push('hook'));
        tx.db.prepare('INSERT INTO d_child VALUES (42)').run(); // accepted for now
        expect(() => tx.db.exec('PRAGMA defer_foreign_keys = OFF')).toThrow(/not authorized/i);
        expect(() => tx.db.exec('PRAGMA foreign_keys = OFF')).toThrow(/not authorized/i);
      }),
    ).toThrow(/FOREIGN KEY/); // rejected at the commit
    expect(count(store, 'd_child')).toBe(1);
    expect(log).toEqual([]);
  });
});

describe('the read facade is read-only and the connection is not reachable (store.read)', () => {
  const refused = [
    "INSERT INTO kv VALUES ('x','1',0)", "UPDATE kv SET v_json = '2'", 'DELETE FROM kv', 'CREATE TABLE sneaky (a)',
    'DROP TABLE kv', 'ALTER TABLE kv ADD COLUMN z', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT s', 'RELEASE s',
    "ATTACH DATABASE ':memory:' AS evil", 'PRAGMA query_only = OFF', 'PRAGMA query_only = 0', 'PRAGMA journal_mode = DELETE',
    'PRAGMA foreign_keys = OFF', 'PRAGMA busy_timeout = 0', 'PRAGMA user_version = 99', 'PRAGMA writable_schema = ON',
    'PRAGMA trusted_schema = ON', 'PRAGMA wal_checkpoint(TRUNCATE)', 'PRAGMA optimize', 'REINDEX', 'ANALYZE',
    "REPLACE INTO kv VALUES ('x','1',0)", "WITH t AS (SELECT 1) INSERT INTO kv SELECT 'x', '1', 0 FROM t",
  ];

  it.each(refused)('refuses %j', (sql) => {
    store = Store.openMemory();
    put(store, 'seed');
    expect(() => store!.read.prepare(sql)).toThrow(/not authorized/i);
    // and nothing about the connection changed
    expect(kvKeys(store)).toEqual(['seed']);
    expect(Object.values(store.read.prepare('PRAGMA query_only').get() as object)[0]).toBe(1);
    expect(Object.values(store.read.prepare('PRAGMA journal_mode').get() as object)[0]).toBe('memory');
  });

  it('VACUUM has no authorizer hook, but cannot run through the facade either', () => {
    store = Store.openMemory();
    put(store, 'a');
    expect(() => store!.read.prepare('VACUUM').get()).toThrow();
    expect(() => store!.atomic(() => store!.read.prepare('VACUUM').get())).toThrow();
    expect(kvKeys(store)).toEqual(['a']);
  });

  it('reads work (SELECT, read-only PRAGMAs, joins, functions, CTEs)', () => {
    store = Store.openMemory();
    put(store, 'a');
    expect(store.read.prepare('SELECT COUNT(*) AS n, MAX(k) AS m FROM kv').get()).toEqual({ n: 1, m: 'a' });
    expect(store.read.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 3) SELECT SUM(x) AS s FROM c').get()).toEqual({ s: 6 });
    expect(store.read.prepare('PRAGMA user_version').get()).toBeDefined();
    expect(store.read.prepare('PRAGMA table_info(kv)').all().length).toBe(3);
    expect(store.read.prepare('SELECT k FROM kv WHERE k = ?').all('a')).toEqual([{ k: 'a' }]);
  });

  it('exposes no way back to the connection: no db/conn property, no raw statement, no way to flip query_only', async () => {
    store = Store.openMemory();
    const s = store as unknown as Record<string, unknown>;
    expect(s.db).toBeUndefined();
    expect(s.conn).toBeUndefined();
    for (const holder of [store, store.read]) {
      for (const key of [...Object.getOwnPropertyNames(holder), ...Reflect.ownKeys(holder).map(String)]) {
        expect(key, key).not.toMatch(/^(db|conn|connection|database)$/i);
        const v = (holder as unknown as Record<string, unknown>)[key];
        expect(v instanceof DatabaseSync, key).toBe(false);
      }
    }
    const stmt = store.read.prepare('SELECT 1 AS one') as unknown as Record<string, unknown>;
    expect(Object.keys(stmt).sort()).toEqual(['all', 'get']);
    expect(stmt.run).toBeUndefined();
    // a continuation that wakes up after atomic() returned can neither write nor change the connection
    let late: unknown;
    const cb = () =>
      Promise.resolve().then(() => {
        try {
          store!.read.prepare('PRAGMA query_only = OFF');
        } catch (e) {
          late = e;
        }
      });
    // @ts-expect-error promise-returning callbacks are rejected by the type
    expect(() => store!.atomic(cb)).toThrow(/synchronous/);
    await tick();
    await tick();
    expect(String(late)).toMatch(/not authorized/i);
    expect(() => store!.read.prepare("INSERT INTO kv VALUES ('x','1',0)")).toThrow(/not authorized/i);
    expect(count(store)).toBe(0);
  });

  it('a facade statement prepared before is still read-only when run inside atomic', () => {
    store = Store.openMemory();
    const q = store.read.prepare('SELECT COUNT(*) AS n FROM kv');
    store.atomic((tx) => {
      tx.db.prepare("INSERT INTO kv VALUES ('a','1',0)").run();
      expect(q.get()).toEqual({ n: 1 }); // sees the open transaction's own writes
      expect(() => store!.read.prepare("DELETE FROM kv")).toThrow(/not authorized/i);
    });
  });
});

describe('unmanaged transactions (simulated: the API cannot open one)', () => {
  it('atomic refuses to run inside a BEGIN issued behind the store\'s back, and inTransaction reflects it', () => {
    const b = withBackdoor(() => Store.openMemory());
    store = b.store;
    b.allowAll();
    b.conn.exec('BEGIN');
    expect(store.inTransaction).toBe(true);
    expect(store.hasUnmanagedTransaction).toBe(true);
    expect(() => store!.atomic(() => 1)).toThrow(/unmanaged transaction/);
    // the connection is query_only outside atomic, so the raw transaction cannot write either
    expect(() => b.conn.exec("INSERT INTO kv VALUES ('x','1',0)")).toThrow(/readonly/i);
    b.conn.exec('ROLLBACK');
    expect(store.inTransaction).toBe(false);
    expect(store.atomic(() => 1)).toBe(1);
  });

  it('afterCommit refuses to register while an unmanaged transaction is open (it would run before the commit)', () => {
    const b = withBackdoor(() => Store.openMemory());
    store = b.store;
    b.allowAll();
    b.conn.exec('BEGIN');
    let ran = 0;
    expect(() => store!.afterCommit(() => void ran++)).toThrow(/unmanaged transaction/);
    expect(ran).toBe(0);
    b.conn.exec('ROLLBACK');
    store.afterCommit(() => void ran++); // idle again: runs immediately
    expect(ran).toBe(1);
  });
});

describe('synchronous-only transactions', () => {
  it('refuses an async function before invoking it (type error and runtime), so nothing of it ever runs', async () => {
    store = Store.openMemory();
    let invoked = false;
    const cb = async (tx: Tx) => {
      invoked = true;
      tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('sync-part', '1');
    };
    expect(() =>
      // @ts-expect-error async callbacks are rejected by the type
      store!.atomic(cb),
    ).toThrow(/synchronous/);
    await tick();
    expect(invoked).toBe(false);
    expect(count(store)).toBe(0);
    expect(store.inTransaction).toBe(false);
  });

  it('a callback returning a thenable is rolled back, and a delayed write through its tx handle is refused', async () => {
    store = Store.openMemory();
    let handle: Tx | undefined;
    const delayed: Array<() => void> = [];
    const cb = (tx: Tx) => {
      handle = tx;
      tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('sync-part', '1');
      // not an async function, but it hands back a promise whose continuation writes later
      return Promise.resolve().then(() => {
        delayed.push(() => tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('delayed', '1'));
        return 1;
      });
    };
    // @ts-expect-error promise-returning callbacks are rejected by the type
    expect(() => store!.atomic(cb)).toThrow(/synchronous/);
    await tick();
    await tick();
    expect(delayed).toHaveLength(1);
    expect(delayed[0]).toThrow(TransactionClosedError);
    expect(count(store)).toBe(0); // neither the synchronous part nor the delayed write persisted
    expect(() => handle!.db.exec('DELETE FROM kv')).toThrow(TransactionClosedError);
    expect(() => handle!.db.prepare('SELECT 1').get()).toThrow(TransactionClosedError);
    expect(store.inTransaction).toBe(false);
  });

  it('a callable thenable (a function with a then method) is rejected and rolled back, not committed as a plain value', () => {
    store = Store.openMemory();
    const delayed: Array<() => void> = [];
    const cb = (tx: Tx) => {
      tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('sync-part', '1');
      const callable = () => 1;
      return Object.assign(callable, {
        then: () => {
          delayed.push(() => tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('delayed', '1'));
        },
      });
    };
    expect(() => store!.atomic(cb)).toThrow(/synchronous/);
    expect(count(store)).toBe(0);
    expect(store.inTransaction).toBe(false);
  });

  it('rejects any value with a then method: object, function, class instance, and an unreadable then', () => {
    store = Store.openMemory();
    const make: Array<[string, () => unknown]> = [
      ['an object with then', () => ({ then() {} })],
      ['a function with then', () => Object.assign(() => 1, { then() {} })],
      ['a class instance with then', () => new (class T { then() {} })()],
      ['an object whose then getter throws', () => ({ get then(): never { throw new Error('boom'); } })],
      ['a proxy that answers then', () => new Proxy({}, { get: (_t, k) => (k === 'then' ? () => 1 : undefined) })],
    ];
    for (const [name, produce] of make) {
      expect(
        () =>
          store!.atomic((tx) => {
            tx.db.prepare("INSERT INTO kv VALUES ('doomed', '1', 0)").run();
            return produce() as never;
          }),
        name,
      ).toThrow(/synchronous/);
      expect(count(store), name).toBe(0);
    }
    // plain values that merely contain a `then` key deeper down are fine
    expect(store.atomic(() => ({ nested: { then: 1 } }))).toEqual({ nested: { then: 1 } });
  });

  it('the tx handle works inside the callback and is revoked after it, including after a throw', () => {
    store = Store.openMemory();
    let h: Tx | undefined;
    store.atomic((tx) => {
      h = tx;
      tx.db.prepare('INSERT INTO kv (k, v_json, updated_at) VALUES (?, ?, 0)').run('k', '1');
      expect(tx.db.prepare('SELECT COUNT(*) AS n FROM kv').get()).toEqual({ n: 1 });
    });
    expect(() => h!.db.exec('SELECT 1')).toThrow(TransactionClosedError);
    expect(count(store)).toBe(1);
    let h2: Tx | undefined;
    expect(() =>
      store!.atomic((tx) => {
        h2 = tx;
        throw new Error('x');
      }),
    ).toThrow('x');
    expect(() => h2!.db.exec('SELECT 1')).toThrow(TransactionClosedError);
  });

  it('refuses use after close', () => {
    store = Store.openMemory();
    store.close();
    expect(() => store!.atomic(() => 1)).toThrow(/closed/);
    store = undefined;
  });
});

describe('afterCommit', () => {
  it('runs only after the outermost commit, in order', () => {
    store = Store.openMemory();
    const log: string[] = [];
    store.atomic(() => {
      store!.afterCommit(() => log.push(`outer-cb rows=${count(store!)}`));
      store!.atomic(() => {
        put(store!, 'a');
        store!.afterCommit(() => log.push('inner-cb'));
      });
      log.push('before-commit');
      expect(log).toEqual(['before-commit']); // nested commit did not fire callbacks
    });
    expect(log).toEqual(['before-commit', 'outer-cb rows=1', 'inner-cb']);
  });

  it('never runs after rollback (outer)', () => {
    store = Store.openMemory();
    let ran = 0;
    expect(() =>
      store!.atomic(() => {
        store!.afterCommit(() => ran++);
        throw new Error('x');
      }),
    ).toThrow();
    expect(ran).toBe(0);
  });

  it('drops callbacks of a rolled-back inner scope but keeps the surviving ones', () => {
    store = Store.openMemory();
    const log: string[] = [];
    store.atomic(() => {
      store!.afterCommit(() => log.push('outer'));
      try {
        store!.atomic(() => {
          store!.afterCommit(() => log.push('inner'));
          throw new Error('x');
        });
      } catch {
        // swallowed
      }
    });
    expect(log).toEqual(['outer']);
  });

  it('a throwing callback does not undo the commit or block later callbacks', () => {
    const errors: unknown[] = [];
    store = Store.openMemory({ onAfterCommitError: (e) => errors.push(e) });
    let second = false;
    store.atomic(() => {
      put(store!, 'a');
      store!.afterCommit(() => {
        throw new Error('cb');
      });
      store!.afterCommit(() => {
        second = true;
      });
    });
    expect(count(store)).toBe(1);
    expect(second).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('a throwing error reporter neither fails the committed transaction nor skips remaining callbacks', () => {
    store = Store.openMemory({
      onAfterCommitError: () => {
        throw new Error('reporter is broken too');
      },
    });
    const ran: string[] = [];
    let result: number | undefined;
    expect(() => {
      result = store!.atomic(() => {
        put(store!, 'a');
        store!.afterCommit(() => {
          throw new Error('cb1');
        });
        store!.afterCommit(() => void ran.push('cb2'));
        store!.afterCommit(() => {
          throw new Error('cb3');
        });
        store!.afterCommit(() => void ran.push('cb4'));
        return 7;
      });
    }).not.toThrow();
    expect(result).toBe(7);
    expect(count(store)).toBe(1);
    expect(ran).toEqual(['cb2', 'cb4']);
    expect(store.inTransaction).toBe(false);
  });

  it('runs immediately outside a transaction', () => {
    store = Store.openMemory();
    let ran = false;
    store.afterCommit(() => (ran = true));
    expect(ran).toBe(true);
  });
});
