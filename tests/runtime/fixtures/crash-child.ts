// Child process used by crash-recovery.test.ts. It is killed from outside at a precise point:
//   after-commit: state + effect are committed, the handler is running but never acknowledges
//   in-tx:        an earlier effect is committed; a second state/effect pair is written inside an open transaction
import { writeSync } from 'node:fs';
import { EffectQueue, Passes } from '../../../src/store/effects';
import { Store } from '../../../src/store/sqlite';

const [dir, mode] = [process.argv[2]!, process.argv[3]!];
const store = Store.open(dir);
const queue = new EffectQueue(store, { orderedKinds: ['delivery'] });
const say = (s: string): void => void writeSync(1, `${s}\n`);

if (mode === 'after-commit') {
  store.atomic((tx) => {
    tx.db.prepare("INSERT INTO kv VALUES ('committed-state', '1', 0)").run();
    queue.enqueue('delivery', 'd1', { n: 1 });
    queue.enqueue('delivery', 'd2', { n: 2 });
  });
  say('committed');
  const passes = new Passes(queue, {
    delivery: () => {
      say('dispatching'); // the effect is in flight; it will never be acknowledged
      return new Promise<void>(() => undefined);
    },
  });
  passes.wake();
  setInterval(() => undefined, 1000); // stay alive until killed
} else if (mode === 'in-tx') {
  store.atomic((tx) => {
    tx.db.prepare("INSERT INTO kv VALUES ('committed-state', '1', 0)").run();
    queue.enqueue('delivery', 'committed-effect', { n: 1 });
  });
  store.atomic((tx) => {
    tx.db.prepare("INSERT INTO kv VALUES ('uncommitted-state', '1', 0)").run();
    queue.enqueue('delivery', 'uncommitted-effect', { n: 2 });
    say('in-tx');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000); // block inside the open transaction
  });
} else {
  throw new Error(`unknown mode ${mode}`);
}
