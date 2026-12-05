import { own } from './immutable';
import type { Mandate } from './model';
import type { PolicyContent } from './policy';

// The one place that decides whether a ticket may write a repository (DESIGN.md §5.1, §3.1 Mandate).
// Used when a ticket is accepted AND again immediately before every side effect that follows (creating a
// worktree, spawning or resuming the Worker), so a policy that was tightened in between takes effect.

export type RepoAuthorization = { ok: true } | { ok: false; reason: string };

export function authorizeRepo(
  policy: Pick<PolicyContent, 'repoRules'>,
  mandate: Pick<Mandate, 'strength' | 'repos' | 'humanNamedRepos'>,
  repo: string,
): RepoAuthorization {
  const rule = own(policy.repoRules, repo);
  if (!rule) return { ok: false, reason: `policy gives no write access to ${repo} (no rule: read-only)` };
  switch (rule.defaultAccess) {
    case 'read_only':
      return { ok: false, reason: `policy gives no write access to ${repo} (read_only)` };
    case 'mandate_only':
      // Only a human's OWN words open a mandate_only repository: the request must explicitly name the repo. A repo
      // list the Router chose by itself, even for an all-human batch, is not authorization.
      return mandate.strength === 'explicit' && mandate.repos.includes(repo) && (mandate.humanNamedRepos ?? []).includes(repo)
        ? { ok: true }
        : { ok: false, reason: `${repo} is mandate_only: the human's request must explicitly name it` };
    case 'worktree_branch_pr':
      return { ok: true };
  }
}

/**
 * Does `text` name exactly the repository `repo` (e.g. `org/lib`)? The identifier must stand alone: `org/library`,
 * `my-org/lib` and `org/lib/sub` do not name `org/lib`, while punctuation after it (`org/lib.`, `(org/lib)`) does.
 */
export function namesRepo(text: string, repo: string): boolean {
  if (!repo) return false;
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_-])(?![./][A-Za-z0-9_-])`).test(text);
}
