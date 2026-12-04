import { describe, expect, it } from 'vitest';
import { isActiveJobState, type RemoteJobState } from '../../src/core/model';
import { computeStage, type StageInput } from '../../src/core/stage';

const base: StageInput = { assignmentState: 'running', turnActive: true };

describe('computeStage (DESIGN.md §3.2, first match wins)', () => {
  it.each<[string, StageInput, string]>([
    ['ended', { ...base, ended: { kind: 'merged' } }, 'ended'],
    ['delivery failure', { ...base, deliveryFailed: true }, 'person/delivery'],
    ['attention', { ...base, attention: { question: 'q?', raisedAt: 1 } }, 'person/answer'],
    ['ready + open PR', { ...base, latestReport: { state: 'ready', seq: 1 }, openPrCount: 1 }, 'person/review'],
    ['blocked', { ...base, latestReport: { state: 'blocked', seq: 1 } }, 'person/blocked'],
    ['failed', { ...base, latestReport: { state: 'failed', seq: 1 } }, 'person/failed'],
    ['pending remote job', { ...base, turnActive: false, jobs: [{ state: 'pending' }] }, 'working/waiting_job'],
    ['running remote job', { ...base, turnActive: false, jobs: [{ state: 'running' }] }, 'working/waiting_job'],
    ['no assignment', { turnActive: false, assignmentState: null }, 'working/queued'],
    ['pending assignment', { assignmentState: 'pending' }, 'working/queued'],
    ['waiting report', { ...base, latestReport: { state: 'waiting', seq: 1 } }, 'idle'],
    ['no active turn', { assignmentState: 'running', turnActive: false }, 'idle'],
    ['running turn', base, 'working'],
  ])('%s', (_name, input, stage) => {
    expect(computeStage(input)).toBe(stage);
  });

  it('only pending/running jobs keep a ticket in working/waiting_job (shared typed predicate)', () => {
    const states: RemoteJobState[] = ['pending', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled'];
    expect(states.filter(isActiveJobState)).toEqual(['pending', 'running']);
    for (const state of states) {
      const stage = computeStage({ ...base, jobs: [{ state }] });
      expect(stage === 'working/waiting_job', state).toBe(isActiveJobState(state));
    }
  });

  it('ready without an open PR is not person/review', () => {
    expect(computeStage({ ...base, latestReport: { state: 'ready', seq: 1 }, openPrCount: 0 })).toBe('working');
  });

  it('blocked/failed clears once a human message arrived after the report, by event sequence', () => {
    const report = { state: 'blocked' as const, seq: 10 };
    expect(computeStage({ ...base, latestReport: report, lastHumanMessageSeq: 5 })).toBe('person/blocked');
    expect(computeStage({ ...base, latestReport: report, lastHumanMessageSeq: 11 })).toBe('working');
  });

  it('a report and a human message in the same millisecond are ordered by sequence, not by timestamp', () => {
    // Both events carry the same wall-clock time; only seq says which came later.
    const reportFirst = { state: 'blocked' as const, seq: 7 };
    expect(computeStage({ ...base, latestReport: reportFirst, lastHumanMessageSeq: 8 })).toBe('working');
    expect(computeStage({ ...base, latestReport: reportFirst, lastHumanMessageSeq: 6 })).toBe('person/blocked');
    expect(computeStage({ ...base, latestReport: reportFirst, lastHumanMessageSeq: 7 })).toBe('person/blocked');
  });

  it('priority: ended > delivery > answer > review > blocked > waiting_job > queued', () => {
    const all: StageInput = {
      ended: { kind: 'stopped' },
      deliveryFailed: true,
      attention: { question: 'q', raisedAt: 1 },
      latestReport: { state: 'ready', seq: 1 },
      openPrCount: 2,
      jobs: [{ state: 'running' }],
      assignmentState: 'pending',
    };
    expect(computeStage(all)).toBe('ended');
    expect(computeStage({ ...all, ended: null })).toBe('person/delivery');
    expect(computeStage({ ...all, ended: null, deliveryFailed: false })).toBe('person/answer');
    expect(computeStage({ ...all, ended: null, deliveryFailed: false, attention: null })).toBe('person/review');
    expect(computeStage({ ...all, ended: null, deliveryFailed: false, attention: null, latestReport: null })).toBe(
      'working/waiting_job',
    );
    expect(
      computeStage({ ...all, ended: null, deliveryFailed: false, attention: null, latestReport: null, jobs: [] }),
    ).toBe('working/queued');
  });
});
