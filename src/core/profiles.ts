import { z } from 'zod';
import { deepFreeze, own, type DeepReadonly } from './immutable';
import { assertHumanLocalTrigger, type HumanSource, type TriggerOrigin } from './origin';

/** Worker `sa_*` tools (DESIGN.md §4.3 Worker table). Router-only tools are not allowed in a profile. */
export const WORKER_TOOL_NAMES = [
  'sa_read',
  'sa_ack',
  'sa_handback',
  'sa_report',
  'sa_pr_link',
  'sa_gpu_acquire',
  'sa_gpu_release',
  'sa_job_submit',
  'sa_job_status',
  'sa_metric_record',
  'sa_thread_follow',
] as const;

export const DEFAULT_PROFILE_ID = 'default';

/** Exactly the five content kinds of §3.5.2; `.strict()` rejects permission fields and extension paths. */
export const WorkerProfileDocSchema = z
  .object({
    description: z.string(),
    charter: z.string(),
    model: z.string().min(1).optional(),
    thinking: z.string().min(1).optional(),
    skills: z.array(z.string().min(1)).optional(),
    defaultRepos: z.array(z.string().min(1)).optional(),
    tools: z.array(z.enum(WORKER_TOOL_NAMES)).optional(),
  })
  .strict()
  // `sa_report` is the Worker's only way to reach a person: a subset without it would strand the Worker, so it is
  // mandatory in an explicit subset (the daemon enforces exactly the listed tools, nothing is added silently).
  .refine((d) => d.tools === undefined || d.tools.includes('sa_report'), {
    message: "tools must include sa_report (the Worker's only channel to a person)",
    path: ['tools'],
  });

export type WorkerProfileDoc = DeepReadonly<z.infer<typeof WorkerProfileDocSchema>>;

/** Deeply frozen: a locked revision cannot change in place (tools/skills/defaultRepos included). */
export interface WorkerProfileRevision {
  readonly id: string;
  readonly revision: number;
  readonly doc: WorkerProfileDoc;
  readonly origin: 'bootstrap' | HumanSource;
  readonly changedBy: string;
  readonly triggerId: string | null;
  readonly createdAt: number;
}

/** Immutable revision history per profile id (oldest first). */
export type ProfileRegistry = Readonly<Record<string, readonly WorkerProfileRevision[]>>;

export class ProfileError extends Error {
  constructor(
    readonly code: 'invalid' | 'conflict' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ProfileError';
  }
}

const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Ids that are routes of the people API (`workers/proposals`). */
const RESERVED_PROFILE_IDS: ReadonlySet<string> = new Set(['proposals']);

/** First-start registry: only `default` revision 1. */
export function seedProfiles(now: number): ProfileRegistry {
  return deepFreeze({
    [DEFAULT_PROFILE_ID]: [
      {
        id: DEFAULT_PROFILE_ID,
        revision: 1,
        doc: { description: 'General-purpose direction SuperAgent', charter: '' },
        origin: 'bootstrap' as const,
        changedBy: 'system',
        triggerId: null,
        createdAt: now,
      },
    ],
  });
}

export function getProfile(reg: ProfileRegistry, id: string, revision?: number): WorkerProfileRevision {
  const history = own(reg, id);
  const found = revision === undefined ? history?.at(-1) : history?.find((r) => r.revision === revision);
  if (!found) throw new ProfileError('not_found', `worker profile ${id}${revision ? `@${revision}` : ''} not found`);
  return found;
}

export interface UpsertProfileInput {
  id: string;
  /** Required when revising an existing profile; must be omitted when creating. */
  baseRevision?: number;
  doc: unknown;
  trigger: TriggerOrigin;
  changedBy: string;
  now: number;
}

/** Create or revise a profile. Human-origin gate, schema/tool validation, optimistic lock; no policy approval. */
export function upsertProfile(
  reg: ProfileRegistry,
  input: UpsertProfileInput,
): { registry: ProfileRegistry; revision: WorkerProfileRevision } {
  assertHumanLocalTrigger(input.trigger);
  const { doc, history, latest } = checkProfileChange(reg, input.id, input.baseRevision, input.doc);
  // `doc` is zod's fresh copy (detached from the caller's object); freeze it all the way down.
  const revision: WorkerProfileRevision = deepFreeze({
    id: input.id,
    revision: (latest?.revision ?? 0) + 1,
    doc,
    origin: input.trigger.sourceId,
    changedBy: input.changedBy,
    triggerId: input.trigger.id,
    createdAt: input.now,
  });
  return { registry: deepFreeze({ ...reg, [input.id]: [...(history ?? []), revision] }), revision };
}

/** Id, schema and optimistic-lock validation shared by direct edits, proposals and approvals. */
function checkProfileChange(reg: ProfileRegistry, id: string, baseRevision: number | undefined, rawDoc: unknown) {
  if (!PROFILE_ID.test(id) || RESERVED_PROFILE_IDS.has(id)) throw new ProfileError('invalid', `invalid profile id "${id}"`);
  const parsed = WorkerProfileDocSchema.safeParse(rawDoc);
  if (!parsed.success) {
    throw new ProfileError('invalid', `invalid profile doc: ${parsed.error.issues.map(formatIssue).join('; ')}`);
  }
  const history = own(reg, id);
  const latest = history?.at(-1);
  if (latest) {
    if (baseRevision !== latest.revision) {
      throw new ProfileError(
        'conflict',
        `profile ${id} is at revision ${latest.revision}, base_revision was ${baseRevision ?? 'missing'}`,
      );
    }
  } else if (baseRevision !== undefined) {
    throw new ProfileError('conflict', `profile ${id} does not exist; omit base_revision to create it`);
  }
  return { doc: parsed.data, history, latest };
}

