import { describe, expect, it } from 'vitest';
import { CampaignError, recordMetric, setCampaignStatus, upsertCampaign, type CampaignInput } from '../../src/core/campaigns';
import { seedProfiles } from '../../src/core/profiles';
import { acceptTicket, createMandate } from '../../src/core/tickets';
import { prKey, upsertPr } from '../../src/core/pr-stack';

const input = (over: Partial<CampaignInput> = {}): CampaignInput => ({
  id: 'dsv41-agentx-mi355',
  name: 'DSV4.1 on MI355X',
  model: 'deepseek-ai/DeepSeek-V4.1-Flash',
  hardware: 'MI355X (gfx950)',
  repos: ['ROCm/ATOM', 'coderfeli/plugin_poc'],
  matrix: [
    { point: 'TP4-c16', baseline: { tps: 100 }, target: { tps: 150 } },
    { point: 'DEP8-c512', baseline: { tps: 900 }, target: { tps: 1200 } },
  ],
  ...over,
});

describe('Campaign model', () => {
  it('creates an active campaign and updates it while keeping createdAt and status', () => {
    const created = upsertCampaign({}, input(), 10);
    expect(created.campaign).toMatchObject({ status: 'active', createdAt: 10, updatedAt: 10, repos: ['ROCm/ATOM', 'coderfeli/plugin_poc'] });
    const paused = setCampaignStatus(created.book, 'dsv41-agentx-mi355', 'paused', 20);
    const updated = upsertCampaign(paused, input({ name: 'renamed' }), 30);
    expect(updated.campaign).toMatchObject({ name: 'renamed', status: 'paused', createdAt: 10, updatedAt: 30 });
  });

  it('is detached from the input and deeply frozen', () => {
    const i = input();
    const { campaign } = upsertCampaign({}, i, 1);
    (i.repos as string[]).push('x/y');
    (i.matrix[0]!.target as Record<string, number>).tps = 1;
    expect(campaign.repos).toEqual(['ROCm/ATOM', 'coderfeli/plugin_poc']);
    expect(campaign.matrix[0]!.target.tps).toBe(150);
    expect(() => (campaign.repos as string[]).push('z')).toThrow(TypeError);
    expect(() => ((campaign.matrix[0]!.baseline as Record<string, number>).tps = 0)).toThrow(TypeError);
  });

  it('validates ids, duplicate points and non-finite targets; unknown campaign status change fails', () => {
    expect(() => upsertCampaign({}, input({ id: ' ' }), 1)).toThrow(CampaignError);
    expect(() => upsertCampaign({}, input({ matrix: [input().matrix[0]!, input().matrix[0]!] }), 1)).toThrow(/duplicate/);
    expect(() => upsertCampaign({}, input({ matrix: [{ point: 'p', baseline: { x: Number.NaN }, target: {} }] }), 1)).toThrow(/non-finite/);
    expect(() => setCampaignStatus({}, 'nope', 'paused', 1)).toThrow(/not found/);
    expect(() => setCampaignStatus({}, 'constructor', 'paused', 1)).toThrow(/not found/);
  });
});

