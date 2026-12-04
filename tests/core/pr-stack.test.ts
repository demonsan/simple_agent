import { describe, expect, it } from 'vitest';
import { emptyIntake, ingest } from '../../src/core/intake';
import { PrStackError, prKey, upsertPr, type PrObservation, type PrStack } from '../../src/core/pr-stack';

const pr = (repo: string, number: number, extra: Partial<PrObservation> = {}): PrObservation => ({
  prKey: prKey(repo, number),
  repo,
  number,
  ticketId: null,
  headSha: 'sha1',
  state: 'open',
  ciState: 'unknown',
  reviewState: 'none',
  dependsOn: [],
  ...extra,
});

const ATOM = 'ROCm/ATOM#3961';
const POC = 'coderfeli/plugin_poc#173';
const POC2 = 'coderfeli/plugin_poc#174';

function stack(): PrStack {
  let s: PrStack = {};
  s = upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up' })).stack;
  s = upsertPr(s, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] })).stack;
  return s;
}

describe('PR stack ripple', () => {
  it('upstream merge triggers the downstream PR ticket', () => {
    const { triggers, stack: next } = upsertPr(stack(), pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }));
    expect(next[ATOM]!.state).toBe('merged');
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      sourceId: 'github',
      primaryThread: `github:${POC}`,
      human: false,
      payload: { type: 'pr_dependency_updated', reason: 'merged', upstream: ATOM, downstream: POC, ticketId: 'T-down' },
    });
  });

  it('upstream head SHA change (force-push / rebase) triggers downstream', () => {
    const { triggers } = upsertPr(stack(), pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha: 'sha2' }));
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.payload).toMatchObject({ reason: 'head_sha_changed', headSha: 'sha2', ticketId: 'T-down' });
  });

  it('no trigger for unrelated updates, first sighting, or an unchanged SHA', () => {
    const s = stack();
    expect(upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', ciState: 'passing' })).triggers).toEqual([]);
    expect(upsertPr({}, pr('ROCm/ATOM', 1, { state: 'open' })).triggers).toEqual([]);
    // a downstream's own change does not ripple to its upstream
    expect(upsertPr(s, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM], headSha: 'sha9' })).triggers).toEqual([]);
  });

  it('fans out to every direct downstream with a ticket, skips ones without', () => {
    let s = stack();
    s = upsertPr(s, pr('coderfeli/plugin_poc', 174, { ticketId: 'T-down2', dependsOn: [ATOM] })).stack;
    s = upsertPr(s, pr('coderfeli/plugin_poc', 175, { ticketId: null, dependsOn: [ATOM] })).stack;
    s = upsertPr(s, pr('coderfeli/plugin_poc', 176, { ticketId: 'T-far', dependsOn: [POC] })).stack; // indirect
    const { triggers } = upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }));
    expect(triggers.map((t) => t.payload.downstream).sort()).toEqual([POC, POC2]);
  });

  it('trigger external ids are deterministic, so intake dedups a re-reported event', () => {
    const t1 = upsertPr(stack(), pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' })).triggers[0]!;
    const t2 = upsertPr(stack(), pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' })).triggers[0]!;
    const a = ingest(emptyIntake(), t1, 'tr1', 1);
    expect(ingest(a.state, t2, 'tr2', 2).duplicate).toBe(true);
    const rebased = upsertPr(stack(), pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha: 'sha2' })).triggers[0]!;
    expect(ingest(a.state, rebased, 'tr3', 3).duplicate).toBe(false);
  });

  it('rejects dependency cycles', () => {
    expect(() => upsertPr(stack(), pr('ROCm/ATOM', 3961, { dependsOn: [POC] }))).toThrow(PrStackError);
    expect(() => upsertPr({}, pr('ROCm/ATOM', 1, { dependsOn: ['ROCm/ATOM#1'] }))).toThrow(PrStackError);
  });

  it('carries campaign and branch data on the node and freezes it', () => {
    const { stack: s } = upsertPr(
      {},
      pr('ROCm/ATOM', 1, { campaignId: 'dsv41', headBranch: 'feat/x', baseBranch: 'main' }),
    );
    expect(s['ROCm/ATOM#1']).toMatchObject({ campaignId: 'dsv41', headBranch: 'feat/x', baseBranch: 'main', headChanges: 0 });
    expect(upsertPr({}, pr('ROCm/ATOM', 2)).stack['ROCm/ATOM#2']).toMatchObject({ campaignId: null, headBranch: null, baseBranch: null });
    expect(() => ((s['ROCm/ATOM#1'] as { state: string }).state = 'merged')).toThrow(TypeError);
    expect(() => (s['ROCm/ATOM#1']!.dependsOn as string[]).push('x')).toThrow(TypeError);
  });
});

