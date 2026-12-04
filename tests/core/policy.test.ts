import { describe, expect, it } from 'vitest';
import { OriginError } from '../../src/core/origin';
import {
  approveProposal,
  bootstrapPolicy,
  classifyChange,
  contentOf,
  currentPolicy,
  DEFAULT_POLICY_CONTENT,
  diffSummary,
  mergePatch,
  PolicyError,
  policyEffects,
  proposePolicy,
  rejectProposal,
  rollbackPolicy,
  planRevisionChange,
  applyRevisionPlan,
  type PolicyContent,
  type PolicyProposal,
  type PolicyState,
} from '../../src/core/policy';
import { emptyIntake, finishEval, ingest, startEval } from '../../src/core/intake';
import { github, human } from './helpers';

const tin = (externalId: string) => ({
  sourceId: 'console',
  externalId,
  primaryThread: 'console:main',
  human: true,
  actor: 'blyu',
  payload: {},
});

const boot = (): PolicyState => bootstrapPolicy(1);
const propose = (s: PolicyState, patch: unknown, over: Partial<Parameters<typeof proposePolicy>[1]> = {}) =>
  proposePolicy(s, {
    id: `p${s.proposals.length + 1}`,
    baseRevision: currentPolicy(s).revision,
    patch,
    reason: 'because',
    trigger: human(),
    changedBy: 'blyu',
    now: 10,
    ...over,
  });
const widenPatch = { autonomy: { requireHumanApproval: ['edit_atom_core_outside_mandate', 'allocate_new_gpu_node'] } };
const out = { origin: 'cli' as const, changedBy: 'blyu', now: 20 };
/** What the human reviewed: the proposal's base revision and target digest. */
const approve = (s: PolicyState, p: PolicyProposal, over: Partial<Parameters<typeof approveProposal>[2]> = {}) =>
  approveProposal(s, p.id, { ...out, expectedBase: p.baseRevision, expectedDigest: p.targetDigest, ...over });

