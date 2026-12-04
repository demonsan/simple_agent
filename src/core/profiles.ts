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
  .strict();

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
  if (!PROFILE_ID.test(input.id)) throw new ProfileError('invalid', `invalid profile id "${input.id}"`);
  const parsed = WorkerProfileDocSchema.safeParse(input.doc);
  if (!parsed.success) {
    throw new ProfileError('invalid', `invalid profile doc: ${parsed.error.issues.map(formatIssue).join('; ')}`);
  }
  const history = own(reg, input.id);
  const latest = history?.at(-1);
  if (latest) {
    if (input.baseRevision !== latest.revision) {
      throw new ProfileError(
        'conflict',
        `profile ${input.id} is at revision ${latest.revision}, base_revision was ${input.baseRevision ?? 'missing'}`,
      );
    }
  } else if (input.baseRevision !== undefined) {
    throw new ProfileError('conflict', `profile ${input.id} does not exist; omit base_revision to create it`);
  }
  // `parsed.data` is zod's fresh copy (detached from the caller's object); freeze it all the way down.
  const revision: WorkerProfileRevision = deepFreeze({
    id: input.id,
    revision: (latest?.revision ?? 0) + 1,
    doc: parsed.data,
    origin: input.trigger.sourceId,
    changedBy: input.changedBy,
    triggerId: input.trigger.id,
    createdAt: input.now,
  });
  return { registry: deepFreeze({ ...reg, [input.id]: [...(history ?? []), revision] }), revision };
}

function formatIssue(i: z.core.$ZodIssue): string {
  const path = i.path.join('.');
  return path ? `${path}: ${i.message}` : i.message;
}
