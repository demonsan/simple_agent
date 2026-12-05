import { describe, expect, it } from 'vitest';
import { OriginError } from '../../src/core/origin';
import {
  approveProfileProposal,
  getProfile,
  ProfileError,
  proposeProfile,
  rejectProfileProposal,
  seedProfiles,
  supersedeStaleProfileProposals,
  upsertProfile,
} from '../../src/core/profiles';
import { github, human } from './helpers';

const doc = { description: 'Splits ATOM PRs', charter: 'Keep each PR under 300 lines' };
const propose = (reg = seedProfiles(1), id = 'PP-1', profileId = 'splitter', baseRevision?: number, trigger = human()) =>
  proposeProfile(reg, [], { id, profileId, ...(baseRevision !== undefined ? { baseRevision } : {}), doc, trigger, requestText: 'make me a splitter', now: 5 });

describe('profile proposals (the Router proposes, a person approves)', () => {
  it('a proposal changes nothing: the registry is untouched until it is approved', () => {
    const reg = seedProfiles(1);
    const { proposals, proposal } = propose(reg);
    expect(proposal).toMatchObject({ state: 'pending', profileId: 'splitter', baseRevision: null, triggerId: 't-human', requestText: 'make me a splitter' });
    expect(Object.keys(reg)).toEqual(['default']);
    expect(proposals).toHaveLength(1);
  });

  it('only an explicit human local trigger may propose; external text is refused', () => {
    expect(() => propose(seedProfiles(1), 'PP-1', 'x', undefined, github())).toThrow(OriginError);
  });

  it('validates the document and the optimistic lock at proposal time', () => {
    const reg = seedProfiles(1);
    expect(() => proposeProfile(reg, [], { id: 'a', profileId: 'x', doc: { ...doc, tools: ['sa_read'] }, trigger: human(), requestText: '', now: 1 })).toThrow(/sa_report/);
    expect(() => proposeProfile(reg, [], { id: 'a', profileId: 'default', doc, trigger: human(), requestText: '', now: 1 })).toThrow(/base_revision/);
    expect(() => proposeProfile(reg, [], { id: 'a', profileId: 'new', baseRevision: 1, doc, trigger: human(), requestText: '', now: 1 })).toThrow(/does not exist/);
  });

  it('approval creates the next revision, bound to the request that was cited, origin = the approving surface', () => {
    const reg = seedProfiles(1);
    const { proposals } = propose(reg);
    const res = approveProfileProposal(reg, proposals, 'PP-1', { origin: 'console', changedBy: 'cli (approved)', now: 9 });
    expect(getProfile(res.registry, 'splitter')).toMatchObject({ revision: 1, origin: 'console', triggerId: 't-human', changedBy: 'cli (approved)', createdAt: 9 });
    expect(res.proposals[0]).toMatchObject({ state: 'approved', resolvedAt: 9 });
    expect(() => approveProfileProposal(res.registry, res.proposals, 'PP-1', { origin: 'console', changedBy: 'x', now: 10 })).toThrow(ProfileError);
  });

  it('a proposal made against an older revision cannot be approved', () => {
    const first = upsertProfile(seedProfiles(1), { id: 'splitter', doc, trigger: human(), changedBy: 'a', now: 2 });
    const { proposals } = propose(first.registry, 'PP-1', 'splitter', 1);
    const bumped = upsertProfile(first.registry, { id: 'splitter', baseRevision: 1, doc: { ...doc, charter: 'other' }, trigger: human(), changedBy: 'a', now: 3 });
    expect(() => approveProfileProposal(bumped.registry, proposals, 'PP-1', { origin: 'console', changedBy: 'x', now: 4 })).toThrow(/proposal was made against 1/);
    const stale = supersedeStaleProfileProposals(bumped.registry, proposals, 4);
    expect(stale[0]).toMatchObject({ state: 'superseded', resolvedAt: 4 });
    expect(supersedeStaleProfileProposals(first.registry, proposals, 4)).toBe(proposals); // nothing stale: same reference
  });

  it('rejecting resolves it without a revision', () => {
    const { proposals } = propose();
    const rejected = rejectProfileProposal(proposals, 'PP-1', 7);
    expect(rejected[0]).toMatchObject({ state: 'rejected', resolvedAt: 7 });
    expect(() => rejectProfileProposal(rejected, 'PP-1', 8)).toThrow(/rejected/);
    expect(() => rejectProfileProposal(rejected, 'PP-none', 8)).toThrow(/not found/);
  });
});