describe('notification identity (A -> B -> C -> B head sequence, first observation)', () => {
  it('every head change is its own notification, even when it returns to an earlier SHA', () => {
    let s = stack(); // upstream head = sha1
    let intake = emptyIntake();
    const notified: string[] = [];
    let n = 0;
    for (const sha of ['shaB', 'shaC', 'shaB']) {
      const r = upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha: sha }));
      s = r.stack;
      expect(r.triggers).toHaveLength(1);
      const ing = ingest(intake, r.triggers[0]!, `tr${++n}`, n);
      intake = ing.state;
      if (!ing.duplicate) notified.push(sha);
    }
    // three transitions, three accepted notifications (the second "shaB" is not swallowed as a duplicate)
    expect(notified).toEqual(['shaB', 'shaC', 'shaB']);
    expect(s[ATOM]!.headChanges).toBe(3);
    // re-reporting the very same observation changes nothing
    expect(upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha: 'shaB' })).triggers).toEqual([]);
  });

  it('replaying the same observation history from scratch yields the same external ids (idempotent)', () => {
    const run = () => {
      let s = stack();
      const ids: string[] = [];
      for (const sha of ['shaB', 'shaC', 'shaB']) {
        const r = upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha: sha }));
        s = r.stack;
        ids.push(...r.triggers.map((t) => t.externalId));
      }
      return ids;
    };
    expect(run()).toEqual(run());
    expect(new Set(run()).size).toBe(3);
  });

  it('a downstream recorded before its upstream was seen is notified when the upstream first appears merged', () => {
    // B (downstream) is known first; its upstream A has never been observed
    const first = upsertPr({}, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] }));
    expect(first.triggers).toEqual([]);
    const { triggers } = upsertPr(first.stack, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }));
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.payload).toMatchObject({ reason: 'merged', upstream: ATOM, downstream: POC, ticketId: 'T-down' });
  });

  it('a new downstream link to an already merged upstream is reconciled once', () => {
    const merged = upsertPr({}, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' })).stack;
    const link = upsertPr(merged, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] }));
    expect(link.triggers).toHaveLength(1);
    expect(link.triggers[0]!.payload).toMatchObject({ reason: 'merged', downstream: POC });
    // an unrelated update of the same downstream does not re-notify
    expect(upsertPr(link.stack, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM], ciState: 'passing' })).triggers).toEqual([]);
    // and the merge notification has the same id whichever side reports it first
    const a = upsertPr({}, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] }));
    const b = upsertPr(a.stack, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }));
    expect(b.triggers[0]!.externalId).toBe(link.triggers[0]!.externalId);
  });

  it('a downstream that only now gets its ticket is notified about an already merged upstream', () => {
    const s = upsertPr(
      upsertPr({}, pr('ROCm/ATOM', 3961, { state: 'merged' })).stack,
      pr('coderfeli/plugin_poc', 173, { ticketId: null, dependsOn: [ATOM] }),
    );
    expect(s.triggers).toEqual([]);
    const adopted = upsertPr(s.stack, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] }));
    expect(adopted.triggers).toHaveLength(1);
  });
});