// ---------- proposals: the Router may only PROPOSE a profile change; a person approves it out-of-band ----------

export type ProfileProposalState = 'pending' | 'approved' | 'rejected' | 'superseded';

export interface ProfileProposal {
  readonly id: string;
  readonly profileId: string;
  /** Revision the proposal was made against (`null`: the profile did not exist). */
  readonly baseRevision: number | null;
  readonly doc: WorkerProfileDoc;
  /** The human trigger the Router cited: the request the person actually made. */
  readonly triggerId: string;
  /** What that human wrote (audit: the approver sees what the proposal is bound to). */
  readonly requestText: string;
  readonly state: ProfileProposalState;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface ProposeProfileInput {
  id: string;
  profileId: string;
  baseRevision?: number;
  doc: unknown;
  trigger: TriggerOrigin;
  requestText: string;
  now: number;
}

/** Origin gate + validation + optimistic lock now; nothing becomes effective. */
export function proposeProfile(
  reg: ProfileRegistry,
  proposals: readonly ProfileProposal[],
  input: ProposeProfileInput,
): { proposals: readonly ProfileProposal[]; proposal: ProfileProposal } {
  assertHumanLocalTrigger(input.trigger);
  if (proposals.some((p) => p.id === input.id)) throw new ProfileError('conflict', `proposal ${input.id} exists`);
  const { doc, latest } = checkProfileChange(reg, input.profileId, input.baseRevision, input.doc);
  const proposal: ProfileProposal = deepFreeze({
    id: input.id,
    profileId: input.profileId,
    baseRevision: latest?.revision ?? null,
    doc,
    triggerId: input.trigger.id,
    requestText: input.requestText.slice(0, 500),
    state: 'pending' as const,
    createdAt: input.now,
  });
  return { proposals: deepFreeze([...proposals, proposal]), proposal };
}

function findPendingProfileProposal(proposals: readonly ProfileProposal[], id: string): ProfileProposal {
  const p = proposals.find((x) => x.id === id);
  if (!p) throw new ProfileError('not_found', `profile proposal ${id} not found`);
  if (p.state !== 'pending') throw new ProfileError('conflict', `profile proposal ${id} is ${p.state}`);
  return p;
}

const resolveProfileProposal = (
  proposals: readonly ProfileProposal[],
  id: string,
  state: ProfileProposalState,
  now: number,
): readonly ProfileProposal[] => deepFreeze(proposals.map((p) => (p.id === id ? { ...p, state, resolvedAt: now } : p)));

/**
 * The person approves (out-of-band): the stored document becomes a new revision, but only if the profile is
 * still at the revision the proposal was made against.
 */
export function approveProfileProposal(
  reg: ProfileRegistry,
  proposals: readonly ProfileProposal[],
  id: string,
  input: { origin: HumanSource; changedBy: string; now: number },
): { registry: ProfileRegistry; proposals: readonly ProfileProposal[]; revision: WorkerProfileRevision } {
  const p = findPendingProfileProposal(proposals, id);
  const latest = own(reg, p.profileId)?.at(-1);
  if ((latest?.revision ?? null) !== p.baseRevision) {
    throw new ProfileError(
      'conflict',
      `profile ${p.profileId} is at revision ${latest?.revision ?? 'none'}, the proposal was made against ${p.baseRevision ?? 'none'}`,
    );
  }
  const res = upsertProfile(reg, {
    id: p.profileId,
    ...(p.baseRevision !== null ? { baseRevision: p.baseRevision } : {}),
    doc: p.doc,
    trigger: { id: p.triggerId, sourceId: input.origin, human: true },
    changedBy: input.changedBy,
    now: input.now,
  });
  return { registry: res.registry, proposals: resolveProfileProposal(proposals, id, 'approved', input.now), revision: res.revision };
}

export function rejectProfileProposal(proposals: readonly ProfileProposal[], id: string, now: number): readonly ProfileProposal[] {
  findPendingProfileProposal(proposals, id);
  return resolveProfileProposal(proposals, id, 'rejected', now);
}

/** After a revision of a profile was created by any path, every pending proposal made against an older one is stale. */
export function supersedeStaleProfileProposals(
  reg: ProfileRegistry,
  proposals: readonly ProfileProposal[],
  now: number,
): readonly ProfileProposal[] {
  let changed = false;
  const next = proposals.map((p) => {
    if (p.state !== 'pending') return p;
    if ((own(reg, p.profileId)?.at(-1)?.revision ?? null) === p.baseRevision) return p;
    changed = true;
    return { ...p, state: 'superseded' as const, resolvedAt: now };
  });
  return changed ? deepFreeze(next) : proposals;
}

function formatIssue(i: z.core.$ZodIssue): string {
  const path = i.path.join('.');
  return path ? `${path}: ${i.message}` : i.message;
}
