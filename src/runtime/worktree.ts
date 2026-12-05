// Per-ticket multi-repo git worktrees (DESIGN.md §3.1 Ticket, §8.3 M2).
//   <workspaceRoot>/<short_name>/<repo dir>   one worktree per requested repo, branch `sa/<short_name>`
// created from the exact base commit that was recorded as the ticket's OWNERSHIP INTENT before the branch existed.
//  - `plan` resolves each base ref to a commit and refuses a branch that already exists (it is somebody else's);
//    the engine persists the result; only then does `ensure` create the branch.
//  - `ensure` is idempotent for what the ticket owns (a retried launch finds its worktree or re-attaches its own
//    branch) and never touches the source clone's own checkout; worktrees are kept after the ticket ends.
//  - every git process is tracked, bounded in time and cancellable (`abort`), so shutdown never leaves one behind.
//    On Windows each one runs inside a Job Object (`job-helper.ts`): nothing it started, however deep and even after
//    git and its intermediate processes exited, outlives the command.
//  - ownership of a branch is a git-side proof created in the SAME atomic ref transaction as the branch itself:
//    `refs/sa/owners/<branch>` -> a blob holding the ticket id (`git update-ref --stdin`), before the worktree is attached.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { safeSegment, shortHash } from '../core/names';
import type { RepoSpec, WorktreeInfo, WorktreeOwnership } from '../engine/types';
import { descendantsOf, systemProcessTable, type ProcInfo, type ProcessTable } from './proc-table';
import { ensureJobHelper, JOB_LEAK_MARKER, type JobHelperOptions } from './job-helper';
import { killProcessTree } from './rpc-client';

export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeError';
  }
}

export interface WorktreeConfig {
  /** Repo name (e.g. `ROCm/ATOM`) -> local clone path (absolute; `loadConfig` resolves relative ones against the state dir). */
  repos: Readonly<Record<string, string>>;
  /** Parent of every ticket workspace (absolute). */
  workspaceRoot: string;
  git?: string;
  /** Arguments put before every git argument (tests drive a fake `git` through `node script.mjs`). */
  gitArgsPrefix?: readonly string[];
  /** Upper bound of one git command (default 120 s); the process tree is killed when it is exceeded. */
  gitTimeoutMs?: number;
  /** Override of taskkill.exe (tests simulate a failing kill). */
  taskkillPath?: string;
  /** The OS process table: the FALLBACK containment (no Job Object), read at shutdown to find what a finished git command left behind. */
  processTable?: ProcessTable;
  /**
   * Windows: git ALWAYS runs inside a Job Object, and when the helper cannot be built or loaded provisioning fails
   * closed (no uncontained git is ever started). `false` is an explicit opt-out that exists only so the process-table
   * fallback (the only containment elsewhere) can be unit-tested on Windows; the daemon never sets it.
   */
  useJobObject?: boolean;
  /** Where/how the Job Object helper is compiled (tests). */
  jobHelper?: JobHelperOptions;
  /** Replaces the compiled helper (tests simulate a helper that cannot empty its job). Run as `file ...args git ...`. */
  jobLauncher?: { file: string; args?: readonly string[] };
}

/** How a git command is wrapped: the Job Object helper (`file args... git ...`). */
interface Launcher {
  file: string;
  args: string[];
}

/** A git process this manager started. Its descendants (hook, filter, credential helper) can outlive it. */
interface GitRoot {
  pid: number;
  startedAt: number;
  /** null while it runs. */
  endedAt: number | null;
}

/** How long after/before a git process's lifetime a child's creation still counts as its own (clock and CIM resolution). */
const LIFETIME_SLACK_MS = 2_000;

export interface Workspace {
  workspaceDir: string;
  worktrees: Record<string, WorktreeInfo>;
}

/**
 * What a ticket owns in a repo: its branch, the exact commit it starts from, the ticket, and the canonical clone
 * path. The branch's git-side ownership proof is `refs/sa/owners/<branch>` (a blob holding the ticket id), created in
 * the same atomic ref transaction as the branch: that proof, not a mere resemblance to the base commit, is what makes
 * an existing branch re-attachable.
 */
export type WorktreeIntent = WorktreeOwnership;

