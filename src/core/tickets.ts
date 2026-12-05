import type { CampaignBook } from './campaigns';
import { deepFreeze, own } from './immutable';
import type { Assignment, Attention, EndedKind, Mandate, Ticket } from './model';
import { DEFAULT_PROFILE_ID, getProfile, type ProfileRegistry } from './profiles';

export class TicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TicketError';
  }
}

export interface AcceptTicketInput {
  id: string;
  title: string;
  shortName: string;
  decisionId: string;
  mandate: Mandate;
  /** Defaults to `default`. The profile's current revision is locked into the ticket. */
  workerProfileId?: string;
  campaignId?: string | null;
  repos?: readonly string[];
  now: number;
}

export interface MandateInput {
  policyVersion: string;
  strength: 'explicit' | 'inferred';
  repos?: readonly string[];
  pathScopes?: readonly string[];
  allowedActions?: readonly string[];
  stopConditions?: readonly string[];
  /** Repos whose name a human wrote in the request that created the ticket (what opens a `mandate_only` repo). */
  humanNamedRepos?: readonly string[];
}

/** Detached, deeply frozen Mandate. */
export function createMandate(m: MandateInput): Mandate {
  return deepFreeze({
    policyVersion: m.policyVersion,
    strength: m.strength,
    repos: [...(m.repos ?? [])],
    pathScopes: [...(m.pathScopes ?? [])],
    allowedActions: [...(m.allowedActions ?? [])],
    stopConditions: [...(m.stopConditions ?? [])],
    ...(m.humanNamedRepos !== undefined ? { humanNamedRepos: [...m.humanNamedRepos] } : {}),
  });
}

/**
 * `accept`: create a Ticket with an immutable Mandate (re-snapshotted here, so later changes to the
 * caller's object cannot widen it) and the profile revision locked at this moment.
 */
export function acceptTicket(profiles: ProfileRegistry, input: AcceptTicketInput, campaigns?: CampaignBook): Ticket {
  const profile = getProfile(profiles, input.workerProfileId ?? DEFAULT_PROFILE_ID);
  const campaignId = input.campaignId ?? null;
  if (campaignId !== null && !(campaigns && own(campaigns, campaignId))) {
    throw new TicketError(`campaign ${campaignId} not found`);
  }
  const mandate = createMandate(input.mandate);
  return deepFreeze({
    id: input.id,
    campaignId,
    title: input.title,
    shortName: input.shortName,
    workerProfileId: profile.id,
    workerProfileRevision: profile.revision,
    repos: [...(input.repos ?? mandate.repos)],
    decisionId: input.decisionId,
    mandate,
    attention: null,
    ended: null,
    assignments: [],
    createdAt: input.now,
    updatedAt: input.now,
  });
}

const assertOpen = (t: Ticket): void => {
  if (t.ended) throw new TicketError(`ticket ${t.id} already ended (${t.ended.kind})`);
};

const update = (t: Ticket, patch: Partial<Ticket>, now: number): Ticket => deepFreeze({ ...t, ...patch, updatedAt: now });

/** Worker raised a structured `human_action`. */
export function setAttention(t: Ticket, question: string, now: number): Ticket {
  assertOpen(t);
  if (t.attention) throw new TicketError(`ticket ${t.id} already has an open attention`);
  if (!question.trim()) throw new TicketError('attention question must not be empty');
  const attention: Attention = { question, raisedAt: now };
  return update(t, { attention }, now);
}

export function clearAttention(t: Ticket, now: number): Ticket {
  if (!t.attention) throw new TicketError(`ticket ${t.id} has no attention to clear`);
  return update(t, { attention: null }, now);
}

/**
 * Ends the ticket. A `pending` assignment never started a Worker, so it is cancelled here;
 * a `running` one stays so that its teardown can still be recorded via `endAssignment`.
 */
export function endTicket(t: Ticket, kind: EndedKind, now: number, reason?: string): Ticket {
  assertOpen(t);
  const assignments = t.assignments.map((a): Assignment =>
    a.state === 'pending' ? { ...a, state: 'ended', endedAt: now, endReason: 'ticket ended' } : a,
  );
  return update(t, { ended: { kind, at: now, ...(reason ? { reason } : {}) }, assignments }, now);
}

export const currentAssignment = (t: Ticket): Assignment | undefined => t.assignments.at(-1);

/** Assignment lifecycle: pending -> running -> ended. A new one needs the previous one ended. */
export function newAssignment(t: Ticket, id: string, now: number): Ticket {
  assertOpen(t);
  if (t.assignments.some((a) => a.id === id)) throw new TicketError(`ticket ${t.id}: assignment ${id} exists`);
  const cur = currentAssignment(t);
  if (cur && cur.state !== 'ended') throw new TicketError(`ticket ${t.id} has a live assignment (${cur.state})`);
  return update(t, { assignments: [...t.assignments, { id, state: 'pending', createdAt: now }] }, now);
}

/** Only on an open ticket, and only for the current assignment (`assignmentId` must match). */
export function startAssignment(t: Ticket, assignmentId: string, now: number): Ticket {
  assertOpen(t);
  return updateCurrent(t, assignmentId, 'pending', now, (a) => ({ ...a, state: 'running', startedAt: now }));
}

/** Allowed on an ended ticket so the teardown of its running assignment can be recorded. */
export function endAssignment(t: Ticket, assignmentId: string, now: number, reason: string): Ticket {
  const cur = currentAssignment(t);
  if (!cur || cur.state === 'ended') throw new TicketError(`ticket ${t.id} has no live assignment`);
  return updateCurrent(t, assignmentId, cur.state, now, (a) => ({ ...a, state: 'ended', endedAt: now, endReason: reason }));
}

function updateCurrent(
  t: Ticket,
  assignmentId: string,
  from: Assignment['state'],
  now: number,
  f: (a: Assignment) => Assignment,
): Ticket {
  const cur = currentAssignment(t);
  if (!cur || cur.id !== assignmentId) {
    throw new TicketError(`ticket ${t.id}: assignment ${assignmentId} is not the current one (${cur?.id ?? 'none'})`);
  }
  if (cur.state !== from) throw new TicketError(`ticket ${t.id}: assignment is ${cur.state}, expected ${from}`);
  return update(t, { assignments: [...t.assignments.slice(0, -1), f(cur)] }, now);
}
