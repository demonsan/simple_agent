import { deepFreeze, own, snapshotJson, type DeepReadonly } from './immutable';

// Campaign model and metric ledger (DESIGN.md §3.1, §3.3, §3.4 metric_records).

export type CampaignStatus = 'active' | 'paused' | 'completed';

export type Campaign = DeepReadonly<{
  id: string;
  name: string;
  model: string;
  hardware: string;
  repos: string[];
  matrix: Array<{
    point: string;
    baseline: Record<string, number>;
    target: Record<string, number>;
  }>;
  status: CampaignStatus;
  createdAt: number;
  updatedAt: number;
}>;

export type CampaignBook = Readonly<Record<string, Campaign>>;

/** Free-form: metric names and `kind`-like fields are never enumerated. */
export type MetricRecord = DeepReadonly<{
  id: string;
  campaignId: string | null;
  ticketId: string | null;
  jobId: string | null;
  point: string;
  repoCommits: Record<string, string>;
  metrics: Record<string, unknown>;
  passedAccuracy: boolean | null;
  isAntiPattern: boolean;
  note: string | null;
  createdAt: number;
}>;

export class CampaignError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CampaignError';
  }
}

export interface CampaignInput {
  id: string;
  name: string;
  model: string;
  hardware: string;
  repos: readonly string[];
  matrix: ReadonlyArray<{
    point: string;
    baseline: Readonly<Record<string, number>>;
    target: Readonly<Record<string, number>>;
  }>;
}

const nonEmpty = (v: string, what: string): void => {
  if (typeof v !== 'string' || v.trim() === '') throw new CampaignError(`${what} must be a non-empty string`);
};

/** Create (status `active`) or update a Campaign; update keeps `createdAt` and `status`. */
export function upsertCampaign(book: CampaignBook, input: CampaignInput, now: number): { book: CampaignBook; campaign: Campaign } {
  nonEmpty(input.id, 'campaign id');
  nonEmpty(input.name, 'campaign name');
  const points = new Set<string>();
  for (const row of input.matrix) {
    nonEmpty(row.point, 'matrix point');
    if (points.has(row.point)) throw new CampaignError(`duplicate matrix point ${row.point}`);
    points.add(row.point);
    for (const v of [...Object.values(row.baseline), ...Object.values(row.target)]) {
      if (!Number.isFinite(v)) throw new CampaignError(`matrix point ${row.point} has a non-finite metric`);
    }
  }
  const prev = own(book, input.id);
  const campaign = snapshotJson(
    {
      id: input.id,
      name: input.name,
      model: input.model,
      hardware: input.hardware,
      repos: [...input.repos],
      matrix: input.matrix.map((r) => ({ point: r.point, baseline: { ...r.baseline }, target: { ...r.target } })),
      status: (prev?.status ?? 'active') as CampaignStatus,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    },
    (m) => new CampaignError(`campaign ${input.id}: ${m}`),
  );
  return { book: deepFreeze({ ...book, [input.id]: campaign }), campaign };
}

export function setCampaignStatus(book: CampaignBook, id: string, status: CampaignStatus, now: number): CampaignBook {
  const c = own(book, id);
  if (!c) throw new CampaignError(`campaign ${id} not found`);
  if (!Number.isFinite(now)) throw new CampaignError('now must be finite');
  return deepFreeze({ ...book, [id]: { ...c, status, updatedAt: now } });
}

export type MetricLedger = readonly MetricRecord[];

export interface MetricInput {
  id: string;
  campaignId?: string | null;
  ticketId?: string | null;
  jobId?: string | null;
  point: string;
  repoCommits: Readonly<Record<string, string>>;
  metrics: Readonly<Record<string, unknown>>;
  passedAccuracy?: boolean | null;
  isAntiPattern?: boolean;
  note?: string | null;
  now: number;
}

/** Append a ledger record. A referenced Campaign must exist; the metric fields stay free-form JSON. */
export function recordMetric(book: CampaignBook, ledger: MetricLedger, input: MetricInput): MetricLedger {
  nonEmpty(input.id, 'metric id');
  nonEmpty(input.point, 'metric point');
  if (ledger.some((m) => m.id === input.id)) throw new CampaignError(`metric ${input.id} exists`);
  const campaignId = input.campaignId ?? null;
  if (campaignId !== null && !own(book, campaignId)) throw new CampaignError(`campaign ${campaignId} not found`);
  // metrics are free-form but must be finite, acyclic JSON: a Map would be stored as {} by serialization
  const record: MetricRecord = snapshotJson(
    {
      id: input.id,
      campaignId,
      ticketId: input.ticketId ?? null,
      jobId: input.jobId ?? null,
      point: input.point,
      repoCommits: { ...input.repoCommits },
      metrics: { ...input.metrics },
      passedAccuracy: input.passedAccuracy ?? null,
      isAntiPattern: input.isAntiPattern ?? false,
      note: input.note ?? null,
      createdAt: input.now,
    },
    (m) => new CampaignError(`metric ${input.id}: ${m}`),
  );
  return deepFreeze([...ledger, record]);
}
