import { deepFreeze, own, snapshotJson } from './immutable';
import type { Decision, DecisionKind, Trigger } from './model';

// Trigger intake, Thread pending batching and the Eval decision record (DESIGN.md §3.1, §3.4).

export class IntakeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntakeError';
  }
}

export interface Evaluation {
  /** Identity of this Eval run: a late result for an older run is rejected. */
  readonly id: string;
  readonly triggerIds: readonly string[];
  readonly startedAt: number;
  /** Policy version (hash) the Eval started under; recorded on its Decision. */
  readonly policyVersion: string;
}

export interface Thread {
  readonly threadKey: string;
  readonly sourceId: string;
  /** Ticket ids with strong ownership: they receive the Thread's Triggers. */
  readonly subscriptions: readonly string[];
  /** Ticket ids with read-only context: they may read the Thread but never own it. */
  readonly context: readonly string[];
  /** Trigger ids waiting for the next Eval batch. */
  readonly pending: readonly string[];
  /** Trigger ids owned by other Threads that list this one as related (read-only context, never queued). */
  readonly related: readonly string[];
  readonly evaluating: Evaluation | null;
  /** Number of Evals that timed out or came back `unavailable` and were re-queued. */
  readonly expiredCount: number;
  readonly updatedAt: number;
}

export interface IntakeState {
  readonly triggers: Readonly<Record<string, Trigger>>;
  /** `(source_id, external_id)` -> trigger id. */
  readonly keys: Readonly<Record<string, string>>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly decisions: readonly Decision[];
  /** Ids of Evals that were invalidated; they can never complete or be reused. */
  readonly retiredEvals: readonly string[];
}

export const emptyIntake = (): IntakeState => ({ triggers: {}, keys: {}, threads: {}, decisions: [], retiredEvals: [] });

const dedupKey = (sourceId: string, externalId: string): string => JSON.stringify([sourceId, externalId]);

const THREAD_KEY = /^([^:\s]+):(\S.*)$/;

/** Canonical thread key `<source>:<id>`; returns the source part. */
export function threadKeySource(key: string): string {
  const m = typeof key === 'string' ? THREAD_KEY.exec(key) : null;
  if (!m) throw new IntakeError(`invalid thread key ${JSON.stringify(key)}: expected "<source>:<id>"`);
  return m[1]!;
}

const requireString = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new IntakeError(`${what} must be a non-empty string`);
  return v;
};

function getThread(state: IntakeState, key: string, now: number): Thread {
  return (
    own(state.threads, key) ?? {
      threadKey: key,
      sourceId: threadKeySource(key),
      subscriptions: [],
      context: [],
      pending: [],
      related: [],
      evaluating: null,
      expiredCount: 0,
      updatedAt: now,
    }
  );
}

const putThread = (state: IntakeState, thread: Thread): IntakeState => ({
  ...state,
  threads: Object.freeze({ ...state.threads, [thread.threadKey]: deepFreeze(thread) }),
});

export interface TriggerInput {
  sourceId: string;
  externalId: string;
  primaryThread: string;
  /** Other Threads that get this Trigger as read-only context. */
  relatedThreads?: readonly string[];
  human: boolean;
  actor: string;
  payload: unknown;
}

export interface IngestResult {
  state: IntakeState;
  trigger: Trigger;
  /** True when `(sourceId, externalId)` was already known: nothing changed. */
  duplicate: boolean;
}

/**
 * Idempotent on `(sourceId, externalId)`. A new Trigger is stored once (canonical copy, payload
 * snapshotted) and joins its primary Thread's pending batch; related Threads only get a context reference.
 */
