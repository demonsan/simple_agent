import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export class StateLockError extends Error {
  constructor(
    readonly lockPath: string,
    /** Best-effort pid from `daemon.pid` (informational only; not what the lock decides on). */
    readonly holderPid: number | null,
  ) {
    super(`state directory is locked by another process (pid ${holderPid ?? 'unknown'}): ${lockPath}`);
    this.name = 'StateLockError';
  }
}

export interface StateLock {
  readonly path: string;
  release(): void;
}

/**
 * How long a contender retries before it concludes that someone else holds the lock. SQLite can fail every
 * one of several simultaneous starters with BUSY if none of them waits (each briefly holds a SHARED lock that
 * blocks the others' EXCLUSIVE upgrade); a short, jittered retry lets exactly one of them through. The wait is
 * measured on the wall clock here rather than through SQLite's busy handler, whose total wait varies by platform.
 */
const CONTENTION_WAIT_MS = 300;
const sleepSync = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function isBusy(err: unknown): boolean {
  const e = err as { errcode?: number; message?: string };
  return e.errcode === SQLITE_BUSY || e.errcode === SQLITE_LOCKED || /database is locked|busy/i.test(e.message ?? '');
}

function readPid(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Exclusive `<stateDir>/daemon.lock`: a SQLite file on which this process holds an EXCLUSIVE transaction
 * for the lifetime of the lock. The lock is an OS file lock owned by the open handle, so it is atomic
 * between simultaneous starters and released by the kernel when the process dies by any means: there is
 * no pid bookkeeping, no stale lock to take over and no race between a dead-holder check and a takeover.
 */
export function acquireStateLock(stateDir: string): StateLock {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'daemon.lock');
  const pidPath = join(stateDir, 'daemon.pid');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const deadline = Date.now() + CONTENTION_WAIT_MS;
    for (;;) {
      try {
        db.exec('BEGIN EXCLUSIVE');
        break;
      } catch (err) {
        if (!isBusy(err)) throw err;
        if (Date.now() >= deadline) throw new StateLockError(path, readPid(pidPath));
        sleepSync(1 + Math.floor(Math.random() * 10));
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }
  try {
    writeFileSync(pidPath, String(process.pid));
  } catch {
    // informational only
  }
  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      try {
        db.exec('ROLLBACK');
      } finally {
        db.close();
      }
    },
  };
}
