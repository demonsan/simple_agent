import { deepFreeze, own, type DeepReadonly } from './immutable';
import type { TriggerInput } from './intake';
import type { PRNode } from './model';

// Cross-repo PR dependency graph and upstream-change ripple (DESIGN.md §3.1 PRNode, §6.1 github source).

export type PrStack = Readonly<Record<string, DeepReadonly<PRNode>>>;

export class PrStackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrStackError';
  }
}

export const prKey = (repo: string, number: number): string => `${repo}#${number}`;

/** What a source observed about a PR. `headChanges` is maintained here, not supplied. */
export type PrObservation = Omit<PRNode, 'headChanges' | 'campaignId' | 'headBranch' | 'baseBranch'> &
  Partial<Pick<PRNode, 'campaignId' | 'headBranch' | 'baseBranch'>>;

export type DependencyReason = 'merged' | 'head_sha_changed';

export interface PrDependencyPayload {
  type: 'pr_dependency_updated';
  reason: DependencyReason;
  upstream: string;
  downstream: string;
  ticketId: string;
  headSha: string | null;
}

export type PrDependencyTrigger = TriggerInput & { payload: PrDependencyPayload };

function reachable(stack: PrStack, from: string, target: string, seen = new Set<string>()): boolean {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return (own(stack, from)?.dependsOn ?? []).some((d) => reachable(stack, d, target, seen));
}

function trigger(
  reason: DependencyReason,
  eventId: string,
  upstream: DeepReadonly<PRNode>,
  downstream: DeepReadonly<PRNode>,
): PrDependencyTrigger {
  return {
    sourceId: 'github',
    // `eventId` is a stable per-upstream event id (`merged` or the head-change sequence number), so a
    // re-reported event dedups while a later change back to an earlier SHA is a new notification.
    // The recipient binding (ticket id) is part of the identity: when the downstream PR is reassigned to a
    // new Ticket, that Ticket's notification must not be swallowed as the previous Ticket's duplicate.
    externalId: `pr_dependency_updated:${upstream.prKey}:${eventId}:${downstream.prKey}:${downstream.ticketId}`,
    primaryThread: `github:${downstream.prKey}`,
    human: false,
    actor: 'github',
    payload: {
      type: 'pr_dependency_updated',
      reason,
      upstream: upstream.prKey,
      downstream: downstream.prKey,
      ticketId: downstream.ticketId!,
      headSha: upstream.headSha,
    },
  };
}

/**
 * Insert/update a PR node. Returns one `pr_dependency_updated` trigger input per direct downstream PR that
 * has a ticket when:
 *  - an upstream PR becomes `merged` (including when first seen already merged, so links recorded before
 *    the upstream was observed are reconciled), or its head SHA changes (every change has its own sequence
 *    id, so A -> B -> C -> B notifies three times);
 *  - this PR is a downstream whose (new) dependency is already merged.
 * External ids are deterministic: re-reporting the same event is deduplicated by intake.
 */
export function upsertPr(stack: PrStack, obs: PrObservation): { stack: PrStack; triggers: PrDependencyTrigger[] } {
  for (const dep of obs.dependsOn) {
    if (dep === obs.prKey || reachable(stack, dep, obs.prKey)) {
      throw new PrStackError(`dependency ${dep} -> ${obs.prKey} would create a cycle`);
    }
  }
  const prev = own(stack, obs.prKey);
  // An observation without a head SHA (API hiccup, partial payload) says nothing about the head: keep the last
  // known SHA, and compare the next known one against it, so A -> (unknown) -> B is still a change and
  // A -> (unknown) -> A is not. The very first known SHA is not a change.
  const observedSha = obs.headSha ?? null;
  const lastKnown = prev?.headSha ?? null;
  const headChanged = lastKnown !== null && observedSha !== null && lastKnown !== observedSha;
  const node: DeepReadonly<PRNode> = deepFreeze({
    ...obs,
    headSha: observedSha ?? lastKnown,
    campaignId: obs.campaignId ?? null,
    headBranch: obs.headBranch ?? null,
    baseBranch: obs.baseBranch ?? null,
    dependsOn: [...obs.dependsOn],
    headChanges: (prev?.headChanges ?? 0) + (headChanged ? 1 : 0),
  });
  const next: PrStack = Object.freeze({ ...stack, [node.prKey]: node });

  const triggers: PrDependencyTrigger[] = [];
  let upstreamEvent: { reason: DependencyReason; eventId: string } | null = null;
  if (node.state === 'merged' && prev?.state !== 'merged') upstreamEvent = { reason: 'merged', eventId: 'merged' };
  else if (headChanged) upstreamEvent = { reason: 'head_sha_changed', eventId: `head#${node.headChanges}:${node.headSha}` };
  if (upstreamEvent) {
    for (const down of Object.values(stack)) {
      if (down.dependsOn.includes(node.prKey) && down.ticketId) {
        triggers.push(trigger(upstreamEvent.reason, upstreamEvent.eventId, node, down));
      }
    }
  }
  if (node.ticketId) {
    for (const dep of node.dependsOn) {
      const up = own(next, dep);
      const isNewLink = !prev || !prev.dependsOn.includes(dep) || prev.ticketId !== node.ticketId;
      if (up?.state === 'merged' && isNewLink) triggers.push(trigger('merged', 'merged', up, node));
    }
  }
  return { stack: next, triggers };
}