export function ingest(state: IntakeState, input: TriggerInput, id: string, now: number): IngestResult {
  // Dedup identity first: a replay of a known event returns the canonical Trigger whatever else it omits.
  const sourceId = requireString(input.sourceId, 'sourceId');
  const externalId = requireString(input.externalId, 'externalId');
  const key = dedupKey(sourceId, externalId);
  const existingId = own(state.keys, key);
  if (existingId !== undefined) return { state, trigger: state.triggers[existingId]!, duplicate: true };

  // Everything else is validated only for a new event.
  requireString(id, 'trigger id');
  requireString(input.actor, 'actor');
  if (typeof input.human !== 'boolean') throw new IntakeError('human must be a boolean');
  if (threadKeySource(input.primaryThread) !== sourceId) {
    throw new IntakeError(`primary thread ${input.primaryThread} does not belong to source ${sourceId}`);
  }
  const related = [...new Set(input.relatedThreads ?? [])].filter((k) => k !== input.primaryThread);
  related.forEach(threadKeySource);

  if (own(state.triggers, id)) throw new IntakeError(`trigger id ${id} is already used by another trigger`);

  // finite, acyclic JSON only: what is stored is exactly what a database round trip returns
  const trigger: Trigger = snapshotJson(
    {
      id,
      sourceId,
      externalId,
      primaryThread: input.primaryThread,
      relatedThreads: related,
      human: input.human,
      actor: input.actor,
      createdAt: now,
      payload: input.payload,
    },
    (m) => new IntakeError(`trigger ${externalId}: ${m}`),
  );
  let next: IntakeState = {
    ...state,
    triggers: Object.freeze({ ...state.triggers, [id]: trigger }),
    keys: Object.freeze({ ...state.keys, [key]: id }),
  };
  const primary = getThread(next, input.primaryThread, now);
  next = putThread(next, { ...primary, pending: [...primary.pending, id], updatedAt: now });
  for (const rk of related) {
    const t = getThread(next, rk, now);
    next = putThread(next, { ...t, related: [...t.related, id], updatedAt: now });
  }
  return { state: Object.freeze(next), trigger, duplicate: false };
}

/** Strong ownership (`owner`) or read-only context (`context`). Ownership wins; context never downgrades an owner. */
export function followThread(
  state: IntakeState,
  threadKey: string,
  ticketId: string,
  mode: 'owner' | 'context',
  now: number,
): IntakeState {
  requireString(ticketId, 'ticketId');
  const t = getThread(state, threadKey, now);
  if (mode === 'owner') {
    return putThread(state, {
      ...t,
      subscriptions: t.subscriptions.includes(ticketId) ? t.subscriptions : [...t.subscriptions, ticketId],
      context: t.context.filter((c) => c !== ticketId),
      updatedAt: now,
    });
  }
  if (t.subscriptions.includes(ticketId) || t.context.includes(ticketId)) return state;
  return putThread(state, { ...t, context: [...t.context, ticketId], updatedAt: now });
}

/**
 * Who sees a Trigger. `owners` act on it (primary Thread subscriptions). `context` only read it:
 * the primary Thread's context tickets plus everyone attached to a related Thread, minus the owners.
 */
export function fanout(state: IntakeState, triggerId: string): { owners: string[]; context: string[] } {
  const trigger = own(state.triggers, triggerId);
  if (!trigger) throw new IntakeError(`trigger ${triggerId} not found`);
  const primary = own(state.threads, trigger.primaryThread);
  const owners = [...(primary?.subscriptions ?? [])];
  const context = new Set<string>(primary?.context ?? []);
  for (const rk of trigger.relatedThreads) {
    const t = own(state.threads, rk);
    for (const id of [...(t?.subscriptions ?? []), ...(t?.context ?? [])]) context.add(id);
  }
  return { owners, context: [...context].filter((id) => !owners.includes(id)) };
}

/** Serial Eval per Thread: moves the whole pending batch into `evaluating`. Null when busy or empty. */
export function startEval(
  state: IntakeState,
  threadKey: string,
  evalId: string,
  policyVersion: string,
  now: number,
): { state: IntakeState; batch: Trigger[]; evaluation: Evaluation } | null {
  const thread = own(state.threads, threadKey);
  if (!thread || thread.evaluating || thread.pending.length === 0) return null;
  requireString(evalId, 'evalId');
  const used =
    state.retiredEvals.includes(evalId) ||
    state.decisions.some((d) => d.evalId === evalId) ||
    Object.values(state.threads).some((t) => t.evaluating?.id === evalId);
  if (used) throw new IntakeError(`eval id ${evalId} was already used`);
  const evaluation: Evaluation = { id: evalId, triggerIds: thread.pending, startedAt: now, policyVersion };
  return {
    state: putThread(state, { ...thread, pending: [], evaluating: evaluation, updatedAt: now }),
    batch: evaluation.triggerIds.map((tid) => state.triggers[tid]!),
    evaluation,
  };
}