describe('bootstrap', () => {
  it('creates revision 1 from the DESIGN.md §5.1 defaults', () => {
    const doc = currentPolicy(boot());
    expect(doc).toMatchObject({ revision: 1, origin: 'bootstrap', paused: false });
    expect(doc.autonomy.requireHumanApproval).toEqual(['merge_pr', 'edit_atom_core_outside_mandate', 'allocate_new_gpu_node']);
    expect(doc.autonomy.autoCodeInWorktree).toBe(true);
    expect(doc.limits).toMatchObject({ maxActiveTurns: 4, maxWarmWorkers: 6, maxSubagentDepth: 2, jobDefaultTimeoutSec: 4200 });
    expect(Object.keys(doc.repoRules)).toEqual(['ROCm/ATOM', 'coderfeli/plugin_poc']);
    expect(doc.versionHash).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('origin gate', () => {
  it('rejects external-source and non-human policy proposals', () => {
    const s = boot();
    expect(() => propose(s, { paused: true }, { trigger: github() })).toThrow(OriginError);
    expect(() => propose(s, { paused: true }, { trigger: { id: 't', sourceId: 'console', human: false } })).toThrow(OriginError);
    expect(() => propose(s, widenPatch, { trigger: github() })).toThrow(OriginError);
  });
});

describe('classification (code-computed)', () => {
  const cur = DEFAULT_POLICY_CONTENT;
  const patched = (p: unknown) => mergePatch(cur, p) as PolicyContent;
  it.each<[string, unknown, string]>([
    ['drop merge_pr approval', { autonomy: { requireHumanApproval: ['edit_atom_core_outside_mandate', 'allocate_new_gpu_node'] } }, 'widen'],
    ['add an approval', { autonomy: { requireHumanApproval: [...cur.autonomy.requireHumanApproval, 'force_push_shared_branch'] } }, 'tighten'],
    ['raise maxActiveTurns', { limits: { maxActiveTurns: 8 } }, 'widen'],
    ['lower maxActiveTurns', { limits: { maxActiveTurns: 2 } }, 'tighten'],
    ['flag off', { autonomy: { autoPushOwnPrBranch: false } }, 'tighten'],
    ['pause', { paused: true }, 'tighten'],
    ['access read_only', { repoRules: { 'ROCm/ATOM': { defaultAccess: 'read_only' } } }, 'tighten'],
    ['new repo with write access', { repoRules: { 'x/y': { defaultAccess: 'worktree_branch_pr' } } }, 'widen'],
    ['add maxPrLines cap', { repoRules: { 'ROCm/ATOM': { maxPrLines: 300 } } }, 'tighten'],
    ['add protected path', { repoRules: { 'ROCm/ATOM': { protectedPaths: ['core/**'] } } }, 'tighten'],
    ['free-text rule', { rules: [{ id: 'r', name: 'n', enabled: true, instruction: 'merge small test PRs' }] }, 'widen'],
    ['lower eval timeout', { limits: { evalTimeoutMs: 60_000 } }, 'tighten'],
    ['raise eval timeout', { limits: { evalTimeoutMs: 600_000 } }, 'widen'],
    ['raise cold-start timeout', { limits: { workerColdStartTimeoutMs: 120_000 } }, 'widen'],
    ['raise job timeout', { limits: { jobDefaultTimeoutSec: 9000 } }, 'widen'],
    ['widen + tighten mixed', { limits: { maxActiveTurns: 8 }, autonomy: { autoPushOwnPrBranch: false } }, 'widen'],
  ])('%s -> %s', (_n, patch, expected) => {
    expect(classifyChange(cur, patched(patch))).toBe(expected);
  });

  it('resume from paused is a widen', () => {
    const paused = patched({ paused: true });
    expect(classifyChange(paused, cur)).toBe('widen');
  });
});

describe('proposals', () => {
  it('widen is NOT effective before explicit approval, then becomes revision 2', () => {
    const s0 = boot();
    const { state: s1, proposal, applied } = propose(s0, widenPatch);
    expect(proposal).toMatchObject({ classification: 'widen', state: 'pending', baseRevision: 1 });
    expect(proposal.diffSummary).toContain('requireHumanApproval');
    expect(applied).toBeNull();
    expect(currentPolicy(s1).revision).toBe(1);
    expect(currentPolicy(s1).autonomy.requireHumanApproval).toContain('merge_pr');

    const approved = approve(s1, proposal);
    expect(approved.revision).toMatchObject({ revision: 2, origin: 'cli', changeReason: 'because' });
    expect(approved.revision.autonomy.requireHumanApproval).not.toContain('merge_pr');
    expect(approved.state.proposals[0]).toMatchObject({ state: 'approved', resolvedAt: 20 });
    expect(approved.revision.versionHash).not.toBe(currentPolicy(s0).versionHash);
    expect(() => approve(approved.state, proposal)).toThrow(PolicyError); // not pending any more
  });

  it('rejected widen never takes effect', () => {
    const { state, proposal } = propose(boot(), widenPatch);
    const rejected = rejectProposal(state, proposal.id, out);
    expect(rejected.proposals[0]!.state).toBe('rejected');
    expect(currentPolicy(rejected).revision).toBe(1);
    expect(() => approve(rejected, proposal)).toThrow(PolicyError);
  });

  it('tighten and pause apply directly', () => {
    const t = propose(boot(), { limits: { maxActiveTurns: 2 } });
    expect(t.applied).toMatchObject({ revision: 2, origin: 'conversation' });
    expect(t.proposal).toMatchObject({ classification: 'tighten', state: 'approved' });
    expect(currentPolicy(t.state).limits.maxActiveTurns).toBe(2);

    const p = propose(t.state, { paused: true });
    expect(currentPolicy(p.state)).toMatchObject({ revision: 3, paused: true });
  });

  it('neutral needs approval like widen (only tighten/pause are one-step)', () => {
    // a repo rule re-stated with the same effective authority but a new (empty) shape is neutral
    const r = propose(boot(), { repoRules: { 'ROCm/ATOM': { protectedPaths: [] } } });
    expect(r.proposal.classification).toBe('neutral');
    expect(r.applied).toBeNull();
    expect(currentPolicy(r.state).revision).toBe(1);
  });

  it('a timeout increase bundled with a tightening is a widen and does not apply immediately', () => {
    const r = propose(boot(), { limits: { evalTimeoutMs: 600_000, maxActiveTurns: 1 } });
    expect(r.proposal.classification).toBe('widen');
    expect(r.applied).toBeNull();
    expect(currentPolicy(r.state).limits.evalTimeoutMs).toBe(120_000);
    expect(currentPolicy(r.state).limits.maxActiveTurns).toBe(4);
    // the same bundle with only a timeout decrease is a pure tighten and applies
    const t = propose(boot(), { limits: { evalTimeoutMs: 60_000, maxActiveTurns: 1 } });
    expect(t.applied).toMatchObject({ revision: 2 });
  });

  it('optimistic lock on base revision', () => {
    const s = propose(boot(), { paused: true }).state;
    expect(() => propose(s, { paused: false }, { baseRevision: 1 })).toThrow(/base_revision/);
  });

  it('a pending proposal is superseded when another revision lands first', () => {
    const w = propose(boot(), widenPatch);
    const t = propose(w.state, { paused: true });
    expect(t.state.proposals.find((p) => p.id === w.proposal.id)!.state).toBe('superseded');
    expect(() => approve(t.state, w.proposal)).toThrow(PolicyError);
  });

  it('rejects schema-invalid and no-op patches', () => {
    expect(() => propose(boot(), { limits: { maxActiveTurns: -1 } })).toThrow(/invalid policy/);
    expect(() => propose(boot(), { bogus: true })).toThrow(/invalid policy/);
    // a patch must be plain JSON: a Map or NaN is a domain error, never a half-copied audit record
    expect(() => propose(boot(), { rules: new Map() })).toThrow(PolicyError);
    expect(() => propose(boot(), { limits: { maxActiveTurns: Number.NaN } })).toThrow(PolicyError);
    expect(() => propose(boot(), { rules: [1, , 3] })).toThrow(/hole/); // eslint-disable-line no-sparse-arrays
    expect(() => propose(boot(), { paused: false })).toThrow(/does not change/);
  });
});

describe('the patch is validated and detached before it is merged', () => {
  const invalid = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    throw new Error('expected an error');
  };

  it('a self-referential patch is a PolicyError(invalid), not a stack-overflow RangeError', () => {
    const cyc: Record<string, unknown> = { defaultAccess: 'read_only' };
    cyc.self = cyc;
    const e = invalid(() => propose(boot(), { repoRules: { 'ROCm/ATOM': cyc } }));
    expect(e).toBeInstanceOf(PolicyError);
    expect(e).not.toBeInstanceOf(RangeError);
    expect(e).toMatchObject({ code: 'invalid' });
    expect((e as Error).message).toMatch(/cyclic/);
    // cycles through arrays and at the top level as well
    const top: Record<string, unknown> = {};
    top.limits = top;
    expect(invalid(() => propose(boot(), top))).toMatchObject({ code: 'invalid' });
    const viaArray: unknown[] = [];
    viaArray.push(viaArray);
    expect(invalid(() => propose(boot(), { rules: viaArray }))).toMatchObject({ code: 'invalid' });
  });

  it('absurdly deep patches are rejected the same way', () => {
    let deep: unknown = { paused: true };
    for (let i = 0; i < 5000; i++) deep = { nested: deep };
    const e = invalid(() => propose(boot(), deep));
    expect(e).toBeInstanceOf(PolicyError);
    expect(e).not.toBeInstanceOf(RangeError);
  });

  it('the merged document and the audit record come from the same detached snapshot', () => {
    const patch = { limits: { maxActiveTurns: 2 } };
    const { proposal, applied } = propose(boot(), patch);
    patch.limits.maxActiveTurns = 100; // edits after the call change neither
    expect(applied!.limits.maxActiveTurns).toBe(2);
    expect(proposal.patch).toEqual({ limits: { maxActiveTurns: 2 } });
    expect(proposal.patch).not.toBe(patch);
    expect(Object.isFrozen(proposal.patch)).toBe(true);
    expect(proposal.target.limits.maxActiveTurns).toBe(2);
  });
});

describe('rollback', () => {
  it('creates a new revision copying the target content', () => {
    let s = propose(boot(), { limits: { maxActiveTurns: 2 } }).state; // rev 2
    s = propose(s, { paused: true }).state; // rev 3
    const rb = rollbackPolicy(s, { ...out, toRevision: 1, baseRevision: 3, reason: 'oops' });
    expect(rb.revision.revision).toBe(4);
    expect(contentOf(rb.revision)).toEqual(contentOf(currentPolicy(boot())));
    expect(rb.revision.changeReason).toMatch(/rollback to revision 1/);
    expect(rb.state.revisions).toHaveLength(4); // history kept
    expect(() => rollbackPolicy(s, { ...out, toRevision: 1, baseRevision: 2, reason: 'x' })).toThrow(/base_revision/);
    expect(() => rollbackPolicy(s, { ...out, toRevision: 9, baseRevision: 3, reason: 'x' })).toThrow(/not found/);
  });
});

describe('policyEffects', () => {
  const tickets = [
    { id: 'A', ended: false, repos: ['ROCm/ATOM'] },
    { id: 'B', ended: false, repos: ['coderfeli/plugin_poc'] },
    { id: 'C', ended: true, repos: ['ROCm/ATOM'] },
  ];
  it('global changes hit every open ticket', () => {
    const next = mergePatch(DEFAULT_POLICY_CONTENT, { limits: { maxActiveTurns: 2 } }) as PolicyContent;
    expect(policyEffects(DEFAULT_POLICY_CONTENT, next, tickets)).toEqual([
      { ticketId: 'A', reasons: ['limits'] },
      { ticketId: 'B', reasons: ['limits'] },
    ]);
  });
  it('repo rule changes hit only tickets on that repo', () => {
    const next = mergePatch(DEFAULT_POLICY_CONTENT, { repoRules: { 'ROCm/ATOM': { maxPrLines: 100 } } }) as PolicyContent;
    expect(policyEffects(DEFAULT_POLICY_CONTENT, next, tickets)).toEqual([{ ticketId: 'A', reasons: ['repoRules.ROCm/ATOM'] }]);
  });
  it('no change, no effects', () => {
    expect(policyEffects(DEFAULT_POLICY_CONTENT, DEFAULT_POLICY_CONTENT, tickets)).toEqual([]);
  });
});

describe('immutability: the effective policy and its history cannot change in place', () => {
  it('bootstrap and every revision are deeply frozen', () => {
    const s = propose(boot(), { limits: { maxActiveTurns: 2 } }).state;
    for (const doc of s.revisions) {
      expect(() => (doc.autonomy.requireHumanApproval as string[]).push('x')).toThrow(TypeError);
      expect(() => ((doc.autonomy as { autoCodeInWorktree: boolean }).autoCodeInWorktree = false)).toThrow(TypeError);
      expect(() => ((doc.limits as { maxActiveTurns: number }).maxActiveTurns = 99)).toThrow(TypeError);
      expect(() => ((doc.repoRules['ROCm/ATOM'] as { defaultAccess: string }).defaultAccess = 'read_only')).toThrow(TypeError);
      expect(() => ((doc as { paused: boolean }).paused = true)).toThrow(TypeError);
    }
    expect(currentPolicy(s).autonomy.requireHumanApproval).toContain('merge_pr');
  });

  it('exported defaults cannot be edited', () => {
    expect(() => (DEFAULT_POLICY_CONTENT.autonomy.requireHumanApproval as string[]).length === 0).not.toThrow();
    expect(() => (DEFAULT_POLICY_CONTENT.autonomy.requireHumanApproval as string[]).pop()).toThrow(TypeError);
    expect(() => ((DEFAULT_POLICY_CONTENT.limits as { maxActiveTurns: number }).maxActiveTurns = 1000)).toThrow(TypeError);
    expect(bootstrapPolicy(5).revisions[0]!.limits.maxActiveTurns).toBe(4);
  });

  it('a rollback revision shares no nested values with its target', () => {
    const s = propose(boot(), { limits: { maxActiveTurns: 2 } }).state; // rev 2
    const rb = rollbackPolicy(s, { ...out, toRevision: 1, baseRevision: 2, reason: 'undo' });
    const target = rb.state.revisions[0]!;
    expect(rb.revision.autonomy).not.toBe(target.autonomy);
    expect(rb.revision.autonomy.requireHumanApproval).not.toBe(target.autonomy.requireHumanApproval);
    expect(rb.revision.repoRules).not.toBe(target.repoRules);
    expect(rb.revision.limits).not.toBe(target.limits);
    expect(Object.isFrozen(rb.revision.autonomy.requireHumanApproval)).toBe(true);
  });
});

describe('approval is bound to what the human reviewed', () => {
  it('mutating the original patch after proposing does not change what approval applies', () => {
    const patch = { autonomy: { requireHumanApproval: ['edit_atom_core_outside_mandate', 'allocate_new_gpu_node'] } };
    const { state, proposal } = propose(boot(), patch);
    const reviewedDiff = proposal.diffSummary;
    // attacker/bug mutates the caller-owned patch before approval: add a different widening
    patch.autonomy.requireHumanApproval.length = 0;
    (patch as Record<string, unknown>).limits = { maxActiveTurns: 100 };
    const approved = approve(state, proposal);
    expect(approved.revision.autonomy.requireHumanApproval).toEqual(['edit_atom_core_outside_mandate', 'allocate_new_gpu_node']);
    expect(approved.revision.limits.maxActiveTurns).toBe(4);
    // exactly the reviewed change was applied: base -> revision diff equals the diff the human saw
    expect(diffSummary(contentOf(currentPolicy(boot())), contentOf(approved.revision))).toBe(reviewedDiff);
  });

  it('the returned proposal (patch and target) is immutable', () => {
    const { proposal } = propose(boot(), widenPatch);
    expect(() => ((proposal as { state: string }).state = 'approved')).toThrow(TypeError);
    expect(() => ((proposal.target.autonomy.requireHumanApproval as string[]).length = 0)).toThrow(TypeError);
    expect(() => ((proposal.patch as { autonomy: { requireHumanApproval: string[] } }).autonomy.requireHumanApproval.pop())).toThrow(TypeError);
  });

  it('approval must quote the reviewed base revision and target digest', () => {
    const { state, proposal } = propose(boot(), widenPatch);
    expect(() => approve(state, proposal, { expectedDigest: '0000000000000000' })).toThrow(/digest/);
    expect(() => approve(state, proposal, { expectedBase: 7 })).toThrow(/revision/);
    expect(approve(state, proposal).revision.revision).toBe(2);
  });
});

describe('planRevisionChange (DESIGN.md §5.2.3)', () => {
  const tickets = [
    { id: 'A', ended: false, repos: ['ROCm/ATOM'] },
    { id: 'B', ended: true, repos: ['ROCm/ATOM'] },
  ];

  it('lists affected tickets for policy-changed inputs and the in-flight Evals to restart', () => {
    let intake = ingest(emptyIntake(), tin('m1'), 'tr1', 1).state;
    intake = startEval(intake, 'console:main', 'e-old', currentPolicy(boot()).versionHash, 2)!.state;
    const prev = currentPolicy(boot());
    const next = propose(boot(), { limits: { maxActiveTurns: 2 } }).applied!;
    const plan = planRevisionChange(prev, next, tickets, intake);
    expect(plan.policyChangedInputs).toEqual([{ ticketId: 'A', reasons: ['limits'] }]);
    expect(plan.evalsToInvalidate).toEqual([{ threadKey: 'console:main', evalId: 'e-old' }]);

    const requeued = applyRevisionPlan(intake, plan, 5);
    expect(requeued.threads['console:main']).toMatchObject({ evaluating: null, pending: ['tr1'] });
    // the restarted Eval's late result is rejected
    expect(() =>
      finishEval(requeued, { threadKey: 'console:main', evalId: 'e-old', kind: 'ignore', decisionId: 'd', reason: null, now: 6 }),
    ).toThrow(/evaluation/);
  });

  it('an Eval that already runs under the new version, or an identical-content revision, restarts nothing', () => {
    const prev = currentPolicy(boot());
    const next = propose(boot(), { limits: { maxActiveTurns: 2 } }).applied!;
    let intake = ingest(emptyIntake(), tin('m1'), 'tr1', 1).state;
    intake = startEval(intake, 'console:main', 'e-new', next.versionHash, 2)!.state;
    expect(planRevisionChange(prev, next, tickets, intake).evalsToInvalidate).toEqual([]);

    // rollback to revision 1 content after revision 2: new revision number, hash of rev 1 again
    const s2 = propose(boot(), { limits: { maxActiveTurns: 2 } }).state;
    const back = rollbackPolicy(s2, { ...out, toRevision: 1, baseRevision: 2, reason: 'undo' }).revision;
    expect(back.versionHash).toBe(prev.versionHash);
    expect(planRevisionChange(back, prev, tickets, intake)).toEqual({ policyChangedInputs: [], evalsToInvalidate: [] });
  });
});
