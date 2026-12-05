// Engine-level records: the M1 core values plus what the runtime needs around them (DESIGN.md §3.4 tickets row).
import type { CampaignBook, MetricLedger } from '../core/campaigns';
import type { GpuLeaseBook } from '../core/gpu-leases';
import type { IntakeState } from '../core/intake';
import type { ReportState, Ticket } from '../core/model';
import type { PolicyState } from '../core/policy';
import type { PrStack } from '../core/pr-stack';
import type { ProfileProposal, ProfileRegistry } from '../core/profiles';

export type InputKind =
  | 'assignment'
  | 'trigger'
  | 'answer'
  | 'steer'
  | 'note'
  | 'status_request'
  | 'policy-changed'
  | 'recovery'
  | 'retry'
  | 'gpu_granted'
  | 'gpu_expired';

/** One message queued for the ticket's Worker. Delivery is at-least-once, in `seq` order. */
export interface TicketInput {
  readonly id: string;
  readonly seq: number;
  readonly kind: InputKind;
  readonly text: string;
  readonly triggerId: string | null;
  /** Human messages may use the extra human-priority turn slot and steer a running turn. */
  readonly human: boolean;
  readonly createdAt: number;
  /**
   * Pi acknowledged the message over RPC. That is only an in-memory queue entry of the Worker process: it is
   * lost if the process dies before the message is taken into the session.
   */
  readonly acceptedAt: number | null;
  /** The assignment whose Pi process acknowledged it: only THAT assignment can ever confirm it. */
  readonly acceptedAssignmentId: string | null;
  /**
   * The ticket's `settleSeq` when it was accepted: a settle confirms only what was accepted before it. `null` on an
   * accepted input = its outcome is unknown (the prompt RPC timed out): no settle confirms it, only the session file.
   */
  readonly acceptedSeq: number | null;
  /** The message is durably part of the Worker's session (seen as a user message, or its run settled). */
  readonly deliveredAt: number | null;
}

export interface TicketReport {
  readonly seq: number;
  readonly state: ReportState;
  readonly summary: string;
  readonly humanAction: string | null;
  readonly prKeys: readonly string[];
  readonly replyToTriggerId: string | null;
  readonly at: number;
}

export interface RepoSpec {
  readonly repo: string;
  readonly baseRef: string;
}

export interface WorktreeInfo {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string;
}

/** What a ticket owns in one repo (recorded before the branch exists). */
export interface WorktreeOwnership {
  readonly branch: string;
  /** The exact commit the branch starts from. */
  readonly baseSha: string;
  /** The ticket the branch belongs to (also stamped into the clone's git config as the creation marker). */
  readonly ticketId: string;
  /** Canonical path of the source clone the intent was made for (a swapped clone is refused). */
  readonly clone: string;
}

export interface TicketExtra {
  readonly repoSpecs: readonly RepoSpec[];
  /** Router's short note for the first assignment (<= 30 words). */
  readonly note: string;
  readonly inputs: readonly TicketInput[];
  readonly reports: readonly TicketReport[];
  /** Strictly increasing sequence shared by inputs and reports ("after" never depends on timestamps). */
  readonly nextSeq: number;
  readonly lastHumanMessageSeq: number | null;
  readonly deliveryFailed: { readonly at: number; readonly error: string } | null;
  /** The Worker was executing a turn when last seen; drives crash/restart recovery. */
  readonly turnActive: boolean;
  /** Consecutive unexpected Worker exits; a crash loop stops relaunching. */
  readonly crashCount: number;
  /** Number of `agent_settled` events seen from the current line of Workers (fences delivery confirmation). */
  readonly settleSeq: number;
  /**
   * Recorded BEFORE a branch is created: repo -> the branch this ticket owns and the exact commit it starts from.
   * Only an owned branch is ever re-attached; a branch that exists without this record belongs to somebody else.
   */
  readonly worktreeIntent: Readonly<Record<string, WorktreeOwnership>>;
}

export interface TicketRecord {
  readonly core: Ticket;
  readonly workspaceDir: string | null;
  readonly worktrees: Readonly<Record<string, WorktreeInfo>>;
  /** Pi `--session-id`. */
  readonly sessionId: string;
  /** Resolved Pi session JSONL file (from `get_state`), used to resume an evicted or restarted Worker. */
  readonly sessionFile: string | null;
  readonly extra: TicketExtra;
}

export interface EngineState {
  readonly intake: IntakeState;
  readonly tickets: Readonly<Record<string, TicketRecord>>;
  readonly campaigns: CampaignBook;
  readonly ledger: MetricLedger;
  readonly profiles: ProfileRegistry;
  readonly profileProposals: readonly ProfileProposal[];
  readonly policy: PolicyState;
  readonly prStack: PrStack;
  readonly leases: GpuLeaseBook;
}

export type ReceiptStatus = 'waiting' | 'sent' | 'dropped';

export interface Receipt {
  id: string;
  ticketId: string | null;
  channelKey: string;
  purpose: string;
  text: string;
  status: ReceiptStatus;
  createdAt: number;
}

/** Effect kinds the engine enqueues (DESIGN.md §3.4 effects.kind). */
export const EFFECT = {
  assessment: 'assessment',
  launch: 'launch',
  delivery: 'delivery',
  teardown: 'teardown',
  gpuGrant: 'gpu_grant',
} as const;

export class EngineError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'conflict' | 'unsupported',
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}
