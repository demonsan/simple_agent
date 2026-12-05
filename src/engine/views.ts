// Read-model projections shared by the CLI/API and the Router/Worker `sa_read` tool.
import type { TicketStage } from '../core/model';
import { computeStage } from '../core/stage';
import type { EngineState, TicketRecord } from './types';

export const openPrKeys = (s: EngineState, ticketId: string): string[] =>
  Object.values(s.prStack)
    .filter((p) => p.ticketId === ticketId && (p.state === 'open' || p.state === 'draft'))
    .map((p) => p.prKey);

export function ticketStage(s: EngineState, rec: TicketRecord): TicketStage {
  const report = rec.extra.reports.at(-1);
  return computeStage({
    ended: rec.core.ended,
    deliveryFailed: rec.extra.deliveryFailed !== null,
    attention: rec.core.attention,
    latestReport: report ? { state: report.state, seq: report.seq } : null,
    openPrCount: openPrKeys(s, rec.core.id).length,
    lastHumanMessageSeq: rec.extra.lastHumanMessageSeq,
    jobs: [], // remote jobs arrive with M3
    assignmentState: rec.core.assignments.at(-1)?.state ?? null,
    turnActive: rec.extra.turnActive,
  });
}

export interface TicketSummary {
  id: string;
  title: string;
  shortName: string;
  stage: TicketStage;
  campaignId: string | null;
  profile: string;
  repos: readonly string[];
  updatedAt: number;
}

export function ticketSummary(s: EngineState, rec: TicketRecord): TicketSummary {
  return {
    id: rec.core.id,
    title: rec.core.title,
    shortName: rec.core.shortName,
    stage: ticketStage(s, rec),
    campaignId: rec.core.campaignId,
    profile: `${rec.core.workerProfileId}@${rec.core.workerProfileRevision}`,
    repos: rec.core.repos,
    updatedAt: rec.core.updatedAt,
  };
}

export function ticketDetail(s: EngineState, rec: TicketRecord): Record<string, unknown> {
  const c = rec.core;
  const report = rec.extra.reports.at(-1) ?? null;
  return {
    ...ticketSummary(s, rec),
    decisionId: c.decisionId,
    mandate: c.mandate,
    attention: c.attention,
    ended: c.ended,
    assignments: c.assignments,
    workspaceDir: rec.workspaceDir,
    worktrees: rec.worktrees,
    sessionId: rec.sessionId,
    sessionFile: rec.sessionFile,
    latestReport: report,
    deliveryFailed: rec.extra.deliveryFailed,
    pendingInputs: rec.extra.inputs.filter((i) => i.deliveredAt === null).length,
    openPrs: openPrKeys(s, c.id),
    turnActive: rec.extra.turnActive,
    createdAt: c.createdAt,
  };
}

/** Stages that need a person (DESIGN.md §3.2 attention classification). */
export const needsPerson = (stage: TicketStage): boolean => stage.startsWith('person/');
