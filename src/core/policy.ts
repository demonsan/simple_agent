import { z } from 'zod';
import { deepFreeze, snapshotJson, type DeepReadonly } from './immutable';
import { invalidateEval, staleEvals, type IntakeState } from './intake';
import { assertHumanLocalTrigger, type TriggerOrigin } from './origin';

// Versioned Policy, code-classified proposals and the approval gate (DESIGN.md §3.3, §5).
// Every revision and proposal is a detached, deeply frozen snapshot: the effective policy and its
// history cannot change in place, and approval applies exactly the target document that was reviewed.

const PolicyContentSchema = z
  .object({
    /** Global scheduling switch (§7.2). `true` is the emergency pause. */
    paused: z.boolean(),
    autonomy: z
      .object({
        autoCodeInWorktree: z.boolean(),
        autoRunLeasedGpuJobs: z.boolean(),
        autoPushOwnPrBranch: z.boolean(),
        autoFixRoutineCiAndReview: z.boolean(),
        requireHumanApproval: z.array(z.string()),
      })
      .strict(),
    repoRules: z.record(
      z.string(),
      z
        .object({
          defaultAccess: z.enum(['read_only', 'worktree_branch_pr', 'mandate_only']),
          protectedPaths: z.array(z.string()).optional(),
          maxPrLines: z.number().int().positive().optional(),
        })
        .strict(),
    ),
    limits: z
      .object({
        maxActiveTurns: z.number().int().positive(),
        maxWarmWorkers: z.number().int().positive(),
        maxSubagentDepth: z.number().int().positive(),
        evalTimeoutMs: z.number().int().positive(),
        workerColdStartTimeoutMs: z.number().int().positive(),
        jobDefaultTimeoutSec: z.number().int().positive(),
      })
      .strict(),
    rules: z.array(
      z.object({ id: z.string(), name: z.string(), enabled: z.boolean(), instruction: z.string() }).strict(),
    ),
  })
  .strict();

export type PolicyContent = DeepReadonly<z.infer<typeof PolicyContentSchema>>;
export type PolicyOrigin = 'bootstrap' | 'cli' | 'web' | 'conversation';

export type PolicyDocument = PolicyContent & {
  readonly revision: number;
  readonly versionHash: string;
  readonly origin: PolicyOrigin;
  readonly changedBy: string;
  readonly changeReason: string;
  readonly createdAt: number;
};

export type Classification = 'widen' | 'tighten' | 'neutral';
export type ProposalState = 'pending' | 'approved' | 'rejected' | 'superseded';

export interface PolicyProposal {
  readonly id: string;
  readonly baseRevision: number;
  readonly classification: Classification;
  /** The caller's merge patch, kept as an audit snapshot only. */
  readonly patch: unknown;
  /** The validated document the human reviews; approval applies exactly this. */
  readonly target: PolicyContent;
  /** Digest of `target`: the human approves (baseRevision, targetDigest). */
  readonly targetDigest: string;
  readonly diffSummary: string;
  readonly reason: string;
  readonly triggerId: string;
  readonly state: ProposalState;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface PolicyState {
  readonly revisions: readonly PolicyDocument[];
  readonly proposals: readonly PolicyProposal[];
}

export class PolicyError extends Error {
  constructor(
    readonly code: 'invalid' | 'conflict' | 'not_found' | 'not_pending',
    message: string,
  ) {
    super(message);
    this.name = 'PolicyError';
  }
}

// ---------- pure helpers ----------

/** RFC 7396 JSON merge patch: objects merge recursively, `null` deletes a key, arrays replace. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return patch;
  const base =
    typeof target === 'object' && target !== null && !Array.isArray(target)
      ? { ...(target as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete base[k];
    else base[k] = mergePatch(base[k], v);
  }
  return base;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** FNV-1a 64-bit over canonical JSON: a pure, dependency-free content identifier (not a security hash). */
export function hashPolicyContent(content: PolicyContent): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of canonical(content)) {
    h = BigInt.asUintN(64, (h ^ BigInt(ch.codePointAt(0)!)) * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, '0');
}

