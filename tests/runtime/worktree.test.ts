import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoSpec } from '../../src/engine/types';
import { rmTree } from './daemon-helpers';
import { WorktreeError, WorktreeManager, type WorktreeIntent } from '../../src/runtime/worktree';

// git on Windows costs ~0.5 s per call: build the template clones once, copy them per test, allow generous time
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

let root: string;
let templates: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();

function makeTemplate(name: string, files: Record<string, string>): void {
  const dir = join(templates, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

function makeRepo(name: string): string {
  const dir = join(root, 'clones', name);
  cpSync(join(templates, name), dir, { recursive: true });
  return dir;
}

beforeAll(() => {
  templates = mkdtempSync(join(tmpdir(), 'sa-wt-tpl-'));
  makeTemplate('ATOM', { 'a.txt': 'one\n' });
  makeTemplate('plugin_poc', { 'p.txt': 'p\n' });
});
afterAll(() => rmSync(templates, { recursive: true, force: true }));

let atom: string;
let poc: string;
let mgr: WorktreeManager;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sa-wt-'));
  atom = makeRepo('ATOM');
  poc = makeRepo('plugin_poc');
  mgr = new WorktreeManager({ repos: { 'ROCm/ATOM': atom, 'coderfeli/plugin_poc': poc }, workspaceRoot: join(root, 'wt') });
});
afterEach(() => rmTree(root));

/** What the daemon does: record the ownership intent first (`plan`), then create (`ensure`). */
async function provision(name: string, specs: RepoSpec[], m: WorktreeManager = mgr) {
  const intent = await m.plan(name, specs, `T-${name}`);
  return { intent, ws: await m.ensure(name, specs, intent) };
}

describe('WorktreeManager (temporary git repos only)', () => {
  it('creates one worktree per repo under the ticket workspace on branch sa/<short_name>', async () => {
    const { ws } = await provision('fix-bug', [
      { repo: 'ROCm/ATOM', baseRef: 'HEAD' },
      { repo: 'coderfeli/plugin_poc', baseRef: 'main' },
    ]);
    expect(ws.workspaceDir).toBe(join(root, 'wt', 'fix-bug'));
    expect(Object.keys(ws.worktrees)).toEqual(['ROCm/ATOM', 'coderfeli/plugin_poc']);
    expect(ws.worktrees['ROCm/ATOM']).toMatchObject({ path: join(ws.workspaceDir, 'ATOM'), branch: 'sa/fix-bug', baseRef: 'HEAD' });
    expect(readFileSync(join(ws.worktrees['ROCm/ATOM']!.path, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(ws.worktrees['coderfeli/plugin_poc']!.path, 'p.txt'), 'utf8')).toBe('p\n');
    expect(git(ws.worktrees['ROCm/ATOM']!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('sa/fix-bug');
    // the source clone's own checkout is untouched
    expect(git(atom, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(atom, 'status', '--porcelain')).toBe('');
  });

  it('is idempotent: a retried launch reuses the worktree and keeps uncommitted work', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent, ws: first } = await provision('retry-me', specs);
    writeFileSync(join(first.worktrees['ROCm/ATOM']!.path, 'wip.txt'), 'work in progress');
    const second = await mgr.ensure('retry-me', specs, intent); // the persisted intent is all a retry has
    expect(second).toEqual(first);
    expect(readFileSync(join(second.worktrees['ROCm/ATOM']!.path, 'wip.txt'), 'utf8')).toBe('work in progress');
    expect(git(atom, 'branch', '--list', 'sa/retry-me').length).toBeGreaterThan(0);
    expect(git(atom, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('branches from the commit recorded in the intent: tag, branch or sha, never a moved HEAD', async () => {
    writeFileSync(join(atom, 'a.txt'), 'two\n');
    git(atom, 'commit', '-q', '-am', 'second');
    git(atom, 'tag', 'v1', 'HEAD~1');
    const { ws } = await provision('from-tag', [{ repo: 'ROCm/ATOM', baseRef: 'v1' }]);
    expect(readFileSync(join(ws.worktrees['ROCm/ATOM']!.path, 'a.txt'), 'utf8')).toBe('one\n');
    const sha = git(atom, 'rev-parse', 'HEAD');
    const { ws: ws2 } = await provision('from-sha', [{ repo: 'ROCm/ATOM', baseRef: sha }]);
    expect(readFileSync(join(ws2.worktrees['ROCm/ATOM']!.path, 'a.txt'), 'utf8')).toBe('two\n');

    // plan resolves HEAD now; the clone moves on before the branch is created: the recorded commit wins
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const intent = await mgr.plan('moving-head', specs, 'T-moving-head');
    writeFileSync(join(atom, 'a.txt'), 'three\n');
    git(atom, 'commit', '-q', '-am', 'third');
    const ws3 = await mgr.ensure('moving-head', specs, intent);
    expect(readFileSync(join(ws3.worktrees['ROCm/ATOM']!.path, 'a.txt'), 'utf8')).toBe('two\n');
    expect(intent['ROCm/ATOM']!.baseSha).toBe(sha);
  });

  it('survives a lost worktree directory: the OWNED branch (and its commits) is re-attached', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent, ws } = await provision('lost', specs);
    const path = ws.worktrees['ROCm/ATOM']!.path;
    writeFileSync(join(path, 'kept.txt'), 'x');
    git(path, 'add', '-A');
    git(path, 'commit', '-q', '-m', 'work');
    rmSync(path, { recursive: true, force: true });
    const again = await mgr.ensure('lost', specs, intent);
    expect(existsSync(join(again.worktrees['ROCm/ATOM']!.path, 'kept.txt'))).toBe(true);
  });

  it('keeps the worktree and branch after the ticket ends (there is no cleanup)', async () => {
    const { ws } = await provision('done', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }]);
    expect(typeof (mgr as unknown as { remove?: unknown }).remove).toBe('undefined');
    expect(existsSync(ws.worktrees['ROCm/ATOM']!.path)).toBe(true);
  });

  it('rejects unknown repos, missing base refs, occupied paths and branches checked out elsewhere', async () => {
    await expect(mgr.plan('x', [{ repo: 'nope/none', baseRef: 'HEAD' }], 'T-x')).rejects.toThrow(/no configured local clone/);
    await expect(mgr.plan('x', [{ repo: 'ROCm/ATOM', baseRef: 'no-such-ref' }], 'T-x')).rejects.toThrow(/does not exist/);
    mkdirSync(join(root, 'wt', 'occupied', 'ATOM'), { recursive: true });
    writeFileSync(join(root, 'wt', 'occupied', 'ATOM', 'f'), 'x');
    await expect(provision('occupied', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }])).rejects.toBeInstanceOf(WorktreeError);
    const { intent } = await provision('one', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }]);
    const other = new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt2') });
    await expect(other.ensure('one', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], intent)).rejects.toThrow(/already checked out/);
  });

  it('serializes concurrent provisioning on the same clone', async () => {
    const results = await Promise.all(['c1', 'c2'].map((n) => provision(n, [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }])));
    expect(results.map((r) => existsSync(r.ws.worktrees['ROCm/ATOM']!.path))).toEqual([true, true]);
  });
});