describe('metric ledger', () => {
  const { book } = upsertCampaign({}, input(), 1);

  it('appends free-form metrics tied to a campaign, ticket and job', () => {
    const l1 = recordMetric(book, [], {
      id: 'm1',
      campaignId: 'dsv41-agentx-mi355',
      ticketId: 'T1',
      jobId: 'job-1',
      point: 'TP4-c16',
      repoCommits: { 'ROCm/ATOM': 'abc123' },
      metrics: { throughput: 1234.5, ttft_p90: 0.3, brand_new_metric: { nested: [1, 2] } },
      passedAccuracy: true,
      now: 5,
    });
    expect(l1).toHaveLength(1);
    expect(l1[0]).toMatchObject({ campaignId: 'dsv41-agentx-mi355', ticketId: 'T1', jobId: 'job-1', passedAccuracy: true, isAntiPattern: false });
    expect(l1[0]!.metrics).toEqual({ throughput: 1234.5, ttft_p90: 0.3, brand_new_metric: { nested: [1, 2] } });
    const l2 = recordMetric(book, l1, { id: 'm2', point: 'TP4-c16', repoCommits: {}, metrics: {}, isAntiPattern: true, note: 'op-level win, e2e flat', now: 6 });
    expect(l2).toHaveLength(2);
    expect(l2[1]).toMatchObject({ campaignId: null, isAntiPattern: true, note: 'op-level win, e2e flat' });
    expect(() => ((l2[0] as { point: string }).point = 'x')).toThrow(TypeError);
  });

  it('rejects an unknown campaign and a duplicate id', () => {
    expect(() => recordMetric(book, [], { id: 'm', campaignId: 'nope', point: 'p', repoCommits: {}, metrics: {}, now: 1 })).toThrow(/not found/);
    const l = recordMetric(book, [], { id: 'm', point: 'p', repoCommits: {}, metrics: {}, now: 1 });
    expect(() => recordMetric(book, l, { id: 'm', point: 'p', repoCommits: {}, metrics: {}, now: 2 })).toThrow(/exists/);
  });

  it('snapshots metrics: later edits of the caller object do not leak in', () => {
    const metrics: Record<string, unknown> = { tps: 1 };
    const l = recordMetric(book, [], { id: 'm', point: 'p', repoCommits: {}, metrics, now: 1 });
    metrics.tps = 999;
    expect(l[0]!.metrics).toEqual({ tps: 1 });
  });
});

describe('free-form metrics must be finite, acyclic JSON', () => {
  const { book } = upsertCampaign({}, input(), 1);
  const rec = (metrics: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    recordMetric(book, [], { id: 'm', point: 'p', repoCommits: {}, metrics, now: 1, ...extra });

  it.each([
    ['a Map (would serialize as {})', { stats: new Map([['tps', 1]]) }],
    ['a Set', { s: new Set([1]) }],
    ['a Date', { at: new Date(0) }],
    ['NaN', { tps: Number.NaN }],
    ['Infinity', { tps: Number.POSITIVE_INFINITY }],
    ['an undefined value', { tps: undefined }],
    ['a nested class instance', { deep: { list: [new (class X {})()] } }],
  ])('rejects %s with a CampaignError', (_n, metrics) => {
    expect(() => rec(metrics)).toThrow(CampaignError);
    expect(() => rec(metrics)).toThrow(/unsupported value/);
  });

  it('rejects a bad repoCommits value and a non-finite timestamp', () => {
    expect(() => rec({}, { repoCommits: { 'ROCm/ATOM': new Map() } })).toThrow(CampaignError);
    expect(() => rec({}, { now: Number.NaN })).toThrow(CampaignError);
  });

  it('what is stored equals what a JSON round trip returns, and is deeply frozen', () => {
    const ledger = rec({ tps: 1.5, nested: { list: [1, 2, { k: 'v' }] }, flag: false, none: null });
    expect(JSON.parse(JSON.stringify(ledger[0]))).toEqual(ledger[0]);
    expect(() => ((ledger[0]!.metrics.nested as { list: unknown[] }).list as unknown[]).push(3)).toThrow(TypeError);
  });

  it('campaign targets must be JSON-faithful too', () => {
    expect(() => upsertCampaign({}, input({ repos: [new Map() as never] }), 1)).toThrow(CampaignError);
    expect(() => upsertCampaign({}, input(), Number.NaN)).toThrow(CampaignError);
  });
});

describe('campaign associations', () => {
  it('a Ticket and a PR node can reference the campaign', () => {
    const { book } = upsertCampaign({}, input(), 1);
    const t = acceptTicket(
      seedProfiles(1),
      { id: 'T1', title: 't', shortName: 's', decisionId: 'd', now: 1, campaignId: 'dsv41-agentx-mi355', mandate: createMandate({ policyVersion: 'h', strength: 'explicit' }) },
      book,
    );
    expect(t.campaignId).toBe('dsv41-agentx-mi355');
    const { stack } = upsertPr(
      {},
      { prKey: prKey('ROCm/ATOM', 1), repo: 'ROCm/ATOM', number: 1, ticketId: 'T1', campaignId: 'dsv41-agentx-mi355', headBranch: 'h', baseBranch: 'b', headSha: 's', state: 'open', ciState: 'unknown', reviewState: 'none', dependsOn: [] },
    );
    expect(stack['ROCm/ATOM#1']).toMatchObject({ campaignId: 'dsv41-agentx-mi355', headBranch: 'h', baseBranch: 'b' });
  });
});
