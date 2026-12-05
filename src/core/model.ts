// Domain types (DESIGN.md §3.3). Pure data: no I/O anywhere under src/core.
import type { DeepReadonly } from './immutable';

export type TicketStage =
  | 'ended'
  | 'person/delivery'
  | 'person/answer'
  | 'person/review'
  | 'person/blocked'
  | 'person/failed'
  | 'working/waiting_job'
  | 'working/queued'
  | 'idle'
  | 'working';

export type EndedKind = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped';
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped';

export type Trigger = DeepReadonly<{
  id: string;
  sourceId: string;
  externalId: string;
  /** Canonical thread key `<source>:<id>`; owns the Trigger. */
  primaryThread: string;
  /** Other Threads that see the same Trigger as read-only context (never queued for their Evals). */
  relatedThreads: string[];
  human: boolean;
  actor: string;
  createdAt: number;
  payload: unknown;
}>;

export type DecisionKind = 'accept' | 'attach' | 'stop' | 'ignore' | 'unavailable';

export type Decision = DeepReadonly<{
  id: string;
  threadKey: string;
  evalId: string;
  kind: DecisionKind;
  triggerIds: string[];
  policyVersion: string;
  reason: unknown;
  dismissed: boolean;
  createdAt: number;
}>;

export interface Mandate {
  readonly policyVersion: string;
  readonly strength: 'explicit' | 'inferred';
  readonly repos: readonly string[];
  readonly pathScopes: readonly string[];
  readonly allowedActions: readonly string[];
  readonly stopConditions: readonly string[];
  /** Repos a human's own words named in the creating request: the only thing that opens a `mandate_only` repo. */
  readonly humanNamedRepos?: readonly string[];
}

export interface Attention {
  readonly question: string;
  readonly raisedAt: number;
}

export type AssignmentState = 'pending' | 'running' | 'ended';

export interface Assignment {
  readonly id: string;
  readonly state: AssignmentState;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly endReason?: string;
}

export interface Ticket {
  readonly id: string;
  readonly campaignId: string | null;
  readonly title: string;
  readonly shortName: string;
  /** Locked at accept; later profile revisions only affect new tickets. */
  readonly workerProfileId: string;
  readonly workerProfileRevision: number;
  readonly repos: readonly string[];
  readonly decisionId: string;
  readonly mandate: Mandate;
  readonly attention: Attention | null;
  readonly ended: { readonly kind: EndedKind; readonly at: number; readonly reason?: string } | null;
  readonly assignments: readonly Assignment[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PRNode {
  prKey: string; // "ROCm/ATOM#3961"
  repo: string;
  number: number;
  ticketId: string | null;
  campaignId: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  headSha: string | null;
  /** Number of head-SHA changes observed so far; gives every change a stable sequence id. */
  headChanges: number;
  state: 'open' | 'merged' | 'closed' | 'draft';
  ciState: 'unknown' | 'pending' | 'passing' | 'failing';
  reviewState: 'none' | 'changes_requested' | 'approved';
  dependsOn: string[];
}

export type GpuLeaseState = 'queued' | 'active' | 'releasing' | 'released' | 'expired';

export type RemoteJobState = 'pending' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';

/** A job that still occupies its Worker's wait: DESIGN.md §3.2 "queued / running" is `pending` / `running` here. */
export const isActiveJobState = (s: RemoteJobState): boolean => s === 'pending' || s === 'running';

export interface RemoteJob {
  id: string;
  ticketId: string;
  leaseId?: string;
  targetId: string;
  slotName?: string;
  kind: string; // free-form, e.g. "optest", "bench_900s"
  runId: string;
  state: RemoteJobState;
  exitCode?: number;
  summary?: Record<string, unknown>; // free-form JSON
}
