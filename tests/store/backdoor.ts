import { DatabaseSync, constants } from 'node:sqlite';
import type { Store } from '../../src/store/sqlite';

/**
 * Test-only chaos: the Store keeps its connection private (an ES `#field`), so to simulate a misbehaving caller
 * that the API cannot express (a BEGIN issued behind the store's back, an authorizer that stopped vetting
 * statements) the test grabs the connection while the Store installs its authorizer on it.
 */
export function withBackdoor<S extends Store>(open: () => S): { store: S; conn: DatabaseSync; allowAll: () => void } {
  let conn: DatabaseSync | undefined;
  const original = DatabaseSync.prototype.setAuthorizer;
  DatabaseSync.prototype.setAuthorizer = function (this: DatabaseSync, ...args: Parameters<typeof original>) {
    conn ??= this;
    return original.apply(this, args);
  } as typeof original;
  let store: S;
  try {
    store = open();
  } finally {
    DatabaseSync.prototype.setAuthorizer = original;
  }
  if (!conn) throw new Error('store did not install an authorizer');
  const c = conn;
  return { store, conn: c, allowAll: () => c.setAuthorizer(() => constants.SQLITE_OK) };
}
