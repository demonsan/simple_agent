import { describe, expect, it } from 'vitest';
import { OriginError } from '../../src/core/origin';
import {
  getProfile,
  ProfileError,
  seedProfiles,
  upsertProfile,
  WORKER_TOOL_NAMES,
  WorkerProfileDocSchema,
} from '../../src/core/profiles';
import { github, human } from './helpers';

const doc = { description: 'Splits ATOM PRs', charter: 'Keep each PR under 300 lines', defaultRepos: ['ROCm/ATOM'] };

describe('WorkerProfile registry', () => {
  it('is seeded with only default revision 1', () => {
    const reg = seedProfiles(1);
    expect(Object.keys(reg)).toEqual(['default']);
    expect(reg.default).toHaveLength(1);
    expect(reg.default![0]).toMatchObject({ id: 'default', revision: 1, origin: 'bootstrap' });
  });

  it('creates a profile from a human console/web/pi-web-ui trigger', () => {
    for (const src of ['console', 'web', 'pi-web-ui']) {
      const { revision } = upsertProfile(seedProfiles(1), {
        id: 'atom-pr-split',
        doc,
        trigger: human('t1', src),
        changedBy: 'blyu',
        now: 5,
      });
      expect(revision).toMatchObject({ id: 'atom-pr-split', revision: 1, origin: src, triggerId: 't1' });
    }
  });

  it('rejects changes from external sources and non-human triggers', () => {
    const reg = seedProfiles(1);
    const attempt = (trigger: { id: string; sourceId: string; human: boolean }) => () =>
      upsertProfile(reg, { id: 'evil', doc, trigger, changedBy: 'x', now: 2 });
    expect(attempt(github())).toThrow(OriginError);
    expect(attempt({ id: 't', sourceId: 'console', human: false })).toThrow(OriginError);
    expect(attempt({ id: 't', sourceId: 'feishu', human: true })).toThrow(OriginError);
  });

  it('revisions are immutable, new revision per upsert, optimistic lock on base_revision', () => {
    const r1 = upsertProfile(seedProfiles(1), { id: 'p', doc, trigger: human(), changedBy: 'a', now: 2 });
    const r2 = upsertProfile(r1.registry, {
      id: 'p',
      baseRevision: 1,
      doc: { ...doc, charter: 'v2' },
      trigger: human(),
      changedBy: 'a',
      now: 3,
    });
    expect(r2.revision.revision).toBe(2);
    expect(getProfile(r2.registry, 'p', 1).doc.charter).toBe(doc.charter);
    expect(getProfile(r2.registry, 'p').doc.charter).toBe('v2');
    expect(r1.registry.p).toHaveLength(1); // old registry value untouched

    const stale = () =>
      upsertProfile(r2.registry, { id: 'p', baseRevision: 1, doc, trigger: human(), changedBy: 'a', now: 4 });
    expect(stale).toThrow(ProfileError);
    expect(stale).toThrow(/conflict|revision 2/);
    // revising without base_revision, or creating with one, also conflicts
    expect(() => upsertProfile(r2.registry, { id: 'p', doc, trigger: human(), changedBy: 'a', now: 4 })).toThrow(
      ProfileError,
    );
    expect(() =>
      upsertProfile(r2.registry, { id: 'new', baseRevision: 1, doc, trigger: human(), changedBy: 'a', now: 4 }),
    ).toThrow(ProfileError);
  });

  it('a tools subset must list sa_report: the exact subset is enforced, nothing is added silently', () => {
    expect(() =>
      upsertProfile(seedProfiles(1), { id: 'mute', doc: { ...doc, tools: ['sa_read'] }, trigger: human(), changedBy: 'a', now: 2 }),
    ).toThrow(/tools must include sa_report/);
    expect(WorkerProfileDocSchema.safeParse({ ...doc, tools: ['sa_read'] }).success).toBe(false);
    expect(WorkerProfileDocSchema.safeParse({ ...doc, tools: ['sa_report'] }).success).toBe(true);
    expect(WorkerProfileDocSchema.safeParse(doc).success).toBe(true); // no subset = all tools
  });

  it('the id "proposals" is reserved for the people API route', () => {
    expect(() => upsertProfile(seedProfiles(1), { id: 'proposals', doc, trigger: human(), changedBy: 'a', now: 2 })).toThrow(/invalid profile id/);
  });

  it('accepts a tools subset of the Worker sa_* tools', () => {
    const { revision } = upsertProfile(seedProfiles(1), {
      id: 'ro',
      doc: { ...doc, tools: ['sa_read', 'sa_report'] },
      trigger: human(),
      changedBy: 'a',
      now: 2,
    });
    expect(revision.doc.tools).toEqual(['sa_read', 'sa_report']);
    expect(WORKER_TOOL_NAMES.every((n) => n.startsWith('sa_'))).toBe(true);
  });

  it.each(['bash', 'sa_policy_propose', 'sa_worker_profile_upsert', 'sa_route', 'sa_unknown'])(
    'rejects a non-Worker tool: %s',
    (tool) => {
      expect(() =>
        upsertProfile(seedProfiles(1), { id: 'bad', doc: { ...doc, tools: ['sa_read', tool] }, trigger: human(), changedBy: 'a', now: 2 }),
      ).toThrow(ProfileError);
    },
  );

  it('has no permission fields and no extension paths', () => {
    for (const extra of [{ permissions: ['merge_pr'] }, { extensions: ['./evil.mjs'] }, { autonomy: {} }, { e: 1 }]) {
      expect(WorkerProfileDocSchema.safeParse({ ...doc, ...extra }).success).toBe(false);
      expect(() =>
        upsertProfile(seedProfiles(1), { id: 'bad', doc: { ...doc, ...extra }, trigger: human(), changedBy: 'a', now: 2 }),
      ).toThrow(ProfileError);
    }
  });

  it('a locked revision cannot change in place: tools, skills, defaultRepos and the seed are frozen', () => {
    const input = { ...doc, skills: ['./skills/a'], tools: ['sa_read', 'sa_report'] as string[] };
    const { registry, revision } = upsertProfile(seedProfiles(1), { id: 'p', doc: input, trigger: human(), changedBy: 'a', now: 2 });
    expect(() => (revision.doc.tools as string[]).push('sa_ack')).toThrow(TypeError);
    expect(() => (revision.doc.skills as string[]).push('./evil')).toThrow(TypeError);
    expect(() => (revision.doc.defaultRepos as string[]).push('x/y')).toThrow(TypeError);
    expect(() => ((revision.doc as { charter: string }).charter = 'x')).toThrow(TypeError);
    expect(() => (registry.p as unknown[]).push({})).toThrow(TypeError);
    // the caller's own input object is detached from the stored revision
    input.tools.push('sa_job_submit');
    input.skills.push('./later');
    expect(getProfile(registry, 'p').doc.tools).toEqual(['sa_read', 'sa_report']);
    expect(getProfile(registry, 'p').doc.skills).toEqual(['./skills/a']);
    // seed
    const seed = seedProfiles(1);
    expect(() => ((seed.default![0]!.doc as { charter: string }).charter = 'x')).toThrow(TypeError);
    expect(() => (seed.default as unknown[]).push({})).toThrow(TypeError);
  });

  it('inherited property names are not profiles', () => {
    const reg = seedProfiles(1);
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(() => getProfile(reg, name)).toThrow(ProfileError);
    }
    // "constructor" is a legal new profile id and must be creatable (no phantom existing history)
    const { revision } = upsertProfile(reg, { id: 'constructor', doc, trigger: human(), changedBy: 'a', now: 2 });
    expect(revision.revision).toBe(1);
  });

  it('rejects malformed ids', () => {
    expect(() => upsertProfile(seedProfiles(1), { id: '../x', doc, trigger: human(), changedBy: 'a', now: 2 })).toThrow(
      ProfileError,
    );
  });
});