export interface FinishEvalInput {
  threadKey: string;
  /** Must be the id of the Thread's current Eval. */
  evalId: string;
  kind: DecisionKind;
  decisionId: string;
  reason: unknown;
  /** Required for `accept` and `attach`: the Ticket that takes ownership of the Thread. */
  ticketId?: string;
  now: number;
}

/**
 * Records the Decision for the evaluating batch (stamped with the Eval's starting policy version).
 * accept/attach subscribe the ticket; stop/ignore just consume the batch;
 * unavailable puts the batch back in front of the pending queue for a later retry.
 * A result for any Eval other than the current one is rejected.
 */
export function finishEval(state: IntakeState, input: FinishEvalInput): { state: IntakeState; decision: Decision } {
  const thread = own(state.threads, input.threadKey);
  const evaluation = thread?.evaluating;
  if (!thread || !evaluation) throw new IntakeError(`thread ${input.threadKey} has no evaluation in progress`);
  if (evaluation.id !== input.evalId) {
    throw new IntakeError(`eval ${input.evalId} is not the current evaluation of ${input.threadKey} (${evaluation.id})`);
  }
  requireString(input.decisionId, 'decisionId');
  if (state.decisions.some((d) => d.id === input.decisionId)) throw new IntakeError(`decision ${input.decisionId} exists`);
  if ((input.kind === 'accept' || input.kind === 'attach') && !input.ticketId) {
    throw new IntakeError(`decision "${input.kind}" needs a ticketId`);
  }
  const decision: Decision = snapshotJson(
    {
      id: input.decisionId,
      threadKey: input.threadKey,
      evalId: evaluation.id,
      kind: input.kind,
      triggerIds: [...evaluation.triggerIds],
      policyVersion: evaluation.policyVersion,
      reason: input.reason === undefined ? null : input.reason,
      dismissed: false,
      createdAt: input.now,
    },
    (m) => new IntakeError(`decision ${input.decisionId}: ${m}`),
  );
  let next: IntakeState = { ...state, decisions: Object.freeze([...state.decisions, decision]) };
  if (input.kind === 'unavailable') {
    next = putThread(next, {
      ...thread,
      evaluating: null,
      pending: [...evaluation.triggerIds, ...thread.pending],
      expiredCount: thread.expiredCount + 1,
      updatedAt: input.now,
    });
  } else {
    next = putThread(next, { ...thread, evaluating: null, updatedAt: input.now });
    if (input.kind === 'accept' || input.kind === 'attach') {
      next = followThread(next, input.threadKey, input.ticketId!, 'owner', input.now);
    }
  }
  return { state: Object.freeze(next), decision };
}

/**
 * Invalidate the current Eval (timeout or policy revision): the batch returns to the front of the
 * pending queue and the Eval id is retired, so its late result can never decide a newer batch.
 */
export function invalidateEval(
  state: IntakeState,
  threadKey: string,
  evalId: string,
  reason: 'timeout' | 'policy_changed',
  now: number,
): IntakeState {
  const thread = own(state.threads, threadKey);
  if (!thread?.evaluating || thread.evaluating.id !== evalId) {
    throw new IntakeError(`eval ${evalId} is not the current evaluation of ${threadKey}`);
  }
  const next = putThread(state, {
    ...thread,
    evaluating: null,
    pending: [...thread.evaluating.triggerIds, ...thread.pending],
    expiredCount: thread.expiredCount + (reason === 'timeout' ? 1 : 0),
    updatedAt: now,
  });
  return Object.freeze({ ...next, retiredEvals: Object.freeze([...next.retiredEvals, evalId]) });
}

/** In-flight Evals that started under another policy version than `policyVersion`. */
export function staleEvals(state: IntakeState, policyVersion: string): Array<{ threadKey: string; evalId: string }> {
  return Object.values(state.threads)
    .filter((t) => t.evaluating && t.evaluating.policyVersion !== policyVersion)
    .map((t) => ({ threadKey: t.threadKey, evalId: t.evaluating!.id }));
}