const OWNER_NS = 'refs/sa/owners/';
const CREATE_TAG = 'sa-create:';
const ownerRef = (branch: string): string => `${OWNER_NS}${branch}`;

interface GitResult {
  stdout: string;
  stderr: string;
}

const norm = (p: string): string => resolve(p).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

export const branchFor = (shortName: string): string => `sa/${shortName}`;

export class WorktreeManager {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly running = new Set<ChildProcess>();
  /**
   * Process-table containment (non-Windows, or the explicit test opt-out): every git process started and not yet verified descendant-free (cleared by
   * `abort`). Never capped: dropping a record would drop the ownership of whatever it left behind.
   */
  private roots: GitRoot[] = [];
  /** Commands whose Job Object could not be emptied: reported by every `abort` for as long as this manager lives. */
  private readonly leaks: string[] = [];
  private helper: Promise<Launcher | null> | null = null;
  private aborted = false;

  constructor(private readonly cfg: WorktreeConfig) {}

  /** Number of git processes still owned: in flight, or killed unsuccessfully (never forgotten). */
  get inFlight(): number {
    return this.running.size;
  }

  /**
   * Shutdown: kills every git process tree in flight, refuses new ones, and reports what could not be verified gone.
   * A process whose kill failed stays tracked (`inFlight`).
   */
  async abort(): Promise<{ failures: string[] }> {
    this.aborted = true;
    const failures: string[] = [];
    await Promise.all(
      [...this.running].map(async (c) => {
        if (!c.pid) return;
        const r = await killProcessTree(c.pid, this.cfg.taskkillPath);
        if (!r.ok) failures.push(`git process ${c.pid} was not killed (${r.error})`);
      }),
    );
    const end = Date.now() + 5_000;
    while (this.running.size > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    for (const c of this.running) if (!failures.some((f) => f.includes(String(c.pid)))) failures.push(`git process ${c.pid} is still running`);
    failures.push(...this.leaks, ...(await this.reapDescendants()));
    return { failures };
  }

  /**
   * How descendants of git commands are contained: a kernel Job Object (Windows), or a process table walk at shutdown
   * (other platforms, or the explicit test opt-out). Rejects on Windows when the Job Object helper cannot be provided.
   */
  async containment(): Promise<'job-object' | 'process-table'> {
    return (await this.launcher()) ? 'job-object' : 'process-table';
  }

  private launcher(): Promise<Launcher | null> {
    if (process.platform !== 'win32' || this.cfg.useJobObject === false) return Promise.resolve(null);
    const custom = this.cfg.jobLauncher;
    this.helper ??= custom
      ? Promise.resolve({ file: custom.file, args: [...(custom.args ?? [])] })
      : ensureJobHelper(this.cfg.jobHelper).then(
          (file) => ({ file, args: [] }),
          (err: unknown) => {
            this.helper = null; // not remembered: the next command tries again
            // FAIL CLOSED: a process-table walk cannot find a detached grandchild once its parents are gone, so git is not started without a Job Object
            throw new WorktreeError(`Windows Job Object containment for git is required but its helper could not be built or loaded: ${err instanceof Error ? err.message : String(err)}`);
          },
        );
    return this.helper;
  }

  /**
   * The git process itself is gone when its callback fires, but a child it started (a hook, a filter, a credential
   * helper) can live on. Windows keeps a dead parent's pid in `ParentProcessId`, so one table read still finds them:
   * every direct child of a git process that was created during that process's lifetime (a reused pid starts its
   * children later) and everything below it is killed, and ownership is released only when the table shows them gone.
   * An unreadable table means "unknown": reported, ownership kept.
   */
  private async reapDescendants(): Promise<string[]> {
    if (this.roots.length === 0) return [];
    const read = this.cfg.processTable ?? systemProcessTable;
    let table: ProcInfo[];
    try {
      table = await read();
    } catch (err) {
      return [`the process table could not be read: descendants of ${this.roots.length} git process(es) are unverified (${String(err)})`];
    }
    const failures: string[] = [];
    const collect = async (tbl: readonly ProcInfo[]): Promise<Map<number, GitRoot>> => {
      const owners = new Map<number, GitRoot>();
      for (const root of this.roots) {
        for (const kid of tbl.filter((p) => p.ppid === root.pid && this.isChildOf(root, p))) {
          owners.set(kid.pid, root);
          for (const d of descendantsOf(kid.pid, tbl)) owners.set(d.pid, root);
        }
      }
      owners.delete(process.pid);
      return owners;
    };
    const found = await collect(table);
    const killed = new Set<number>();
    await Promise.all(
      [...found.keys()].map(async (pid) => {
        if (killed.has(pid)) return;
        const r = await killProcessTree(pid, this.cfg.taskkillPath);
        if (!r.ok) failures.push(`descendant ${pid} of git process ${found.get(pid)!.pid} was not killed (${r.error})`);
        killed.add(pid);
      }),
    );
    if (found.size > 0) {
      // verify with a fresh read: only a table that no longer lists them proves they are gone
      let after: ProcInfo[];
      try {
        after = await read();
      } catch (err) {
        failures.push(`the process table could not be re-read: ${found.size} descendant(s) of git processes are unverified (${String(err)})`);
        return failures;
      }
      const still = new Set(after.map((p) => p.pid));
      for (const [pid, root] of found) {
        if (still.has(pid) && !failures.some((f) => f.includes(`descendant ${pid} `))) failures.push(`descendant ${pid} of git process ${root.pid} is still running`);
      }
    }
    if (failures.length === 0) this.roots = []; // verified descendant-free: nothing left to own
    return failures;
  }

  private isChildOf(root: GitRoot, p: ProcInfo): boolean {
    if (p.startedAt === undefined) return true; // a table without creation times (tests, non-Windows): parent links only
    return p.startedAt >= root.startedAt - LIFETIME_SLACK_MS && p.startedAt <= (root.endedAt ?? Date.now()) + LIFETIME_SLACK_MS;
  }

  private async git(cwd: string, args: string[], allowFail = false, input?: string): Promise<GitResult & { code: number }> {
    if (this.aborted) throw new WorktreeError('the worktree manager was shut down');
    const helper = await this.launcher();
    return this.spawnGit(cwd, args, allowFail, input, helper);
  }

  /** One git process. With a Job Object helper the command runs inside the job and the helper returns only when the job is empty. */
  private spawnGit(cwd: string, args: string[], allowFail: boolean, input: string | undefined, helper: Launcher | null): Promise<GitResult & { code: number }> {
    if (this.aborted) return Promise.reject(new WorktreeError('the worktree manager was shut down'));
    const timeoutMs = this.cfg.gitTimeoutMs ?? 120_000;
    const gitArgs = [...(this.cfg.gitArgsPrefix ?? []), ...args];
    return new Promise((resolveP, reject) => {
      let timedOut = false;
      let root: GitRoot | undefined;
      const child = execFile(
        helper ? helper.file : (this.cfg.git ?? 'git'),
        helper ? [...helper.args, this.cfg.git ?? 'git', ...gitArgs] : gitArgs,
        { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, rawStderr) => {
          clearTimeout(timer);
          if (root) root.endedAt = Date.now();
          this.running.delete(child); // the callback fires when the process is gone: one that could not be killed stays owned until then
          let stderr = rawStderr;
          if (helper && stderr.includes(JOB_LEAK_MARKER)) {
            // the job could not be emptied: reported by every abort() from now on (never dropped), and this command fails
            const detail = `git ${args.join(' ')} in ${cwd}: ${stderr.trim().split('\n').find((l) => l.includes(JOB_LEAK_MARKER)) ?? JOB_LEAK_MARKER}`;
            this.leaks.push(`a git command left processes that could not be terminated (${detail})`);
            return reject(new WorktreeError(`${detail}: its descendants could not be terminated`));
          }
          stderr = stderr.trim();

          if (timedOut) return reject(new WorktreeError(`git ${args.join(' ')} in ${cwd} timed out after ${timeoutMs} ms`));
          if (this.aborted && err) return reject(new WorktreeError(`git ${args.join(' ')} was cancelled by shutdown`));
          const code = err ? ((err as { code?: number | string }).code === undefined ? 1 : Number((err as { code?: number | string }).code)) : 0;
          if (err && !allowFail) {
            reject(new WorktreeError(`git ${args.join(' ')} failed in ${cwd}: ${(stderr || err.message).trim()}`));
            return;
          }
          resolveP({ stdout, stderr, code: Number.isNaN(code) ? 1 : code });
        },
      );
      this.running.add(child);
      if (!helper && child.pid) {
        // no Job Object: owned beyond its own exit, what it leaves running is found (and killed) at shutdown
        root = { pid: child.pid, startedAt: Date.now(), endedAt: null };
        this.roots.push(root);
      }
      if (input !== undefined) child.stdin?.end(input);
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) void killProcessTree(child.pid, this.cfg.taskkillPath);
      }, timeoutMs);
      timer.unref();
    });
  }

  /** Serializes work on one source clone: concurrent `git worktree add` calls on a repo contend for its lock files. */
  private exclusive<T>(source: string, fn: () => Promise<T>): Promise<T> {
    const key = norm(source);
    const next = (this.chains.get(key) ?? Promise.resolve()).then(fn, fn);
    this.chains.set(key, next.catch(() => undefined));
    return next;
  }

  /**
   * Worktree directory name per repo: the last path segment made Windows-safe (no forbidden characters, no device
   * names, no trailing dots). Names that collide case-insensitively (or after sanitizing) get the owner and a
   * short hash of the full repo name, so two different repos never share a directory.
   */
  static dirNames(repos: readonly string[]): Record<string, string> {
    const last = (r: string): string => r.split('/').filter(Boolean).at(-1) ?? r;
    const base = Object.fromEntries(repos.map((r) => [r, safeSegment(last(r))]));
    const count = new Map<string, number>();
    for (const r of repos) count.set(base[r]!.toLowerCase(), (count.get(base[r]!.toLowerCase()) ?? 0) + 1);
    const out: Record<string, string> = {};
    const used = new Set<string>();
    for (const r of repos) {
      let name = (count.get(base[r]!.toLowerCase()) ?? 0) > 1 ? safeSegment(r.replaceAll('/', '__')) : base[r]!;
      if (used.has(name.toLowerCase())) name = `${name}-${shortHash(r)}`;
      used.add(name.toLowerCase());
      out[r] = name;
    }
    return out;
  }

  private sourceOf(repo: string): string {
    const source = Object.hasOwn(this.cfg.repos, repo) ? this.cfg.repos[repo] : undefined;
    if (!source) throw new WorktreeError(`repo ${repo} has no configured local clone`);
    if (!existsSync(source)) throw new WorktreeError(`clone of ${repo} not found at ${source}`);
    return source;
  }

  /**
   * Resolves each requested base ref to a commit and refuses a branch name that is already taken: an existing
   * `sa/<short_name>` branch was not created for this ticket. The result is the ownership intent to persist
   * BEFORE `ensure` creates anything.
   */
  async plan(shortName: string, specs: readonly RepoSpec[], ticketId: string): Promise<Record<string, WorktreeIntent>> {
    const branch = branchFor(shortName);
    const intent: Record<string, WorktreeIntent> = {};
    for (const spec of specs) {
      const source = this.sourceOf(spec.repo);
      await this.exclusive(source, async () => {
        const exists = (await this.git(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], true)).code === 0;
        const owner = await this.ownerOf(source, branch);
        if (owner !== null && owner !== ticketId) throw new WorktreeError(`branch name ${branch} in ${spec.repo} is owned by another ticket (${owner})`);
        // a branch this very ticket already created (an interrupted creation: proof AND creation record) is resumed from
        // the base it was really created at, any other existing one is somebody else's
        let resumedBase: string | null = null;
        if (exists) {
          const created = await this.creationOf(source, branch);
          if (owner !== ticketId || !created || created.ticketId !== ticketId) {
            throw new WorktreeError(`branch ${branch} already exists in ${spec.repo}: it was not created for this ticket, refusing to take it over`);
          }
          resumedBase = created.baseSha;
        }
        const sha = await this.git(source, ['rev-parse', '--verify', '--quiet', `${spec.baseRef}^{commit}`], true);
        if (sha.code !== 0 || !sha.stdout.trim()) throw new WorktreeError(`base ref "${spec.baseRef}" does not exist in ${spec.repo} (${source})`);
        intent[spec.repo] = { branch, baseSha: resumedBase ?? sha.stdout.trim(), ticketId, clone: realpathSync(source) };
      });
    }
    return intent;
  }

  /**
   * Creates (or re-attaches) the worktrees. `beforeCreate` runs immediately before each `git worktree add`: the daemon
   * re-checks the policy and the assignment there, so a change during the (slow) planning is honoured; it throws to
   * refuse, and then nothing is created or stamped.
   */
  async ensure(
    shortName: string,
    specs: readonly RepoSpec[],
    intent: Readonly<Record<string, WorktreeIntent>>,
    opts: { beforeCreate?: () => void | Promise<void> } = {},
  ): Promise<Workspace> {
    const workspaceDir = join(this.cfg.workspaceRoot, shortName);
    mkdirSync(workspaceDir, { recursive: true });
    const dirs = WorktreeManager.dirNames(specs.map((s) => s.repo));
    const worktrees: Record<string, WorktreeInfo> = {};
    for (const spec of specs) {
      const own = Object.hasOwn(intent, spec.repo) ? intent[spec.repo] : undefined;
      if (!own) throw new WorktreeError(`no recorded branch ownership for ${spec.repo}: call plan() and persist its result first`);
      worktrees[spec.repo] = await this.ensureOne(spec, own, join(workspaceDir, dirs[spec.repo]!), opts.beforeCreate);
    }
    return { workspaceDir, worktrees };
  }

  private async ensureOne(spec: RepoSpec, own: WorktreeIntent, path: string, beforeCreate?: () => void | Promise<void>): Promise<WorktreeInfo> {
    const source = this.sourceOf(spec.repo);
    const { branch, baseSha, ticketId } = own;
    if (realpathSync(source) !== own.clone) {
      throw new WorktreeError(`the clone of ${spec.repo} is not the one this ticket's branch was planned for (${own.clone}): refusing`);
    }
    const refusal = (): Promise<string | null> => this.ownershipRefusal(source, branch, ticketId, baseSha);
    return this.exclusive(source, async () => {
      await this.git(source, ['worktree', 'prune']); // forget worktrees whose directory was deleted
      const list = await this.worktrees(source);
      const here = list.find((w) => norm(w.path) === norm(path));
      const info: WorktreeInfo = { path, branch, baseRef: spec.baseRef };
      if (here) {
        if (here.branch !== `refs/heads/${branch}`) {
          throw new WorktreeError(`${path} is already a worktree of ${spec.repo} on ${here.branch ?? 'a detached HEAD'}, not ${branch}`);
        }
        const why = await refusal();
        if (why) throw new WorktreeError(`${path} is on ${branch}, which ${why}: refusing`);
        await this.protectReflog(source, branch);
        return info;
      }
      if (existsSync(path) && readdirSync(path).length > 0) {
        throw new WorktreeError(`${path} exists and is not a worktree of ${spec.repo}`);
      }
      const elsewhere = list.find((w) => w.branch === `refs/heads/${branch}`);
      if (elsewhere) throw new WorktreeError(`branch ${branch} of ${spec.repo} is already checked out at ${elsewhere.path}`);
      const exists = (await this.git(source, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], true)).code === 0;
      if (exists) {
        // An existing branch is ours ONLY if its ownership proof (the ref created in the same atomic transaction as the
        // branch) names this ticket; resembling the base commit proves nothing (it could be created after planning, or
        // live in a swapped clone). A retry after a crash between the transaction and the attach, or after the worktree
        // dir was lost, keeps the branch's work, and its history must still contain the recorded base.
        const why = await refusal();
        if (why) throw new WorktreeError(`branch ${branch} of ${spec.repo} exists but ${why}: refusing to adopt it`);
        const ok = (await this.git(source, ['merge-base', '--is-ancestor', baseSha, `refs/heads/${branch}`], true)).code === 0;
        if (!ok) throw new WorktreeError(`branch ${branch} of ${spec.repo} does not descend from the recorded base ${baseSha}: not re-attaching it`);
        await beforeCreate?.(); // nothing is awaited between this and the spawn of `git worktree add`
        await this.git(source, ['worktree', 'add', path, branch]);
        await this.protectReflog(source, branch);
      } else {
        // 1. the owner blob (`<ticketId>\n`) and reflog retention: harmless before any ref exists, and ensures the
        //    creation record is already protected even if provisioning stops right after the ref transaction
        const owner = await this.ownerOf(source, branch);
        if (owner !== null && owner !== ticketId) throw new WorktreeError(`branch name ${branch} in ${spec.repo} is owned by another ticket (${owner})`);
        const blob = (await this.git(source, ['hash-object', '-w', '--stdin'], false, `${ticketId}\n`)).stdout.trim();
        await this.protectReflog(source, branch);
        // 2. the guard, right before the first ref is written
        await beforeCreate?.();
        // 3. the branch AND its ownership proof in ONE atomic ref transaction: if another client created the branch
        //    first, git rejects the whole transaction and neither ref exists; if we stop after it, both exist
        const tx = ['start', `create refs/heads/${branch} ${baseSha}`, ...(owner === null ? [`create ${ownerRef(branch)} ${blob}`] : []), 'prepare', 'commit', ''];
        // (-m / --create-reflog: the branch's OLDEST reflog entry records who created it and from which commit; the owner
        //  ref alone would survive a `git branch -D` and bless a branch recreated later)
        await this.git(source, ['update-ref', '--create-reflog', '-m', `${CREATE_TAG}${ticketId}:${baseSha}`, '--stdin'], false, tx.join('\n'));
        // 4. attach (the worktree add of an owned branch, the same step a retry takes)
        await beforeCreate?.();
        await this.git(source, ['worktree', 'add', path, branch]);
      }
      return info;
    });
  }

  /** Protect this branch's reflog creation record from normal Git reflog expiry (default 90 days / `git gc`). */
  private async protectReflog(source: string, branch: string): Promise<void> {
    await this.git(source, ['config', `gc.refs/heads/${branch}.reflogExpire`, 'never']);
    await this.git(source, ['config', `gc.refs/heads/${branch}.reflogExpireUnreachable`, 'never']);
  }

  /**
   * Why this branch is NOT provably this ticket's (null = it is): both the ownership proof ref must name the ticket AND
   * the oldest reflog entry of the branch must be the creation record written by the atomic transaction
   * (`sa-create:<ticketId>:<baseSha>` on commit <baseSha>). A stale proof left behind by `git branch -D` does not
   * match the creation record of a branch somebody recreated afterwards (that one has no such entry).
   */
  private async ownershipRefusal(source: string, branch: string, ticketId: string, baseSha: string): Promise<string | null> {
    if ((await this.ownerOf(source, branch)) !== ticketId) return `carries no ownership proof for ticket ${ticketId}`;
    const created = await this.creationOf(source, branch);
    if (!created || created.ticketId !== ticketId || created.baseSha !== baseSha || created.sha !== baseSha) {
      return `has an ownership proof for ticket ${ticketId} but no matching creation record (the branch was recreated after the proof was written, or its reflog is gone)`;
    }
    return null;
  }

  /** The creation record: the OLDEST reflog entry of the branch, if it is one written by this tool. */
  private async creationOf(source: string, branch: string): Promise<{ sha: string; ticketId: string; baseSha: string } | null> {
    const r = await this.git(source, ['reflog', 'show', '--format=%H%x00%gs', `refs/heads/${branch}`], true);
    if (r.code !== 0) return null;
    const last = r.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean).at(-1); // newest first: the last line is the oldest
    if (!last) return null;
    const [sha, subject] = last.split('\0');
    const m = new RegExp('^' + CREATE_TAG + '(.+):([0-9a-f]{40,64})$').exec(subject ?? '');
    return sha && m ? { sha, ticketId: m[1]!, baseSha: m[2]! } : null;
  }

  /** The ticket id in the branch's ownership proof (`refs/sa/owners/<branch>`), or null when there is none. */
  private async ownerOf(source: string, branch: string): Promise<string | null> {
    const r = await this.git(source, ['cat-file', '-p', ownerRef(branch)], true);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async worktrees(source: string): Promise<Array<{ path: string; branch: string | null }>> {
    const out = (await this.git(source, ['worktree', 'list', '--porcelain'])).stdout;
    const list: Array<{ path: string; branch: string | null }> = [];
    for (const block of out.split(/\r?\n\r?\n/)) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      if (!path) continue;
      list.push({ path, branch: /^branch (.+)$/m.exec(block)?.[1] ?? null });
    }
    return list;
  }
}
