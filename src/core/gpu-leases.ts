import { deepFreeze, own, snapshotJson, type DeepReadonly } from './immutable';
import type { GpuLeaseState } from './model';
import { assertHumanLocalTrigger, type TriggerOrigin } from './origin';

// GPU leases (DESIGN.md §6.2): GPU-index-intersection conflicts per target, priority queue with
// head-of-line reservation + aging (no starvation), and a release fence (releasing -> released/expired).
//
// Release fence: `active -> releasing -> released | expired`. A lease leaves `releasing` only through
// fresh, valid, in-order remote-clean observations bound to this release and to the run(s) that executed on
// the lease (or an explicit human override). A lease that started releasing because its TTL ran out ends as
// `expired` instead of `released`, but only after passing exactly the same fence: an expired lease keeps
// blocking overlapping GPUs until the remote is confirmed clean, like any other.
//
// Run binding (what the remote sweep is about):
//  - never ran:   no run was ever started on the lease; its confirmation must not name a run.
//  - ran:         `runIds` lists every run started on it (`startRun`); every release path (requested, job done,
//                 TTL expiry, ...) inherits them, and each run needs its own clean confirmation.
//  - run unknown: a run was launched but its id was lost (`markRunUnknown`); no observation can be bound to
//                 it, so only an explicit human override can release such a lease.

export const VRAM_CLEAN_THRESHOLD_PCT = 3;
/** Priority tiers: 0 normal, 10 high, 20 urgent (human only). */
export const URGENT_PRIORITY = 20;

export interface RemoteCleanCheck {
  /** Must equal the lease's current `releaseId` (returned by `beginRelease`): older observations are stale. */
  releaseId: string;
  /** The run this observation is about. Must be one of the lease's runs; absent only for a lease that never ran. */
  runId?: string;
  /** Probe sequence: strictly increasing per (release, run). An observation older than the latest recorded one is stale. */
  seq: number;
  /** The SA_RUN_ID process group is gone. */
  processGroupGone: boolean;
  /** Highest VRAM use (percent, 0..100) over the lease's GPUs, from rocm-smi. */
  maxVramPct: number;
  /** When the observation was taken; must not predate the release or the latest recorded observation. */
  at: number;
}

export type ReleaseReason = 'requested' | 'expired' | 'job_done' | 'stopped' | 'cancelled';

export type GpuLease = DeepReadonly<{
  id: string;
  /** Enqueue order: FIFO tie-break independent of timestamps. Persisted; unique per book. */
  seq: number;
  targetId: string;
  slotName: string;
  gpus: number[];
  ticketId: string;
  /** 0 normal, 10 high, 20 urgent (human). */
  priority: number;
  state: GpuLeaseState;
  purpose: string;
  requestedAt: number;
  grantedAt?: number;
  ttlSec?: number;
  expiresAt?: number;
  heartbeatAt?: number;
  /** Runs started on this lease, in order. Empty and not `runUnknown`: it never ran. */
  runIds: string[];
  /** A run was launched whose id is unknown: nothing can be bound to it, only a human override releases. */
  runUnknown?: boolean;
  releaseReason?: ReleaseReason;
  releaseId?: string;
  releasingAt?: number;
  releasedAt?: number;
  /** Latest valid remote-clean observation per run (kept even when it failed). */
  cleanChecks: RemoteCleanCheck[];
  /** Set when a human forced the release without a clean confirmation. */
  override?: { by: string; reason: string; triggerId: string; at: number };
}>;

export interface GpuLeaseBook {
  /** targetId -> slotName -> GPU indices. */
  readonly topology: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;
  readonly leases: readonly GpuLease[];
  /** A waiting request gains +1 effective priority per `agingMs` waited. */
  readonly agingMs: number;
  readonly nextSeq: number;
}

export class LeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeaseError';
  }
}

const assertTime = (v: unknown, what: string): void => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new LeaseError(`${what} must be a finite number`);
};

