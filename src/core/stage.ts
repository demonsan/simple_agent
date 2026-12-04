import { isActiveJobState, type Attention, type EndedKind, type RemoteJobState, type ReportState, type TicketStage } from './model';

export interface StageInput {
  ended?: { kind: EndedKind } | null;
  /** The latest Input delivery to the Worker failed. */
  deliveryFailed?: boolean;
  attention?: Attention | null;
  /**
   * `seq` is a stable, strictly increasing event sequence shared with `lastHumanMessageSeq`:
   * "after" must not depend on millisecond timestamps, which tie.
   */
  latestReport?: { state: ReportState; seq: number } | null;
  openPrCount?: number;
  /** Sequence of the latest human message to the ticket, if any. */
  lastHumanMessageSeq?: number | null;
  /** The ticket's remote jobs; `pending`/`running` ones keep it in `working/waiting_job`. */
  jobs?: ReadonlyArray<{ state: RemoteJobState }>;
  /** State of the latest Assignment; `null` when the ticket has none. */
  assignmentState?: 'pending' | 'running' | 'ended' | null;
  /** The Worker (or one of its subagents) is executing a turn. */
  turnActive?: boolean;
}

/** DESIGN.md §3.2: first matching row wins. */
export function computeStage(t: StageInput): TicketStage {
  if (t.ended) return 'ended';
  if (t.deliveryFailed) return 'person/delivery';
  if (t.attention) return 'person/answer';
  const report = t.latestReport ?? null;
  if (report?.state === 'ready' && (t.openPrCount ?? 0) > 0) return 'person/review';
  if (report && (report.state === 'blocked' || report.state === 'failed')) {
    const answered = t.lastHumanMessageSeq != null && t.lastHumanMessageSeq > report.seq;
    if (!answered) return report.state === 'blocked' ? 'person/blocked' : 'person/failed';
  }
  if ((t.jobs ?? []).some((j) => isActiveJobState(j.state))) return 'working/waiting_job';
  if (t.assignmentState == null || t.assignmentState === 'pending') return 'working/queued';
  if (report?.state === 'waiting' || !t.turnActive) return 'idle';
  return 'working';
}
