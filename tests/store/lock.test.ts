import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireStateLock, StateLockError } from '../../src/store/lock';
import { Store } from '../../src/store/sqlite';

type Child = ChildProcessByStdio<Writable, Readable, null>;

let dir: string;
let goFile: string;
const children: Child[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-lock-'));
  goFile = join(mkdtempSync(join(tmpdir(), 'sa-go-')), 'go.txt');
});
afterEach(async () => {
  // never leave a fixture child behind, whatever the test did
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      const gone = new Promise((r) => c.once('exit', r));
      c.kill();
      await gone;
    }
  }
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(goFile, '..'), { recursive: true, force: true });
});

const fixture = (name: string, ...args: string[]): Child => {
  const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'fixtures', name), ...args], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  children.push(child);
  return child;
};
const exited = (c: Child) =>
  new Promise<number | null>((resolve) => (c.exitCode !== null ? resolve(c.exitCode) : c.once('exit', (code) => resolve(code))));
/** Resolves with the first stdout line that matches `re`; rejects if the child exits first. */
const line = (c: Child, re: RegExp) =>
  new Promise<string>((resolve, reject) => {
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      const hit = buf.split('\n').find((l) => re.test(l));
      if (hit) {
        c.stdout.off('data', onData);
        resolve(hit.trim());
      }
    };
    c.stdout.on('data', onData);
    c.once('exit', () => reject(new Error(`child exited before printing ${re}; output: ${buf}`)));
  });
/** Every child has booted (slow module loading must not skew the race); then they all start at the same instant. */
async function releaseTogether(procs: Child[]): Promise<void> {
  await Promise.all(procs.map((p) => line(p, /^READY/)));
}
const go = () => writeFileSync(goFile, String(Date.now() + 500));

/** Start N contenders that all race for the lock at the same wall-clock instant. */
async function race(n: number): Promise<{ verdicts: string[]; procs: Child[] }> {
  const procs = Array.from({ length: n }, () => fixture('contend-lock.ts', dir, goFile));
  await releaseTogether(procs);
  const verdicts = Promise.all(procs.map((p) => line(p, /^(WON|LOST|ERROR)/)));
  go();
  return { verdicts: await verdicts, procs };
}

describe('state-directory lock', () => {
  it('refuses a second opener and frees the lock on close', () => {
    const first = Store.open(dir);
    expect(() => Store.open(dir)).toThrow(StateLockError);
    first.close();
    Store.open(dir).close();
  });

  it('releases the lock when opening the database fails', () => {
    writeFileSync(join(dir, 'simple-agent.db'), 'this is not a sqlite database');
    expect(() => Store.open(dir)).toThrow();
    acquireStateLock(dir).release(); // would throw StateLockError if the failed open leaked the lock
  });

  it('release is idempotent and a released lock can be taken again', () => {
    const lock = acquireStateLock(dir);
    expect(() => acquireStateLock(dir)).toThrow(StateLockError);
    lock.release();
    lock.release();
    acquireStateLock(dir).release();
  });

  it('a pid note or stray file cannot make the lock stale: only the live holder decides', () => {
    const lock = acquireStateLock(dir);
    // an unreadable / dead-pid note (what a "stale lock" heuristic keys on) must not let a second opener in
    writeFileSync(join(dir, 'daemon.pid'), '');
    expect(() => acquireStateLock(dir)).toThrow(StateLockError);
    writeFileSync(join(dir, 'daemon.pid'), '2147483646');
    expect(() => acquireStateLock(dir)).toThrow(StateLockError);
    lock.release();
    acquireStateLock(dir).release();
  });

  it('refuses a second real process while the holder runs, then succeeds once it exits', async () => {
    const holder = fixture('hold-lock.ts', dir);
    try {
      await line(holder, /^locked/);
      expect(() => Store.open(dir)).toThrow(StateLockError);
    } finally {
      holder.stdin.end();
    }
    expect(await exited(holder)).toBe(0);
    Store.open(dir).close();
  }, 60_000);

  it('simultaneous startup: exactly one of several racing processes gets the lock', async () => {
    const { verdicts, procs } = await race(4);
    try {
      expect(verdicts.filter((v) => v === 'WON')).toHaveLength(1);
      expect(verdicts.filter((v) => v === 'LOST')).toHaveLength(3);
      expect(() => acquireStateLock(dir)).toThrow(StateLockError); // the winner still holds it
    } finally {
      procs.forEach((p) => p.stdin.end());
    }
    await Promise.all(procs.map(exited));
    acquireStateLock(dir).release();
  }, 90_000);

  it('repeated simultaneous start/stop rounds never produce two holders (no PID-write window, no unlink of a newer lock)', async () => {
    const rounds = 10;
    const procs = Array.from({ length: 6 }, () => fixture('churn-lock.ts', dir, goFile, String(rounds), '1500'));
    await releaseTogether(procs);
    const outputs = Promise.all(
      procs.map(
        (p) =>
          new Promise<string[]>((resolve, reject) => {
            const lines: string[] = [];
            let buf = '';
            p.stdout.on('data', (d: Buffer) => {
              buf += d.toString();
              const parts = buf.split('\n');
              buf = parts.pop()!;
              lines.push(...parts.map((l) => l.trim()));
              if (lines.includes('DONE')) resolve(lines);
            });
            p.once('exit', () => reject(new Error(`churn child exited early: ${lines.join(',')}`)));
          }),
      ),
    );
    go();
    const all = (await outputs).flat();
    for (let r = 0; r < rounds; r++) {
      expect(all.filter((l) => l === `WON ${r}`).length, `round ${r}: holders`).toBe(1);
      expect(all.filter((l) => l === `LOST ${r}`).length, `round ${r}: refused`).toBe(5);
    }
    expect(all.filter((l) => l.startsWith('ERROR'))).toEqual([]);
    acquireStateLock(dir).release(); // every holder released it
  }, 180_000);

  it('recovery after a holder dies abruptly: no stale lock, and simultaneous recoverers still produce one winner', async () => {
    const holder = fixture('hold-lock.ts', dir);
    await line(holder, /^locked/);
    expect(() => Store.open(dir)).toThrow(StateLockError);
    holder.kill(); // hard kill: no cleanup code runs
    await exited(holder);

    const { verdicts, procs } = await race(4);
    try {
      expect(verdicts.filter((v) => v === 'WON')).toHaveLength(1);
      expect(verdicts.filter((v) => v === 'LOST')).toHaveLength(3);
    } finally {
      procs.forEach((p) => p.stdin.end());
    }
    await Promise.all(procs.map(exited));
    Store.open(dir).close();
  }, 90_000);
});