export function contentOf(doc: PolicyContent): PolicyContent {
  return {
    paused: doc.paused,
    autonomy: doc.autonomy,
    repoRules: doc.repoRules,
    limits: doc.limits,
    rules: doc.rules,
  };
}

/** Validates and returns a fresh, deeply frozen copy (zod builds new objects/arrays). */
function parseContent(value: unknown): PolicyContent {
  const parsed = PolicyContentSchema.safeParse(value);
  if (!parsed.success) {
    throw new PolicyError(
      'invalid',
      `invalid policy: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return deepFreeze(parsed.data);
}

/** DESIGN.md §5.1 defaults (frozen: callers cannot edit the shared defaults). */
export const DEFAULT_POLICY_CONTENT: PolicyContent = parseContent({
  paused: false,
  autonomy: {
    autoCodeInWorktree: true,
    autoRunLeasedGpuJobs: true,
    autoPushOwnPrBranch: true,
    autoFixRoutineCiAndReview: true,
    requireHumanApproval: ['merge_pr', 'edit_atom_core_outside_mandate', 'allocate_new_gpu_node'],
  },
  repoRules: {
    'ROCm/ATOM': { defaultAccess: 'worktree_branch_pr' },
    'coderfeli/plugin_poc': { defaultAccess: 'worktree_branch_pr' },
  },
  limits: {
    maxActiveTurns: 4,
    maxWarmWorkers: 6,
    maxSubagentDepth: 2,
    evalTimeoutMs: 120_000,
    workerColdStartTimeoutMs: 60_000,
    jobDefaultTimeoutSec: 4200,
  },
  rules: [],
});

function makeDocument(
  content: PolicyContent,
  revision: number,
  meta: { origin: PolicyOrigin; changedBy: string; changeReason: string; now: number },
): PolicyDocument {
  const detached = parseContent(content); // fresh copy: shares nothing with the source revision/proposal
  return deepFreeze({
    ...detached,
    revision,
    versionHash: hashPolicyContent(detached),
    origin: meta.origin,
    changedBy: meta.changedBy,
    changeReason: meta.changeReason,
    createdAt: meta.now,
  });
}

export function bootstrapPolicy(now: number): PolicyState {
  return deepFreeze({
    revisions: [
      makeDocument(DEFAULT_POLICY_CONTENT, 1, {
        origin: 'bootstrap',
        changedBy: 'system',
        changeReason: 'bootstrap defaults (DESIGN.md §5.1)',
        now,
      }),
    ],
    proposals: [],
  });
}

export const currentPolicy = (s: PolicyState): PolicyDocument => s.revisions.at(-1)!;

// ---------- classification ----------

const AUTONOMY_FLAGS = [
  'autoCodeInWorktree',
  'autoRunLeasedGpuJobs',
  'autoPushOwnPrBranch',
  'autoFixRoutineCiAndReview',
] as const;
/** Higher value = more capacity, authority or patience. Every numeric limit counts: a longer timeout is a widening too. */
const LIMIT_KEYS = [
  'maxActiveTurns',
  'maxWarmWorkers',
  'maxSubagentDepth',
  'evalTimeoutMs',
  'workerColdStartTimeoutMs',
  'jobDefaultTimeoutSec',
] as const;
const ACCESS_RANK = { read_only: 0, mandate_only: 1, worktree_branch_pr: 2 } as const;

type RepoRule = PolicyContent['repoRules'][string];
const normRule = (r: RepoRule | undefined) => ({
  rank: r ? ACCESS_RANK[r.defaultAccess] : 0,
  protectedPaths: new Set(r?.protectedPaths ?? []),
  maxPrLines: r?.maxPrLines ?? Number.POSITIVE_INFINITY,
});

/**
 * Deterministic classification of `current -> next`.
 * widen if anything grants more authority; else tighten if anything removes authority; else neutral.
 * Free-text `rules` cannot be judged by code, so any change to them counts as widen.
 */
export function classifyChange(current: PolicyContent, next: PolicyContent): Classification {
  let widen = false;
  let tighten = false;
  const cmp = (from: number, to: number): void => {
    if (to > from) widen = true;
    else if (to < from) tighten = true;
  };

  // paused: false -> true tightens (emergency pause); true -> false widens.
  if (current.paused !== next.paused) {
    if (next.paused) tighten = true;
    else widen = true;
  }

  for (const flag of AUTONOMY_FLAGS) cmp(Number(current.autonomy[flag]), Number(next.autonomy[flag]));

  const before = new Set(current.autonomy.requireHumanApproval);
  const after = new Set(next.autonomy.requireHumanApproval);
  if ([...before].some((a) => !after.has(a))) widen = true;
  if ([...after].some((a) => !before.has(a))) tighten = true;

  for (const key of LIMIT_KEYS) cmp(current.limits[key], next.limits[key]);

  for (const repo of new Set([...Object.keys(current.repoRules), ...Object.keys(next.repoRules)])) {
    const a = normRule(Object.hasOwn(current.repoRules, repo) ? current.repoRules[repo] : undefined);
    const b = normRule(Object.hasOwn(next.repoRules, repo) ? next.repoRules[repo] : undefined);
    cmp(a.rank, b.rank);
    if ([...a.protectedPaths].some((p) => !b.protectedPaths.has(p))) widen = true;
    if ([...b.protectedPaths].some((p) => !a.protectedPaths.has(p))) tighten = true;
    cmp(a.maxPrLines, b.maxPrLines); // a larger (or removed) cap widens
  }

  if (canonical(current.rules) !== canonical(next.rules)) widen = true;

  return widen ? 'widen' : tighten ? 'tighten' : 'neutral';
}

/** Human-readable list of changed leaf paths (`a.b: old -> new`). */
export function diffSummary(a: unknown, b: unknown): string {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, path: string): void => {
    const isObj = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    if (isObj(x) && isObj(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? `${path}.${k}` : k);
    } else if (canonical(x) !== canonical(y)) {
      out.push(`${path}: ${canonical(x ?? null)} -> ${canonical(y ?? null)}`);
    }
  };
  walk(a, b, '');
  return out.join('\n');
}

// ---------- state transitions ----------

function appendRevision(
  state: PolicyState,
  content: PolicyContent,
  meta: { origin: PolicyOrigin; changedBy: string; changeReason: string; now: number },
  resolvedProposalId?: string,
): { state: PolicyState; revision: PolicyDocument } {
  const revision = makeDocument(content, currentPolicy(state).revision + 1, meta);
  // Every pending proposal was based on an older revision: it can no longer be applied.
  const proposals = state.proposals.map((p) =>
    p.state === 'pending' && p.id !== resolvedProposalId
      ? deepFreeze({ ...p, state: 'superseded' as const, resolvedAt: meta.now })
      : p,
  );
  return {
    state: Object.freeze({ revisions: Object.freeze([...state.revisions, revision]), proposals: Object.freeze(proposals) }),
    revision,
  };
}

export interface ProposeInput {
  id: string;
  baseRevision: number;
  /** JSON merge patch over the policy content. */
  patch: unknown;
  reason: string;
  trigger: TriggerOrigin;
  changedBy: string;
  now: number;
}

/**
 * Origin gate -> optimistic lock -> code classification.
 * `tighten` (incl. pause) applies immediately; `widen` and `neutral` stay pending until approved out-of-band.
 */
export function proposePolicy(
  state: PolicyState,
  input: ProposeInput,
): { state: PolicyState; proposal: PolicyProposal; applied: PolicyDocument | null } {
  assertHumanLocalTrigger(input.trigger);
  const cur = currentPolicy(state);
  if (input.baseRevision !== cur.revision) {
    throw new PolicyError('conflict', `policy is at revision ${cur.revision}, base_revision was ${input.baseRevision}`);
  }
  if (state.proposals.some((p) => p.id === input.id)) throw new PolicyError('conflict', `proposal ${input.id} exists`);
  // Validate and detach the patch FIRST (cycles, holes, Map, NaN are domain errors, not a stack overflow in
  // mergePatch); the same snapshot is what gets merged and what is kept for audit.
  const patch = snapshotJson(input.patch, (m) => new PolicyError('invalid', `invalid patch: ${m}`));
  const target = parseContent(mergePatch(contentOf(cur), patch));
  const summary = diffSummary(contentOf(cur), target);
  if (!summary) throw new PolicyError('invalid', 'patch does not change the policy');
  const classification = classifyChange(contentOf(cur), target);
  const base: PolicyProposal = deepFreeze({
    id: input.id,
    baseRevision: cur.revision,
    classification,
    patch,
    target,
    targetDigest: hashPolicyContent(target),
    diffSummary: summary,
    reason: input.reason,
    triggerId: input.trigger.id,
    state: 'pending' as const,
    createdAt: input.now,
  });
  if (classification !== 'tighten') {
    return { state: Object.freeze({ ...state, proposals: Object.freeze([...state.proposals, base]) }), proposal: base, applied: null };
  }
  const proposal: PolicyProposal = deepFreeze({ ...base, state: 'approved' as const, resolvedAt: input.now });
  const { state: next, revision } = appendRevision(
    { ...state, proposals: [...state.proposals, proposal] },
    target,
    { origin: 'conversation', changedBy: input.changedBy, changeReason: input.reason, now: input.now },
    proposal.id,
  );
  return { state: next, proposal, applied: revision };
}

export interface ResolveInput {
  /** Out-of-band surface: CLI or web approval endpoint (never a model tool call). */
  origin: 'cli' | 'web';
  changedBy: string;
  now: number;
}

export interface ApproveInput extends ResolveInput {
  /** What the human reviewed: the revision the diff is against and the digest of the target document. */
  expectedBase: number;
  expectedDigest: string;
}

function findPending(state: PolicyState, id: string): PolicyProposal {
  const p = state.proposals.find((x) => x.id === id);
  if (!p) throw new PolicyError('not_found', `proposal ${id} not found`);
  if (p.state !== 'pending') throw new PolicyError('not_pending', `proposal ${id} is ${p.state}`);
  return p;
}

const resolveProposal = (state: PolicyState, id: string, to: 'approved' | 'rejected', now: number): PolicyProposal[] =>
  state.proposals.map((x) => (x.id === id ? deepFreeze({ ...x, state: to, resolvedAt: now }) : x));

/**
 * Explicit approval: the only path by which a `widen` (or `neutral`) proposal becomes effective.
 * Bound to what was reviewed: the base revision and the digest of the stored target document.
 */
export function approveProposal(
  state: PolicyState,
  id: string,
  input: ApproveInput,
): { state: PolicyState; revision: PolicyDocument } {
  const p = findPending(state, id);
  const cur = currentPolicy(state);
  if (p.baseRevision !== cur.revision || input.expectedBase !== p.baseRevision) {
    throw new PolicyError(
      'conflict',
      `proposal ${id} is based on revision ${p.baseRevision}, current is ${cur.revision}, approval was for ${input.expectedBase}`,
    );
  }
  if (input.expectedDigest !== p.targetDigest || hashPolicyContent(p.target) !== p.targetDigest) {
    throw new PolicyError('conflict', `proposal ${id}: approved digest does not match the reviewed target`);
  }
  return appendRevision(
    { ...state, proposals: resolveProposal(state, id, 'approved', input.now) },
    p.target,
    { origin: input.origin, changedBy: input.changedBy, changeReason: p.reason, now: input.now },
    id,
  );
}

export function rejectProposal(state: PolicyState, id: string, input: ResolveInput): PolicyState {
  findPending(state, id);
  return Object.freeze({ ...state, proposals: Object.freeze(resolveProposal(state, id, 'rejected', input.now)) });
}

/** Rollback = a new revision that copies an older one's content (history stays immutable). Out-of-band only. */
export function rollbackPolicy(
  state: PolicyState,
  input: ResolveInput & { toRevision: number; baseRevision: number; reason: string },
): { state: PolicyState; revision: PolicyDocument } {
  const cur = currentPolicy(state);
  if (input.baseRevision !== cur.revision) {
    throw new PolicyError('conflict', `policy is at revision ${cur.revision}, base_revision was ${input.baseRevision}`);
  }
  const target = state.revisions.find((r) => r.revision === input.toRevision);
  if (!target) throw new PolicyError('not_found', `revision ${input.toRevision} not found`);
  if (target.revision === cur.revision) throw new PolicyError('invalid', 'already at that revision');
  return appendRevision(state, contentOf(target), {
    origin: input.origin,
    changedBy: input.changedBy,
    changeReason: `rollback to revision ${target.revision}: ${input.reason}`,
    now: input.now,
  });
}

// ---------- effects of a revision ----------

export interface TicketScope {
  id: string;
  ended: boolean;
  repos: readonly string[];
}

/** Open tickets touched by `prev -> next`: global sections hit all, `repoRules.<repo>` only tickets on that repo. */
export function policyEffects(
  prev: PolicyContent,
  next: PolicyContent,
  tickets: readonly TicketScope[],
): Array<{ ticketId: string; reasons: string[] }> {
  const globals = (['paused', 'autonomy', 'limits', 'rules'] as const).filter(
    (k) => canonical(prev[k]) !== canonical(next[k]),
  );
  const repos = [...new Set([...Object.keys(prev.repoRules), ...Object.keys(next.repoRules)])].filter(
    (r) =>
      canonical(Object.hasOwn(prev.repoRules, r) ? prev.repoRules[r] : undefined) !==
      canonical(Object.hasOwn(next.repoRules, r) ? next.repoRules[r] : undefined),
  );
  const out: Array<{ ticketId: string; reasons: string[] }> = [];
  for (const t of tickets) {
    if (t.ended) continue;
    const reasons = [...globals, ...repos.filter((r) => t.repos.includes(r)).map((r) => `repoRules.${r}`)];
    if (reasons.length > 0) out.push({ ticketId: t.id, reasons });
  }
  return out;
}

export interface RevisionChangePlan {
  /** Open tickets that get a `kind: 'policy-changed'` Input. */
  policyChangedInputs: Array<{ ticketId: string; reasons: string[] }>;
  /** In-flight Evals that started under another policy version and must restart (DESIGN.md §5.2.3). */
  evalsToInvalidate: Array<{ threadKey: string; evalId: string }>;
}

/**
 * Everything a revision change obliges the engine to do. An identical-content revision (e.g. a rollback
 * to the same content) restarts nothing; running jobs and edits are never interrupted by this plan.
 */
export function planRevisionChange(
  prev: PolicyDocument,
  next: PolicyDocument,
  tickets: readonly TicketScope[],
  intake: IntakeState,
): RevisionChangePlan {
  if (prev.versionHash === next.versionHash) return { policyChangedInputs: [], evalsToInvalidate: [] };
  return {
    policyChangedInputs: policyEffects(prev, next, tickets),
    evalsToInvalidate: staleEvals(intake, next.versionHash),
  };
}

/** Applies the Eval half of a plan: each listed Eval is invalidated and its batch re-queued. */
export function applyRevisionPlan(intake: IntakeState, plan: RevisionChangePlan, now: number): IntakeState {
  return plan.evalsToInvalidate.reduce(
    (s, e) => invalidateEval(s, e.threadKey, e.evalId, 'policy_changed', now),
    intake,
  );
}
