import { describe, expect, it } from 'vitest';
import { isReservedWindowsName, safeSegment, shortHash } from '../../src/core/names';
import { authorizeRepo, namesRepo } from '../../src/core/repo-access';

const policy = (rules: Record<string, 'read_only' | 'worktree_branch_pr' | 'mandate_only'>) => ({
  repoRules: Object.fromEntries(Object.entries(rules).map(([k, v]) => [k, { defaultAccess: v }])),
});

describe('authorizeRepo (one gate for accept, provisioning and every Worker start)', () => {
  const p = policy({ 'a/rw': 'worktree_branch_pr', 'a/ro': 'read_only', 'a/mo': 'mandate_only' });

  it('no rule and read_only deny; worktree_branch_pr allows', () => {
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/none'] }, 'a/none')).toMatchObject({ ok: false });
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/ro'] }, 'a/ro')).toMatchObject({ ok: false });
    expect(authorizeRepo(p, { strength: 'inferred', repos: ['a/rw'] }, 'a/rw')).toEqual({ ok: true });
  });

  it('mandate_only needs a human request that NAMES the repo: an explicit mandate with a Router-chosen repo list is not enough', () => {
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/mo'], humanNamedRepos: ['a/mo'] }, 'a/mo')).toEqual({ ok: true });
    // all-human batch, but the repo list is the Router's own choice: refused
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/mo'] }, 'a/mo')).toMatchObject({ ok: false });
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/mo'], humanNamedRepos: [] }, 'a/mo')).toMatchObject({ ok: false });
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/mo'], humanNamedRepos: ['a/rw'] }, 'a/mo')).toMatchObject({ ok: false });
    // an inferred (non-human) mandate never opens it, whatever it claims
    expect(authorizeRepo(p, { strength: 'inferred', repos: ['a/mo'], humanNamedRepos: ['a/mo'] }, 'a/mo')).toMatchObject({ ok: false });
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['a/rw'], humanNamedRepos: ['a/mo'] }, 'a/mo')).toMatchObject({ ok: false });
  });

  it('inherited object keys are not rules', () => {
    expect(authorizeRepo(p, { strength: 'explicit', repos: ['constructor'] }, 'constructor')).toMatchObject({ ok: false });
  });
});

describe('Windows-safe names', () => {
  it('detects device names with or without an extension, in any case', () => {
    for (const n of ['con', 'NUL', 'Aux.txt', 'com1', 'LPT9']) expect(isReservedWindowsName(n), n).toBe(true);
    for (const n of ['console', 'atom', 'com10', 'null']) expect(isReservedWindowsName(n), n).toBe(false);
  });

  it('safeSegment removes forbidden characters and trailing dots and prefixes device names', () => {
    expect(safeSegment('a:b*c?')).toBe('a_b_c_');
    expect(safeSegment('name. .')).toBe('name');
    expect(safeSegment('nul')).toBe('_nul');
    expect(safeSegment('..')).toBe('_');
    expect(safeSegment('')).toBe('_');
  });

  it('shortHash is stable and distinguishes names', () => {
    expect(shortHash('a/b')).toBe(shortHash('a/b'));
    expect(shortHash('a/b')).not.toBe(shortHash('a/c'));
    expect(shortHash('x')).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe('namesRepo: the repository identifier must stand alone in the text', () => {
  it('org/library does not name org/lib; punctuation around the exact name does', () => {
    expect(namesRepo('please fix org/library today', 'org/lib')).toBe(false); // before the fix: includes() said yes
    expect(namesRepo('work on org/lib-tools', 'org/lib')).toBe(false);
    expect(namesRepo('see my-org/lib', 'org/lib')).toBe(false);
    expect(namesRepo('see https://github.com/org/lib/pull/3', 'org/lib')).toBe(false); // preceded by a path: not the bare identifier
    expect(namesRepo('org/lib/sub', 'org/lib')).toBe(false);
    expect(namesRepo('org/lib.git', 'org/lib')).toBe(false);
    expect(namesRepo('fix org/lib.', 'org/lib')).toBe(true);
    expect(namesRepo('(org/lib), then the rest', 'org/lib')).toBe(true);
    expect(namesRepo('org/lib', 'org/lib')).toBe(true);
    expect(namesRepo('"org/lib": fix it', 'org/lib')).toBe(true);
    expect(namesRepo('both org/library and org/lib!', 'org/lib')).toBe(true);
    expect(namesRepo('ROCm/ATOM', 'ROCm.ATOM')).toBe(false); // the dot is literal, not a wildcard
    expect(namesRepo('anything', '')).toBe(false);
  });
});