function checkTopology(topology: GpuLeaseBook['topology']): GpuLeaseBook['topology'] {
  for (const [target, slots] of Object.entries(topology)) {
    for (const [slot, gpus] of Object.entries(slots)) {
      if (gpus.length === 0 || !gpus.every((g) => Number.isInteger(g) && g >= 0)) {
        throw new LeaseError(`slot ${target}/${slot} needs non-negative integer GPU indices`);
      }
    }
  }
  return snapshotJson(topology, (m) => new LeaseError(`topology: ${m}`));
}

function checkAging(agingMs: number | undefined): number {
  const v = agingMs ?? 60_000;
  if (!Number.isFinite(v) || v <= 0) throw new LeaseError(`agingMs must be a positive finite number`);
  return v;
}

export function createLeaseBook(topology: GpuLeaseBook['topology'], opts: { agingMs?: number } = {}): GpuLeaseBook {
  return deepFreeze({ topology: checkTopology(topology), leases: [], agingMs: checkAging(opts.agingMs), nextSeq: 1 });
}

/**
 * Rebuilds a book from persisted leases (e.g. `loadLeases`). The enqueue sequence survives the restart:
 * FIFO order is preserved and the next sequence is derived from the loaded rows, never reset.
 */
export function restoreLeaseBook(
  topology: GpuLeaseBook['topology'],
  leases: readonly GpuLease[],
  opts: { agingMs?: number } = {},
): GpuLeaseBook {
  const ids = new Set<string>();
  const seqs = new Set<number>();
  for (const l of leases) {
    if (!Number.isInteger(l.seq) || l.seq <= 0) throw new LeaseError(`lease ${l.id}: seq must be a positive integer`);
    if (ids.has(l.id)) throw new LeaseError(`duplicate lease id ${l.id}`);
    if (seqs.has(l.seq)) throw new LeaseError(`duplicate lease seq ${l.seq} (lease ${l.id})`);
    ids.add(l.id);
    seqs.add(l.seq);
  }
  const ordered = [...leases].sort((a, b) => a.seq - b.seq);
  return deepFreeze({
    topology: checkTopology(topology),
    leases: ordered.map((l) => snapshotJson(l, (m) => new LeaseError(`lease ${l.id}: ${m}`)) as GpuLease),
    agingMs: checkAging(opts.agingMs),
    nextSeq: (ordered.at(-1)?.seq ?? 0) + 1,
  });
}

export interface LeaseResult {
  book: GpuLeaseBook;
  /** Lease ids that became `active` in this step (feed `gpu_grant` effects). */
  granted: string[];
}

const holds = (l: GpuLease): boolean => l.state === 'active' || l.state === 'releasing';
const overlaps = (a: readonly number[], held: ReadonlySet<number>): boolean => a.some((g) => held.has(g));

function find(book: GpuLeaseBook, id: string): GpuLease {
  const l = book.leases.find((x) => x.id === id);
  if (!l) throw new LeaseError(`lease ${id} not found`);
  return l;
}

const replace = (book: GpuLeaseBook, lease: GpuLease): GpuLeaseBook => ({
  ...book,
  leases: Object.freeze(book.leases.map((l) => (l.id === lease.id ? deepFreeze(lease) : l))),
});

export interface RequestLeaseInput {
  id: string;
  targetId: string;
  slotName: string;
  ticketId: string;
  purpose: string;
  /** Integer 0..20; the urgent tier (20) needs `urgentTrigger`. */
  priority?: number;
  /** Required for the urgent tier: the explicit human trigger that asked for it. */
  urgentTrigger?: TriggerOrigin;
  ttlSec?: number;
  now: number;
}

