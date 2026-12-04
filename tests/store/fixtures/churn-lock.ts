// Child process used by lock.test.ts: boots, prints READY, waits for the go-file (which holds a start time), then
// repeatedly races for the state-dir lock, round after round. Round r starts at `startAt + r * stepMs`.
// A winner holds the lock, releases it, and the next round starts.
// Prints `WON <r>` or `LOST <r>` per round, then `DONE`.
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { acquireStateLock, StateLockError } from '../../../src/store/lock';

const dir = process.argv[2]!;
const goFile = process.argv[3]!;
const rounds = Number(process.argv[4]);
const stepMs = Number(process.argv[5]);
const nap = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

writeSync(1, 'READY\n');
while (!existsSync(goFile)) nap(5);
nap(20); // let the parent finish writing
const startAt = Number(readFileSync(goFile, 'utf8'));

for (let r = 0; r < rounds; r++) {
  while (Date.now() < startAt + r * stepMs) {
    // busy-wait: all contenders hit the lock at the same instant
  }
  try {
    const lock = acquireStateLock(dir);
    writeSync(1, `WON ${r}\n`);
    nap(600); // longer than a contender's wait, so a loser can never acquire it after the winner lets go
    lock.release();
  } catch (err) {
    writeSync(1, err instanceof StateLockError ? `LOST ${r}\n` : `ERROR ${r} ${String(err)}\n`);
  }
}
writeSync(1, 'DONE\n');
