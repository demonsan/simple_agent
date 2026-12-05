import { deepFreeze } from '../core/immutable';
import type { GpuLease } from '../core/gpu-leases';
import type { Store, Tx } from './sqlite';

// Persistence of GpuLease rows (DESIGN.md §3.4 gpu_leases). Every field of a lease in any state
// (queued seq/ttl, releasing reason/release id/runs, per-run clean observations, override audit, heartbeat)
// round-trips: `loadLeases` after `saveLease` is deep-equal to the original. Rebuild a book with
// `restoreLeaseBook(topology, loadLeases(store))`, which derives the next enqueue sequence from these rows.

interface LeaseRow {
  id: string;
  seq: number;
  target_id: string;
  slot_name: string;
  gpus_json: string;
  ticket_id: string;
  priority: number;
  state: string;
  purpose: string;
  requested_at: number;
  granted_at: number | null;
  ttl_sec: number | null;
  expires_at: number | null;
  heartbeat_at: number | null;
  run_ids_json: string;
  run_unknown: number;
  release_reason: string | null;
  release_id: string | null;
  releasing_at: number | null;
  released_at: number | null;
  clean_checks_json: string;
  override_json: string | null;
}

const nul = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

export function saveLease(store: Store, l: GpuLease): void {
  store.atomic((tx) => saveLeaseTx(tx, l));
}

/** The same write inside the caller's transaction (no nested `Store.atomic`). */
export function saveLeaseTx(tx: Tx, l: GpuLease): void {
  {
    tx.db
      .prepare(
        `INSERT INTO gpu_leases (id, seq, target_id, slot_name, gpus_json, ticket_id, priority, state, purpose,
           requested_at, granted_at, ttl_sec, expires_at, heartbeat_at, run_ids_json, run_unknown,
           release_reason, release_id, releasing_at, released_at, clean_checks_json, override_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           seq = excluded.seq, target_id = excluded.target_id, slot_name = excluded.slot_name,
           gpus_json = excluded.gpus_json, ticket_id = excluded.ticket_id, priority = excluded.priority,
           state = excluded.state, purpose = excluded.purpose, requested_at = excluded.requested_at,
           granted_at = excluded.granted_at, ttl_sec = excluded.ttl_sec, expires_at = excluded.expires_at,
           heartbeat_at = excluded.heartbeat_at, run_ids_json = excluded.run_ids_json,
           run_unknown = excluded.run_unknown, release_reason = excluded.release_reason,
           release_id = excluded.release_id, releasing_at = excluded.releasing_at,
           released_at = excluded.released_at, clean_checks_json = excluded.clean_checks_json,
           override_json = excluded.override_json`,
      )
      .run(
        l.id,
        l.seq,
        l.targetId,
        l.slotName,
        JSON.stringify(l.gpus),
        l.ticketId,
        l.priority,
        l.state,
        l.purpose,
        l.requestedAt,
        nul(l.grantedAt),
        nul(l.ttlSec),
        nul(l.expiresAt),
        nul(l.heartbeatAt),
        JSON.stringify(l.runIds),
        l.runUnknown ? 1 : 0,
        nul(l.releaseReason),
        nul(l.releaseId),
        nul(l.releasingAt),
        nul(l.releasedAt),
        JSON.stringify(l.cleanChecks),
        l.override === undefined ? null : JSON.stringify(l.override),
      );
  }
}

export function loadLeases(store: Store): GpuLease[] {
  const rows = store.read.prepare('SELECT * FROM gpu_leases ORDER BY seq').all() as unknown as LeaseRow[];
  return rows.map((r) => {
    const lease: Record<string, unknown> = {
      id: r.id,
      seq: r.seq,
      targetId: r.target_id,
      slotName: r.slot_name,
      gpus: JSON.parse(r.gpus_json),
      ticketId: r.ticket_id,
      priority: r.priority,
      state: r.state,
      purpose: r.purpose,
      requestedAt: r.requested_at,
      runIds: JSON.parse(r.run_ids_json),
      cleanChecks: JSON.parse(r.clean_checks_json),
    };
    const opt = (k: string, v: unknown): void => {
      if (v !== null) lease[k] = v;
    };
    opt('grantedAt', r.granted_at);
    opt('ttlSec', r.ttl_sec);
    opt('expiresAt', r.expires_at);
    opt('heartbeatAt', r.heartbeat_at);
    if (r.run_unknown) lease.runUnknown = true;
    opt('releaseReason', r.release_reason);
    opt('releaseId', r.release_id);
    opt('releasingAt', r.releasing_at);
    opt('releasedAt', r.released_at);
    opt('override', r.override_json === null ? null : JSON.parse(r.override_json));
    return deepFreeze(lease) as unknown as GpuLease;
  });
}