export function requestLease(book: GpuLeaseBook, input: RequestLeaseInput): LeaseResult {
  const priority = input.priority ?? 0;
  if (!Number.isInteger(priority) || priority < 0 || priority > URGENT_PRIORITY) {
    throw new LeaseError(`priority must be an integer in 0..${URGENT_PRIORITY}`);
  }
  if (priority >= URGENT_PRIORITY) {
    if (!input.urgentTrigger) throw new LeaseError('the urgent priority tier needs a human trigger');
    assertHumanLocalTrigger(input.urgentTrigger);
  }
  if (input.ttlSec !== undefined && (!Number.isFinite(input.ttlSec) || input.ttlSec <= 0)) {
    throw new LeaseError('ttlSec must be a positive finite number');
  }
  assertTime(input.now, 'now');
  if (input.ttlSec !== undefined) assertTime(input.now + input.ttlSec * 1000, 'lease expiry');
  const gpus = own(book.topology, input.targetId) && own(own(book.topology, input.targetId)!, input.slotName);
  if (!gpus) throw new LeaseError(`unknown slot ${input.targetId}/${input.slotName}`);
  if (book.leases.some((l) => l.id === input.id)) throw new LeaseError(`lease ${input.id} exists`);
  const lease: GpuLease = deepFreeze({
    id: input.id,
    seq: book.nextSeq,
    targetId: input.targetId,
    slotName: input.slotName,
    gpus: [...gpus],
    ticketId: input.ticketId,
    priority,
    state: 'queued' as const,
    purpose: input.purpose,
    requestedAt: input.now,
    ...(input.ttlSec !== undefined ? { ttlSec: input.ttlSec } : {}),
    runIds: [],
    cleanChecks: [],
  });
  return schedule(
    { ...book, leases: Object.freeze([...book.leases, lease]), nextSeq: book.nextSeq + 1 },
    input.now,
  );
}

/**
 * Grants whatever can be granted. Queue order: effective priority desc, then enqueue order. A waiting
 * request that is blocked by GPUs that are actually held reserves its GPUs against everything behind it, so
 * a wide request (`full`) is not starved by a stream of narrow ones. A request that is blocked only by
 * another waiter's reservation does not reserve in turn (no reservation chaining), so GPUs that nobody ahead
 * of it needs are not left idle. Aging lets old low-priority requests eventually outrank newer urgent ones.
 */
export function schedule(book: GpuLeaseBook, now: number): LeaseResult {
  assertTime(now, 'now');
  const held = new Map<string, Set<number>>();
  const reserved = new Map<string, Set<number>>();
  const setFor = (m: Map<string, Set<number>>, t: string): Set<number> => {
    let s = m.get(t);
    if (!s) m.set(t, (s = new Set()));
    return s;
  };
  for (const l of book.leases) if (holds(l)) for (const g of l.gpus) setFor(held, l.targetId).add(g);

  const effective = (l: GpuLease): number => l.priority + Math.floor(Math.max(0, now - l.requestedAt) / book.agingMs);
  const queue = book.leases.filter((l) => l.state === 'queued').sort((a, b) => effective(b) - effective(a) || a.seq - b.seq);

  const granted: string[] = [];
  const updates = new Map<string, GpuLease>();
  for (const l of queue) {
    const h = setFor(held, l.targetId);
    const r = setFor(reserved, l.targetId);
    const blockedByHeld = overlaps(l.gpus, h);
    if (!blockedByHeld && !overlaps(l.gpus, r)) {
      for (const g of l.gpus) h.add(g);
      granted.push(l.id);
      updates.set(
        l.id,
        deepFreeze({
          ...l,
          state: 'active' as const,
          grantedAt: now,
          ...(l.ttlSec !== undefined ? { expiresAt: now + l.ttlSec * 1000 } : {}),
        }),
      );
    } else if (blockedByHeld) {
      for (const g of l.gpus) r.add(g);
    }
  }
  if (granted.length === 0) return { book, granted };
  return { book: { ...book, leases: Object.freeze(book.leases.map((l) => updates.get(l.id) ?? l)) }, granted };
}

/**
 * Records that a run executes on an active lease; every later release path inherits the binding.
 * A run cannot start at or after the lease's expiry, even before the expiry sweep has moved it to `releasing`.
 */
