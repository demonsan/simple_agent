import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EffectQueue, Passes } from '../../src/store/effects';
import { StateLockError } from '../../src/store/lock';
import { Store } from '../../src/store/sqlite';

type Child = ChildProcessByStdio<Writable, Readable, null>;

let dir: string;
let store: Store | undefined;
const children: Child[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-crash-'));
});
afterEach(async () => {
  store?.close();
  store = undefined;
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      const gone = new Promise((r) => c.once('exit', r));
      c.kill();
      await gone;
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function crashChild(mode: string): Child {
  const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'fixtures/crash-child.ts'), dir, mode], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  children.push(child);
  return child;
}
const waitFor = (c: Child, re: RegExp) =>
  new Promise<void>((resolve, reject) => {
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      if (re.test(buf)) {
        c.stdout.off('data', onData);
        resolve();
      }
    };
    c.stdout.on('data', onData);
    c.once('exit', () => reject(new Error(`child exited before ${re}; output: ${buf}`)));
  });
const kill = async (c: Child) => {
  const gone = new Promise((r) => c.once('exit', r));
  c.kill(); // hard stop: no handlers, no clean shutdown
  await gone;
};
const kvKeys = (s: Store) => (s.read.prepare('SELECT k FROM kv ORDER BY k').all() as { k: string }[]).map((r) => r.k);

describe('abrupt process death', () => {
  it('killed after commit but before the effect is acknowledged: committed state and effects replay in order', async () => {
    const child = crashChild('after-commit');
    await waitFor(child, /committed[\s\S]*dispatching/);
    expect(() => Store.open(dir)).toThrow(StateLockError); // still alive, still owns the directory
    await kill(child);

    store = Store.open(dir); // the kernel released the lock; WAL recovery ran on open
    expect(kvKeys(store)).toEqual(['committed-state']);
    const queue = new EffectQueue(store, { orderedKinds: ['delivery'] });
    const pending = queue.pending();
    expect(pending.map((e) => [e.key, e.attempts, e.payload])).toEqual([
      ['d1', 0, { n: 1 }],
      ['d2', 0, { n: 2 }],
    ]);
    const seen: string[] = [];
    const done = await new Passes(queue, { delivery: (e) => void seen.push(e.key) }).runOnce();
    expect(done).toBe(2);
    expect(seen).toEqual(['d1', 'd2']); // strict FIFO preserved across the crash
    expect(queue.pending()).toEqual([]);
  }, 60_000);

  it('killed inside an open transaction: uncommitted state and effects are gone, earlier commits survive', async () => {
    const child = crashChild('in-tx');
    await waitFor(child, /in-tx/);
    await kill(child);

    store = Store.open(dir);
    expect(kvKeys(store)).toEqual(['committed-state']);
    const queue = new EffectQueue(store, { orderedKinds: ['delivery'] });
    expect(queue.pending().map((e) => e.key)).toEqual(['committed-effect']);
    const seen: string[] = [];
    await new Passes(queue, { delivery: (e) => void seen.push(e.key) }).runOnce();
    expect(seen).toEqual(['committed-effect']); // the ghost effect is never dispatched
    expect(queue.pending()).toEqual([]);
    expect(store.inTransaction).toBe(false);
  }, 60_000);
});
