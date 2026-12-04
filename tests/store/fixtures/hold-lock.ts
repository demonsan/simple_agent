// Child process used by lock.test.ts: opens the Store (taking the state-dir lock) and holds it until stdin closes
// (or until the parent kills it).
import { writeSync } from 'node:fs';
import { Store } from '../../../src/store/sqlite';

const store = Store.open(process.argv[2]!);
writeSync(1, 'locked\n');
process.stdin.resume();
process.stdin.on('end', () => {
  store.close();
  process.exit(0);
});