export function startRun(book: GpuLeaseBook, leaseId: string, runId: string, now: number): GpuLeaseBook {
  assertTime(now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'active') throw new LeaseError(`lease ${leaseId} is ${l.state}; a run can only start on an active lease`);
  if (l.expiresAt !== undefined && now >= l.expiresAt) {
    throw new LeaseError(`lease ${leaseId} expired at ${l.expiresAt}; a run cannot start at ${now}`);
  }
  if (typeof runId !== 'string' || runId.trim() === '') throw new LeaseError('runId must be a non-empty string');
  if (l.runIds.includes(runId)) throw new LeaseError(`run ${runId} already started on lease ${leaseId}`);
  return replace(book, { ...l, runIds: [...l.runIds, runId] });
}

/**
 * A run was launched on this lease but its id is lost. Nothing can then be bound to it: only an explicit
 * human override releases the lease (never "never ran", and never an arbitrary run's confirmation).
 */
export function markRunUnknown(book: GpuLeaseBook, leaseId: string): GpuLeaseBook {
  const l = find(book, leaseId);
  if (l.state !== 'active' && l.state !== 'releasing') throw new LeaseError(`lease ${leaseId} is ${l.state}`);
  return replace(book, { ...l, runUnknown: true });
}

/**
 * active -> releasing. The lease keeps blocking overlapping GPUs until the remote is confirmed clean.
 * The lease carries the `releaseId` that every clean observation must quote, and its runs.
 */
export function beginRelease(book: GpuLeaseBook, leaseId: string, reason: ReleaseReason, now: number): GpuLeaseBook {
  assertTime(now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'active') throw new LeaseError(`lease ${leaseId} is ${l.state}, expected active`);
  return replace(book, {
    ...l,
    state: 'releasing',
    releaseReason: reason,
    releaseId: `${leaseId}@${now}`,
    releasingAt: now,
    cleanChecks: [],
  });
}

/** A queued request that never ran holds no GPUs, so it can be dropped straight to `released`. */
export function cancelQueued(book: GpuLeaseBook, leaseId: string, now: number): LeaseResult {
  assertTime(now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'queued') throw new LeaseError(`lease ${leaseId} is ${l.state}, expected queued`);
  return schedule(replace(book, { ...l, state: 'released', releaseReason: 'cancelled', releasedAt: now }), now);
}

/** Active leases past `expiresAt` start releasing with reason `expired`; their runs stay bound. */
export function expireDue(book: GpuLeaseBook, now: number): GpuLeaseBook {
  assertTime(now, 'now');
  return book.leases.reduce(
    (b, l) =>
      l.state === 'active' && l.expiresAt !== undefined && l.expiresAt <= now ? beginRelease(b, l.id, 'expired', now) : b,
    book,
  );
}

/**
 * Heartbeat/renewal of the matching, still-valid active lease: pushes `expiresAt` to `now + ttl`.
 * It cannot revive a lease that is releasing (or past its expiry): those must go through the fence.
 * A non-finite time (or expiry) is rejected and the lease is left as it was.
 */
export function heartbeatLease(book: GpuLeaseBook, leaseId: string, ticketId: string, now: number): GpuLeaseBook {
  assertTime(now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'active') throw new LeaseError(`lease ${leaseId} is ${l.state}; only an active lease can be renewed`);
  if (l.ticketId !== ticketId) throw new LeaseError(`lease ${leaseId} belongs to ticket ${l.ticketId}`);
  if (l.ttlSec === undefined || l.expiresAt === undefined) throw new LeaseError(`lease ${leaseId} has no ttl to renew`);
  if (now >= l.expiresAt) throw new LeaseError(`lease ${leaseId} already expired; it must be released`);
  const expiresAt = Math.max(l.expiresAt, now + l.ttlSec * 1000);
  assertTime(expiresAt, 'renewed expiry');
  return replace(book, { ...l, heartbeatAt: now, expiresAt });
}

const finish = (l: GpuLease, now: number): GpuLease => ({
  ...l,
  state: l.releaseReason === 'expired' ? 'expired' : 'released',
  releasedAt: now,
});

export type CleanRejection = 'stale' | 'invalid' | 'unbound';

const validPct = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
const isClean = (c: RemoteCleanCheck): boolean => c.processGroupGone && c.maxVramPct < VRAM_CLEAN_THRESHOLD_PCT;