describe('#17 branch ownership', () => {
  it('a branch that already exists was not created for this ticket: plan refuses to take it over', async () => {
    git(atom, 'branch', 'sa/taken'); // somebody else's work under the same name
    await expect(mgr.plan('taken', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-taken')).rejects.toThrow(/already exists.*not created for this ticket/);
    expect(existsSync(join(root, 'wt', 'taken', 'ATOM'))).toBe(false);
  });

  it('ensure refuses a repo without a recorded intent, and a branch created after planning on unrelated history', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    await expect(mgr.ensure('no-intent', specs, {})).rejects.toThrow(/no recorded branch ownership/);
    const intent = await mgr.plan('forged', specs, 'T-forged');
    // between plan and ensure somebody creates that branch name on unrelated history
    const emptyTree = execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'], { cwd: atom, input: '', encoding: 'utf8', windowsHide: true }).trim();
    const unrelated = git(atom, '-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit-tree', emptyTree, '-m', 'unrelated');
    git(atom, 'branch', 'sa/forged', unrelated);
    await expect(mgr.ensure('forged', specs, intent)).rejects.toThrow(/no ownership proof/);
    expect(existsSync(join(root, 'wt', 'forged', 'ATOM'))).toBe(false);
  });

  it('a branch created after planning is NOT adopted even if it descends from the recorded base (resemblance is not ownership)', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const intent = await mgr.plan('adopt', specs, 'T-adopt');
    git(atom, 'branch', 'sa/adopt', intent['ROCm/ATOM']!.baseSha); // exactly the base commit: indistinguishable by ancestry
    await expect(mgr.ensure('adopt', specs, intent)).rejects.toThrow(/carries no ownership proof for ticket T-adopt/);
    expect(existsSync(join(root, 'wt', 'adopt', 'ATOM'))).toBe(false);
  });

  it('the ownership proof is a git ref created together with the branch, bound to the ticket', async () => {
    const { intent, ws } = await provision('proved', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }]);
    expect(git(atom, 'cat-file', '-p', 'refs/sa/owners/sa/proved')).toBe('T-proved'); // a blob holding the ticket id
    // and the branch's OLDEST reflog entry is the creation record written by the same transaction
    const entries = git(atom, 'reflog', 'show', '--format=%gs', 'refs/heads/sa/proved').split('\n');
    expect(entries.at(-1)).toBe('sa-create:T-proved:' + intent['ROCm/ATOM']!.baseSha);
    expect(intent['ROCm/ATOM']).toMatchObject({ ticketId: 'T-proved', branch: 'sa/proved' });
    expect(intent['ROCm/ATOM']!.clone).toBe(realpathSync(atom));
    expect(existsSync(ws.worktrees['ROCm/ATOM']!.path)).toBe(true);
    // a DIFFERENT ticket asking for a branch name whose proof names another ticket is refused at planning (a proof can
    // outlive its branch)
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: atom, input: 'T-old\n', encoding: 'utf8', windowsHide: true }).trim();
    git(atom, 'update-ref', 'refs/sa/owners/sa/stale', oid);
    await expect(mgr.plan('stale', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-other')).rejects.toThrow(/owned by another ticket \(T-old\)/);
    // the same ticket may resume its own interrupted creation
    await expect(mgr.plan('stale', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-old')).resolves.toBeTruthy();
  });

  it('a stale owner ref does not bless a branch recreated after git branch -D: the creation record (oldest reflog entry) must match too', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent, ws } = await provision('recreated', specs);
    const base = intent['ROCm/ATOM']!.baseSha;
    git(atom, 'worktree', 'remove', '--force', ws.worktrees['ROCm/ATOM']!.path);
    git(atom, 'branch', '-D', 'sa/recreated'); // the owner ref is left behind
    expect(git(atom, 'cat-file', '-p', 'refs/sa/owners/sa/recreated')).toBe('T-recreated');
    // somebody recreates the name at a different commit that descends from the base (the old checks accepted that)
    const later = git(atom, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'somebody else work');
    git(atom, 'branch', 'sa/recreated', later);
    await expect(mgr.ensure('recreated', specs, intent)).rejects.toThrow(/no matching creation record/);
    expect(existsSync(join(root, 'wt', 'recreated', 'ATOM'))).toBe(false);
    await expect(mgr.plan('recreated', specs, 'T-recreated')).rejects.toThrow(/already exists/); // and planning does not resume it either
    // ... and even recreated AT the base commit (nothing but the missing reflog entry tells it apart)
    git(atom, 'branch', '-D', 'sa/recreated');
    git(atom, 'branch', 'sa/recreated', base);
    await expect(mgr.ensure('recreated', specs, intent)).rejects.toThrow(/no matching creation record/);
  });

  it('a retry after a lost worktree directory still re-attaches the genuine branch (the creation record is its oldest entry even after new commits)', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent, ws } = await provision('genuine', specs);
    const wt = ws.worktrees['ROCm/ATOM']!.path;
    writeFileSync(join(wt, 'work.txt'), 'work\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'work on the ticket');
    git(atom, 'worktree', 'remove', '--force', wt);
    const again = await mgr.ensure('genuine', specs, intent);
    expect(readFileSync(join(again.worktrees['ROCm/ATOM']!.path, 'work.txt'), 'utf8')).toBe('work\n');
  });

  it('normal Git reflog expiry and gc do not expire a managed branch creation record, so genuine worktrees still resume after 90+ days', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent, ws } = await provision('aged', specs);
    const reflogPath = join(atom, '.git', 'logs', 'refs', 'heads', 'sa', 'aged');
    // age every reflog entry by 200 days (well past Git's 90-day default gc.reflogExpire)
    const oldEpoch = Math.floor(Date.now() / 1000) - 200 * 86_400;
    const aged = readFileSync(reflogPath, 'utf8').replace(/\d{9,10} ([+-]\d{4})\t/g, `${oldEpoch} $1\t`);
    writeFileSync(reflogPath, aged);
    // run normal Git maintenance (`reflog expire --all` and `gc`), without overriding expiry on the command line
    git(atom, 'reflog', 'expire', '--all');
    git(atom, 'gc', '--quiet');
    // the genuine worktree still resumes cleanly
    const resumed = await mgr.ensure('aged', specs, intent);
    expect(resumed.worktrees['ROCm/ATOM']!.path).toBe(ws.worktrees['ROCm/ATOM']!.path);
    // and deleting + recreating the branch is STILL rejected even with gc.reflogExpire=never configured
    git(atom, 'worktree', 'remove', '--force', ws.worktrees['ROCm/ATOM']!.path);
    git(atom, 'branch', '-D', 'sa/aged');
    git(atom, 'branch', 'sa/aged', intent['ROCm/ATOM']!.baseSha);
    await expect(mgr.ensure('aged', specs, intent)).rejects.toThrow(/no matching creation record/);
  });

  it('a worktree path that is on the right branch but whose branch has no ownership proof for the ticket is refused', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const { intent } = await provision('known', specs);
    git(atom, 'update-ref', '-d', 'refs/sa/owners/sa/known');
    await expect(mgr.ensure('known', specs, intent)).rejects.toThrow(/no ownership proof/);
  });

  it('a swapped clone (another directory behind the same repo name) is refused', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const intent = await mgr.plan('swap', specs, 'T-swap');
    const swapped = new WorktreeManager({ repos: { 'ROCm/ATOM': poc }, workspaceRoot: join(root, 'wt') });
    await expect(swapped.ensure('swap', specs, intent)).rejects.toThrow(/not the one this ticket's branch was planned for/);
    expect(existsSync(join(root, 'wt', 'swap', 'ATOM'))).toBe(false);
  });

  it('beforeCreate runs right before the creation and a refusal leaves nothing behind (no worktree, no branch, no proof)', async () => {
    const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
    const intent = await mgr.plan('guarded', specs, 'T-guarded');
    let calls = 0;
    await expect(mgr.ensure('guarded', specs, intent, { beforeCreate: () => { calls++; throw new Error('policy changed'); } })).rejects.toThrow(/policy changed/);
    expect(calls).toBe(1);
    expect(existsSync(join(root, 'wt', 'guarded', 'ATOM'))).toBe(false);
    expect(git(atom, 'branch', '--list', 'sa/guarded')).toBe('');
    expect(() => git(atom, 'cat-file', '-p', 'refs/sa/owners/sa/guarded')).toThrow(); // no ownership proof either
  });
});

