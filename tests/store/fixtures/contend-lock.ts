// Child process used by lock.test.ts: boots, prints READY, waits for the go-file (which holds a start time),
// then races for the state-dir lock at exactly that instant.
// Prints WON (and keeps the lock until stdin closes) or LOST (and exits).
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { acquireStateLock, StateLockError } from '../../../src/store/lock';

const [dir, goFile] = [process.argv[2]!, process.argv[3]!];
const nap = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

writeSync(1, 'READY\n');
while (!existsSync(goFile)) nap(5);
nap(20); // let the parent finish writing
const startAt = Number(readFileSync(goFile, 'utf8'));
while (Date.now() < startAt) {
  // busy-wait so that all contenders hit the lock at the same instant
}
try {
  const lock = acquireStateLock(dir);
  writeSync(1, 'WON\n');
  process.stdin.resume();
  process.stdin.on('end', () => {
    lock.release();
    process.exit(0);
  });
} catch (err) {
  writeSync(1, err instanceof StateLockError ? 'LOST\n' : `ERROR ${String(err)}\n`);
  process.exit(0);
}