/**
 * Records a remote-clean observation. The lease is released only when every run bound to it (or, for a
 * lease that never ran, the lease itself) has a fresh, valid, in-order, passing observation
 * (process group gone and VRAM in [0, 3)%). Rejected, with the lease unchanged and still `releasing`:
 *  - `stale`:   other release, taken before the release began, or not newer (by probe `seq` and time) than the
 *               latest recorded observation for the same run — so a late-delivered old clean reading cannot
 *               overwrite a newer dirty one;
 *  - `invalid`: non-boolean flag, non-finite/out-of-range percentage, bad time or sequence;
 *  - `unbound`: names a run that is not one of the lease's runs, names a run for a lease that never ran, or
 *               the lease's run is unknown (only a human override can release it).
 * A valid but failing observation is recorded and the lease also stays `releasing`.
 *
 * `now` is when this transition is applied: it is the release time, the time the queue is rescheduled at and
 * the base of a successor's TTL. The probe timestamp `check.at` is evidence only (a late-delivered probe taken
 * at an earlier time must not move the release into the past). The caller's `check` object is copied, never kept.
 */
export function confirmRemoteClean(
  book: GpuLeaseBook,
  leaseId: string,
  check: RemoteCleanCheck,
  now: number,
): LeaseResult & { released: boolean; rejected?: CleanRejection } {
  assertTime(now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'releasing') throw new LeaseError(`lease ${leaseId} is ${l.state}, expected releasing`);
  const reject = (rejected: CleanRejection) => ({ book, granted: [], released: false, rejected });
  if (
    typeof check.processGroupGone !== 'boolean' ||
    !validPct(check.maxVramPct) ||
    !Number.isFinite(check.at) ||
    !Number.isInteger(check.seq) ||
    check.seq < 0 ||
    (check.runId !== undefined && (typeof check.runId !== 'string' || check.runId === ''))
  ) {
    return reject('invalid');
  }
  if (l.runUnknown) return reject('unbound');
  if (l.runIds.length === 0 ? check.runId !== undefined : !l.runIds.includes(check.runId ?? '')) return reject('unbound');
  const prev = l.cleanChecks.find((c) => c.runId === check.runId);
  if (
    check.releaseId !== l.releaseId ||
    check.at < l.releasingAt! ||
    (prev && (check.seq <= prev.seq || check.at < prev.at))
  ) {
    return reject('stale');
  }
  // copy exactly the validated fields: nothing else the caller attached is stored, and the caller's own
  // object is neither frozen nor aliased by the book
  const evidence: RemoteCleanCheck = {
    releaseId: check.releaseId,
    ...(check.runId !== undefined ? { runId: check.runId } : {}),
    seq: check.seq,
    processGroupGone: check.processGroupGone,
    maxVramPct: check.maxVramPct,
    at: check.at,
  };
  const cleanChecks = [...l.cleanChecks.filter((c) => c.runId !== check.runId), evidence];
  const required: Array<string | undefined> = l.runIds.length === 0 ? [undefined] : [...l.runIds];
  const clean = required.every((r) => {
    const c = cleanChecks.find((x) => x.runId === r);
    return c !== undefined && isClean(c);
  });
  const recorded = { ...l, cleanChecks };
  const res = schedule(replace(book, clean ? finish(recorded, now) : recorded), now);
  return { ...res, released: clean };
}

/** Explicit human override (e.g. remote unreachable, run unknown): requires a console/web/pi-web-ui human trigger. */
export function overrideRelease(
  book: GpuLeaseBook,
  leaseId: string,
  input: { trigger: TriggerOrigin; by: string; reason: string; now: number },
): LeaseResult {
  assertHumanLocalTrigger(input.trigger);
  assertTime(input.now, 'now');
  const l = find(book, leaseId);
  if (l.state !== 'releasing') throw new LeaseError(`lease ${leaseId} is ${l.state}, expected releasing`);
  const override = { by: input.by, reason: input.reason, triggerId: input.trigger.id, at: input.now };
  return schedule(replace(book, finish({ ...l, override }, input.now)), input.now);
}