describe('atomic branch + ownership transaction, and the guard right before it (rounds 3-4: #7, #17)', () => {
  /**
   * A git that logs every command, then runs the real one; die-after-<cmd>.flag makes it exit 1 right AFTER the real
   * command ran (the process "crashed" at that step boundary: its effect is durable, the caller never saw it succeed),
   * race.flag creates the branch behind the caller's back right before an update-ref.
   */
  const wrapper = (): string => {
    const script = join(root, 'git-wrap.mjs');
    writeFileSync(
      script,
      [
        "import { spawnSync } from 'node:child_process'; import { appendFileSync, existsSync } from 'node:fs'; import { join } from 'node:path';",
        'const args = process.argv.slice(2); const dir = process.env.WRAP_DIR;',
        "appendFileSync(join(dir, 'git.log'), args.join(' ') + '\\n');",
        "if (args[0] === 'update-ref' && existsSync(join(dir, 'race.flag'))) {",
        "  spawnSync('git', ['branch', 'sa/race', 'HEAD'], { stdio: 'ignore' }); // another client wins the race",
        '}',
        "const r = spawnSync('git', args, { stdio: 'inherit' });",
        "const key = args[0] === 'worktree' ? 'worktree-' + args[1] : args[0];",
        "if (existsSync(join(dir, 'die-after-' + key + '.flag'))) { process.stderr.write('simulated crash after ' + key); process.exit(1); }",
        'process.exit(r.status ?? 1);',
      ].join('\n'),
    );
    return script;
  };
  const cmds = (): string[] => (existsSync(join(root, 'git.log')) ? readFileSync(join(root, 'git.log'), 'utf8').split('\n').filter(Boolean) : []);
  const wrapped = (): WorktreeManager => new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [wrapper()] });
  const specs: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];
  const flag = (name: string, on: boolean): void => (on ? writeFileSync(join(root, name), '1') : rmSync(join(root, name), { force: true }));
  const hasRef = (ref: string): boolean => {
    try {
      git(atom, 'cat-file', '-p', ref);
      return true;
    } catch {
      return false;
    }
  };
  const branchExists = (b: string): boolean => git(atom, 'branch', '--list', b) !== '';
  beforeEach(() => {
    process.env.WRAP_DIR = root;
  });
  afterEach(() => {
    delete process.env.WRAP_DIR;
  });

  it('the guard runs right after the owner blob is written and right before the transaction; again right before the attach', async () => {
    const m = wrapped();
    const intent = await m.plan('imm', specs, 'T-imm');
    const seen: Array<{ before: string; next: () => string }> = [];
    await m.ensure('imm', specs, intent, {
      beforeCreate: () => {
        const at = cmds().length;
        seen.push({ before: cmds().at(-1) ?? '', next: () => cmds()[at] ?? '' });
      },
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.before).toMatch(/^config gc\.refs\/heads\/sa\/imm\.reflogExpireUnreachable never$/); // only harmless prep precedes it
    expect(seen[0]!.next()).toMatch(/^update-ref --create-reflog -m sa-create:T-imm:[0-9a-f]{40} --stdin/); // with the creation record
    expect(seen[1]!.before).toMatch(/^update-ref --create-reflog /);
    expect(seen[1]!.next()).toMatch(/^worktree add .*sa\/imm$/); // attach of the (now owned) branch, no -b
  });

  it('(a) a crash after the owner blob was written and before the transaction leaves no ref: the retry creates everything', async () => {
    const m = wrapped();
    const intent = await m.plan('ca', specs, 'T-ca');
    flag('die-after-hash-object.flag', true);
    await expect(m.ensure('ca', specs, intent)).rejects.toThrow(/simulated crash after hash-object/);
    expect(branchExists('sa/ca')).toBe(false);
    expect(hasRef('refs/sa/owners/sa/ca')).toBe(false);
    flag('die-after-hash-object.flag', false);
    const ws = await wrapped().ensure('ca', specs, intent);
    expect(git(atom, 'cat-file', '-p', 'refs/sa/owners/sa/ca')).toBe('T-ca');
    expect(existsSync(ws.worktrees['ROCm/ATOM']!.path)).toBe(true);
  });

  it('(b) a crash after the atomic transaction and before the worktree is attached leaves BOTH refs: the retry attaches, it is not stranded', async () => {
    const m = wrapped();
    const intent = await m.plan('cb', specs, 'T-cb');
    flag('die-after-update-ref.flag', true);
    await expect(m.ensure('cb', specs, intent)).rejects.toThrow(/simulated crash after update-ref/);
    expect(branchExists('sa/cb')).toBe(true); // before the fix: a branch without proof (or a proof without branch)
    expect(git(atom, 'cat-file', '-p', 'refs/sa/owners/sa/cb')).toBe('T-cb');
    expect(existsSync(join(root, 'wt', 'cb', 'ATOM'))).toBe(false);
    flag('die-after-update-ref.flag', false);
    let guards = 0;
    const ws = await wrapped().ensure('cb', specs, intent, { beforeCreate: () => void guards++ });
    expect(guards).toBe(1); // the attach is still guarded right before it
    expect(git(ws.worktrees['ROCm/ATOM']!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('sa/cb');
  });

  it('(b2) an interrupted launch right after update-ref still protects its reflog across normal Git maintenance before retry', async () => {
    const m = wrapped();
    const intent = await m.plan('cb2', specs, 'T-cb2');
    flag('die-after-update-ref.flag', true);
    await expect(m.ensure('cb2', specs, intent)).rejects.toThrow(/simulated crash after update-ref/);
    expect(branchExists('sa/cb2')).toBe(true);
    expect(existsSync(join(root, 'wt', 'cb2', 'ATOM'))).toBe(false);
    flag('die-after-update-ref.flag', false);
    // age the creation record by 200 days and run normal Git maintenance BEFORE the retry
    const reflogPath = join(atom, '.git', 'logs', 'refs', 'heads', 'sa', 'cb2');
    const oldEpoch = Math.floor(Date.now() / 1000) - 200 * 86_400;
    writeFileSync(reflogPath, readFileSync(reflogPath, 'utf8').replace(/\d{9,10} ([+-]\d{4})\t/g, `${oldEpoch} $1\t`));
    git(atom, 'reflog', 'expire', '--all');
    git(atom, 'gc', '--quiet');
    // a fresh WorktreeManager still attaches the genuine branch cleanly
    const ws = await wrapped().ensure('cb2', specs, intent);
    expect(git(ws.worktrees['ROCm/ATOM']!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('sa/cb2');
  });

  it('(c) a crash after the worktree was attached and before ensure returned: the retry recognizes its worktree and returns it', async () => {
    const m = wrapped();
    const intent = await m.plan('cc', specs, 'T-cc');
    flag('die-after-worktree-add.flag', true);
    await expect(m.ensure('cc', specs, intent)).rejects.toThrow(/simulated crash after worktree-add/);
    expect(existsSync(join(root, 'wt', 'cc', 'ATOM'))).toBe(true);
    flag('die-after-worktree-add.flag', false);
    let guards = 0;
    const ws = await wrapped().ensure('cc', specs, intent, { beforeCreate: () => void guards++ });
    expect(guards).toBe(0); // nothing is created: it is already there
    expect(ws.worktrees['ROCm/ATOM']!.path).toBe(join(root, 'wt', 'cc', 'ATOM'));
  });

  it('(d) another client creates the branch first: the transaction is rejected as a whole (no owner ref), and the foreign branch is never adopted', async () => {
    const m = wrapped();
    const intent = await m.plan('race', specs, 'T-race');
    flag('race.flag', true);
    await expect(m.ensure('race', specs, intent)).rejects.toThrow(/update-ref/);
    expect(hasRef('refs/sa/owners/sa/race')).toBe(false); // atomic: neither ref of the transaction exists
    expect(branchExists('sa/race')).toBe(true); // the foreign one
    expect(existsSync(join(root, 'wt', 'race', 'ATOM'))).toBe(false);
    flag('race.flag', false);
    await expect(wrapped().ensure('race', specs, intent)).rejects.toThrow(/carries no ownership proof/);
    expect(hasRef('refs/sa/owners/sa/race')).toBe(false);
  });
});

describe('Windows-safe directory names', () => {
  it('device names, forbidden characters and trailing dots are made safe', () => {
    expect(WorktreeManager.dirNames(['o/nul', 'o/CON.', 'o/a:b'])).toEqual({ 'o/nul': '_nul', 'o/CON.': '_CON', 'o/a:b': 'a_b' });
  });

  it('names that collide (also case-insensitively or after sanitizing) never share a directory', () => {
    const names = WorktreeManager.dirNames(['a/Lib', 'b/lib', 'c/other', 'd/x:y', 'e/x_y']);
    expect(names['c/other']).toBe('other');
    expect(new Set(Object.values(names).map((n) => n.toLowerCase())).size).toBe(5);
    expect(names['a/Lib']).toBe('a__Lib');
    expect(names['b/lib']).toBe('b__lib');
    expect(names['d/x:y']).not.toBe(names['e/x_y']);
  });
});

describe('#10 git processes are bounded and cancellable', () => {
  const slowGit = (): string => {
    const script = join(root, 'slow-git.mjs');
    writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(root, 'git.pid'))}, String(process.pid)); setInterval(() => {}, 1000);`);
    return script;
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (fn: () => boolean, ms = 10_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it('abort kills the git process in flight and refuses new ones', async () => {
    const m = new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [slowGit()] });
    const pending = m.plan('x', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-x').then(() => 'done', (e: Error) => e);
    await until(() => existsSync(join(root, 'git.pid')));
    const pid = Number(readFileSync(join(root, 'git.pid'), 'utf8'));
    expect(m.inFlight).toBe(1);
    await m.abort();
    const result = await pending; // settles because the git process was killed (it would run for ever otherwise)
    expect(result).toBeInstanceOf(WorktreeError);
    expect((result as Error).message).toMatch(/cancelled by shutdown/);
    expect(m.inFlight).toBe(0);
    await until(() => !alive(pid));
    await expect(m.plan('y', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-y')).rejects.toThrow(/shut down/);
  });

  it('abort kills the WHOLE tree of a git command (a hook child), and a kill that fails is reported and the process stays owned', async () => {
    const script = join(root, 'git-with-child.mjs');
    writeFileSync(
      script,
      `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
       writeFileSync(${JSON.stringify(join(root, 'git.pid'))}, String(process.pid));
       const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
       writeFileSync(${JSON.stringify(join(root, 'hook.pid'))}, String(c.pid));
       setInterval(() => {}, 1000);`,
    );
    const m = new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [script] });
    const pending = m.plan('x', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-x').then(() => 'done', (e: Error) => e);
    await until(() => existsSync(join(root, 'hook.pid')));
    const hook = Number(readFileSync(join(root, 'hook.pid'), 'utf8'));
    expect(alive(hook)).toBe(true);
    expect(await m.abort()).toEqual({ failures: [] });
    await pending;
    await until(() => !alive(hook)); // the hook child died with git (taskkill /T), it did not escape
    expect(m.inFlight).toBe(0);

    // a kill that fails is surfaced, and the process stays tracked until it is really gone
    rmSync(join(root, 'git.pid'), { force: true });
    const stuck = new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [slowGit()], taskkillPath: join(root, 'no-such-taskkill.exe') });
    const pending2 = stuck.plan('y', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-y').then(() => 'done', (e: Error) => e);
    await until(() => existsSync(join(root, 'git.pid')));
    const pid = Number(readFileSync(join(root, 'git.pid'), 'utf8'));
    try {
      const report = await stuck.abort();
      expect(report.failures.join('\n')).toMatch(/was not killed|still running/);
      expect(stuck.inFlight).toBe(1); // still owned, not forgotten
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
    await pending2;
    await until(() => stuck.inFlight === 0);
  });

  describe.skipIf(process.platform !== 'win32')('Windows Job Object containment of git subprocesses (round 4 #10)', () => {
    /**
     * A git whose intermediate process starts a DETACHED grandchild and exits at once; with waitForGrandchild the git
     * process exits too (after the grandchild exists) - so when git returns, neither git nor the intermediate process
     * is alive, only the grandchild is, and no parent link leads to it any more.
     */
    const forkingGit = (mode: 'exit' | 'hang' = 'exit'): string => {
      const script = join(root, 'git-forks.mjs');
      const pidFile = JSON.stringify(join(root, 'orphan.pid'));
      writeFileSync(
        join(root, 'git-mid.mjs'),
        [
          "import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';",
          "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); c.unref();",
          'writeFileSync(' + pidFile + ', String(c.pid));',
          'process.exit(0);',
        ].join('\n'),
      );
      writeFileSync(
        script,
        [
          "import { spawn } from 'node:child_process'; import { existsSync } from 'node:fs'; import { join } from 'node:path';",
          'if (!existsSync(' + pidFile + ')) {',
          "  spawn(process.execPath, [join(" + JSON.stringify(root) + ", 'git-mid.mjs')], { stdio: 'ignore' });",
          '  const t = Date.now(); while (!existsSync(' + pidFile + ') && Date.now() - t < 20000) {}',
          '}',
          mode === 'hang' ? 'setInterval(() => {}, 1000);' : 'process.exit(0);',
        ].join('\n'),
      );
      return script;
    };
    const orphan = (): number => Number(readFileSync(join(root, 'orphan.pid'), 'utf8'));
    const killQuietly = (pid: number): void => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const mk = (extra: Partial<ConstructorParameters<typeof WorktreeManager>[0]> = {}): WorktreeManager =>
      new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [forkingGit()], ...extra });
    const spec1: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];

    it('a detached grandchild is dead by the time git returns, although git AND its intermediate process exited before (no parent link, no table walk)', async () => {
      const m = mk();
      expect(await m.containment()).toBe('job-object');
      await m.plan('o', spec1, 'T-o').catch(() => undefined); // the fake git "succeeds": whatever plan makes of it
      const child = orphan();
      try {
        expect(alive(child)).toBe(false); // before the fix it was alive here, and abort() could not find it any more
        expect(m.inFlight).toBe(0);
        expect(await m.abort()).toEqual({ failures: [] });
      } finally {
        killQuietly(child);
      }
    });

    it('the kernel enforces it even when the helper itself dies: killing only the helper (no tree kill) takes the detached grandchild with it', async () => {
      const m = mk({ gitArgsPrefix: [forkingGit('hang')] });
      const pending = m.plan('h', spec1, 'T-h').then(() => 'done', (e: Error) => e);
      await until(() => existsSync(join(root, 'orphan.pid')) && readFileSync(join(root, 'orphan.pid'), 'utf8').length > 0, 30_000);
      const child = orphan();
      try {
        expect(alive(child)).toBe(true); // the git command is still running with its grandchild
        const [helper] = [...(m as unknown as { running: Set<{ pid: number }> }).running];
        process.kill(helper!.pid, 'SIGKILL'); // TerminateProcess of the helper alone: KILL_ON_JOB_CLOSE does the rest
        await pending;
        await until(() => !alive(child), 20_000);
      } finally {
        killQuietly(child);
        await m.abort();
      }
    });

    it('abort() of a command that is still running kills its tree including the detached grandchild', async () => {
      const m = mk({ gitArgsPrefix: [forkingGit('hang')] });
      const pending = m.plan('h2', spec1, 'T-h2').then(() => 'done', (e: Error) => e);
      await until(() => existsSync(join(root, 'orphan.pid')) && readFileSync(join(root, 'orphan.pid'), 'utf8').length > 0, 30_000);
      const child = orphan();
      try {
        expect(await m.abort()).toEqual({ failures: [] });
        await pending;
        await until(() => !alive(child), 20_000);
        expect(m.inFlight).toBe(0);
      } finally {
        killQuietly(child);
      }
    });

    it('a job that cannot be emptied is reported cleanly and kept: the command fails, and every abort() lists it (nothing is dropped)', async () => {
      const fake = join(root, 'leaky-helper.mjs');
      writeFileSync(fake, "process.stderr.write('SA-JOB-LEAK 2\\n'); process.exit(125);");
      const m = mk({ jobLauncher: { file: process.execPath, args: [fake] } });
      await expect(m.plan('leak', spec1, 'T-leak')).rejects.toThrow(/descendants could not be terminated/);
      const report = await m.abort();
      expect(report.failures.join('\n')).toMatch(/left processes that could not be terminated.*SA-JOB-LEAK 2/);
      expect((await m.abort()).failures).toHaveLength(1); // still reported by the next one
    });

    it('without a compiler Windows provisioning FAILS CLOSED: a clear error, and no uncontained git is ever started', async () => {
      const m = mk({ jobHelper: { cscPath: join(root, 'no-csc.exe'), cacheDir: join(root, 'jobcache') }, processTable: async () => [] });
      await expect(m.containment()).rejects.toThrow(/Job Object containment for git is required/);
      await expect(m.plan('nc', spec1, 'T-nc')).rejects.toThrow(/Job Object containment for git is required.*C# compiler was not found/);
      await expect(m.ensure('nc', spec1, { 'ROCm/ATOM': { branch: 'sa/nc', baseSha: 'a'.repeat(40), ticketId: 'T-nc', clone: realpathSync(atom) } })).rejects.toThrow(/Job Object containment/);
      expect(existsSync(join(root, 'orphan.pid'))).toBe(false); // the (forking) git fixture never ran: git was not spawned at all
      expect(m.inFlight).toBe(0);
      expect(existsSync(join(root, 'wt', 'nc', 'ATOM'))).toBe(false);
      expect(await m.abort()).toEqual({ failures: [] });
    });

    it('concurrent builds of the helper (several workers/daemons at once) never race: one complete exe, same path for everybody', async () => {
      const cacheDir = join(root, 'shared-cache');
      const mod = resolve(import.meta.dirname, '../../src/runtime/job-helper.ts').replaceAll('\\', '/');
      const one = (): Promise<string> =>
        new Promise((res, rej) => {
          execFile(
            process.execPath,
            ['-e', "import('file:///" + mod + "').then((m) => m.ensureJobHelper({ cacheDir: " + JSON.stringify(cacheDir) + " })).then((p) => console.log(p), (e) => { console.error(String(e)); process.exit(1); })"],
            { windowsHide: true, timeout: 240_000 },
            (err, stdout, stderr) => (err ? rej(new Error(stderr || err.message)) : res(stdout.trim())),
          );
        });
      const paths = await Promise.all([one(), one(), one(), one()]);
      expect(new Set(paths).size).toBe(1);
      const r = spawnSync(paths[0]!, [process.execPath, '-e', 'process.exit(5)'], { windowsHide: true });
      expect(r.status).toBe(5); // a complete, runnable helper that propagates the exit code
      expect(readdirSync(cacheDir).filter((f) => /\.(cs|tmp\.exe)$/.test(f))).toEqual([]); // no temp leftovers
    });
  });

  describe.skipIf(process.platform !== 'win32')('fallback containment without a Job Object: the process-table walk (round 3 #10)', () => {
    const forkingGit = (): string => {
      const script = join(root, 'git-forks.mjs');
      writeFileSync(
        script,
        [
          "import { spawn } from 'node:child_process'; import { existsSync, writeFileSync } from 'node:fs';",
          'const f = ' + JSON.stringify(join(root, 'orphan.pid')) + ';',
          "if (!existsSync(f)) { const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); c.unref(); writeFileSync(f, String(c.pid)); }",
          'process.exit(0);',
        ].join('\n'),
      );
      return script;
    };
    const orphan = (): number => Number(readFileSync(join(root, 'orphan.pid'), 'utf8'));
    const killQuietly = (pid: number): void => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const mk = (extra: Partial<ConstructorParameters<typeof WorktreeManager>[0]> = {}): WorktreeManager =>
      new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [forkingGit()], useJobObject: false, ...extra });
    const spec1: RepoSpec[] = [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }];

    it("abort finds the surviving child of an already-exited git command (via the dead parent's pid) and kills it", async () => {
      const m = mk();
      await m.plan('o', spec1, 'T-o').catch(() => undefined);
      expect(m.inFlight).toBe(0);
      const child = orphan();
      try {
        expect(alive(child)).toBe(true);
        expect(await m.abort()).toEqual({ failures: [] });
        await until(() => !alive(child), 20_000);
      } finally {
        killQuietly(child);
      }
    });

    it('a survivor that cannot be killed is reported; an unreadable process table is reported as unverified (ownership kept)', async () => {
      const stuck = mk({ taskkillPath: join(root, 'no-such-taskkill.exe') });
      await stuck.plan('o2', spec1, 'T-o2').catch(() => undefined);
      const child = orphan();
      try {
        const report = await stuck.abort();
        expect(report.failures.join('\n')).toMatch(new RegExp('descendant ' + child + ' of git process \\d+ (was not killed|is still running)'));
        expect(alive(child)).toBe(true);
        (stuck as unknown as { cfg: { processTable: unknown } }).cfg.processTable = async () => {
          throw new Error('access denied');
        };
        expect((await stuck.abort()).failures.join('\n')).toMatch(/process table could not be read/);
      } finally {
        killQuietly(child);
      }
    });

    it("a child created outside the git process's lifetime (a reused parent pid) is not touched", async () => {
      let rootPid = 0;
      const table = async () => [{ pid: 4_000_001, ppid: rootPid, commandLine: 'unrelated', startedAt: Date.now() + 3_600_000 }];
      const m = mk({ processTable: table, taskkillPath: join(root, 'no-such-taskkill.exe') });
      await m.plan('o3', spec1, 'T-o3').catch(() => undefined);
      rootPid = (m as unknown as { roots: Array<{ pid: number }> }).roots[0]!.pid;
      const child = orphan();
      try {
        expect(await m.abort()).toEqual({ failures: [] });
      } finally {
        killQuietly(child);
      }
    });

    it('no record is ever dropped: thousands of finished git commands keep their ownership until verified', async () => {
      const m = mk({ processTable: async () => [] });
      const roots = (): Array<{ pid: number }> => (m as unknown as { roots: Array<{ pid: number }> }).roots;
      for (let i = 0; i < 2_100; i++) roots().push({ pid: 5_000_000 + i, startedAt: 0, endedAt: 1 } as never);
      await m.plan('many', spec1, 'T-many').catch(() => undefined);
      try {
        expect(roots().length).toBeGreaterThan(2_100); // the old 2,000-entry cap would have discarded the oldest
        expect(await m.abort()).toEqual({ failures: [] }); // verified (nothing found): released
        expect(roots()).toHaveLength(0);
      } finally {
        killQuietly(orphan()); // the fallback leaves the fixture's detached child alone (the injected table is empty)
      }
    });
  });

  it('a git command that exceeds its time bound is killed and reported', async () => {
    const m = new WorktreeManager({ repos: { 'ROCm/ATOM': atom }, workspaceRoot: join(root, 'wt'), git: process.execPath, gitArgsPrefix: [slowGit()], gitTimeoutMs: 600 });
    await expect(m.plan('slow', [{ repo: 'ROCm/ATOM', baseRef: 'HEAD' }], 'T-slow')).rejects.toThrow(/timed out after 600 ms/);
    const pid = Number(readFileSync(join(root, 'git.pid'), 'utf8'));
    await until(() => !alive(pid));
    expect(m.inFlight).toBe(0);
  });
});