describe('incomplete observations (no head SHA) do not erase the last known head', () => {
  const up = (headSha: string | null, extra: Partial<PrObservation> = {}) => pr('ROCm/ATOM', 3961, { ticketId: 'T-up', headSha, ...extra });
  const base = (): PrStack => upsertPr({}, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-down', dependsOn: [ATOM] })).stack;

  it('A -> null -> B emits exactly one notification (for B), and remembers B', () => {
    let s = upsertPr(base(), up('A')).stack;
    const gap = upsertPr(s, up(null));
    expect(gap.triggers).toEqual([]);
    expect(gap.stack[ATOM]!.headSha).toBe('A'); // the unknown observation did not overwrite it
    const b = upsertPr(gap.stack, up('B'));
    expect(b.triggers).toHaveLength(1);
    expect(b.triggers[0]!.payload).toMatchObject({ reason: 'head_sha_changed', upstream: ATOM, downstream: POC, headSha: 'B', ticketId: 'T-down' });
    expect(b.stack[ATOM]).toMatchObject({ headSha: 'B', headChanges: 1 });
    // B stays B: nothing more
    expect(upsertPr(b.stack, up('B')).triggers).toEqual([]);
    s = b.stack;
  });

  it('A -> null -> A emits none', () => {
    const s = upsertPr(base(), up('A')).stack;
    const gap = upsertPr(s, up(null));
    const again = upsertPr(gap.stack, up('A'));
    expect(again.triggers).toEqual([]);
    expect(again.stack[ATOM]).toMatchObject({ headSha: 'A', headChanges: 0 });
  });

  it('null -> A (the first known value) emits none, also when the PR was first seen without a SHA', () => {
    const first = upsertPr(base(), up(null));
    expect(first.stack[ATOM]!.headSha).toBeNull();
    const known = upsertPr(first.stack, up('A'));
    expect(known.triggers).toEqual([]);
    expect(known.stack[ATOM]).toMatchObject({ headSha: 'A', headChanges: 0 });
    // and the next real change after that is reported
    expect(upsertPr(known.stack, up('B')).triggers).toHaveLength(1);
  });

  it('several unknown observations in a row, and a change after them, count once', () => {
    let s = upsertPr(base(), up('A')).stack;
    for (let i = 0; i < 3; i++) {
      const r = upsertPr(s, up(null, { ciState: 'passing' }));
      expect(r.triggers).toEqual([]);
      s = r.stack;
    }
    const b = upsertPr(s, up('B'));
    expect(b.triggers).toHaveLength(1);
    expect(b.stack[ATOM]!.headChanges).toBe(1);
  });

  it('a merge seen in an observation without a SHA is still reported once', () => {
    const s = upsertPr(base(), up('A')).stack;
    const merged = upsertPr(s, up(null, { state: 'merged' }));
    expect(merged.triggers).toHaveLength(1);
    expect(merged.triggers[0]!.payload).toMatchObject({ reason: 'merged' });
    expect(merged.stack[ATOM]!.headSha).toBe('A');
  });
});

describe('recipient binding: reassigning a downstream PR to a new Ticket', () => {
  it('the new Ticket\'s merge notification is not swallowed as the old Ticket\'s duplicate (upsertPr -> ingest)', () => {
    let intake = emptyIntake();
    // downstream PR is owned by T-old; upstream merges -> T-old is notified
    let s = stack();
    const merged = upsertPr(s, pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }));
    s = merged.stack;
    expect(merged.triggers).toHaveLength(1);
    const forOld = ingest(intake, merged.triggers[0]!, 'tr-old', 1);
    expect(forOld.duplicate).toBe(false);
    intake = forOld.state;

    // the downstream PR is handed to a new Ticket; the already merged upstream is reconciled for it
    const reassigned = upsertPr(s, pr('coderfeli/plugin_poc', 173, { ticketId: 'T-new', dependsOn: [ATOM] }));
    expect(reassigned.triggers).toHaveLength(1);
    expect(reassigned.triggers[0]!.payload).toMatchObject({ reason: 'merged', upstream: ATOM, downstream: POC, ticketId: 'T-new' });
    expect(reassigned.triggers[0]!.externalId).not.toBe(merged.triggers[0]!.externalId);
    const forNew = ingest(intake, reassigned.triggers[0]!, 'tr-new', 2);
    expect(forNew.duplicate).toBe(false); // old code: deduplicated as T-old's trigger, T-new never heard about the merge
    expect(forNew.trigger.id).toBe('tr-new');
    expect(forNew.trigger.payload).toMatchObject({ ticketId: 'T-new' });
  });

  it('the same ticket still deduplicates a re-reported event, and each recipient is notified once', () => {
    const run = (ticket: string) =>
      upsertPr(
        upsertPr({}, pr('coderfeli/plugin_poc', 173, { ticketId: ticket, dependsOn: [ATOM] })).stack,
        pr('ROCm/ATOM', 3961, { ticketId: 'T-up', state: 'merged' }),
      ).triggers[0]!;
    const a1 = run('T-a');
    const a2 = run('T-a');
    const b = run('T-b');
    expect(a1.externalId).toBe(a2.externalId);
    expect(a1.externalId).not.toBe(b.externalId);
    let intake = ingest(emptyIntake(), a1, 't1', 1).state;
    expect(ingest(intake, a2, 't2', 2).duplicate).toBe(true);
    intake = ingest(intake, b, 't3', 3).state;
    expect(Object.keys(intake.triggers)).toEqual(['t1', 't3']);
  });
});
