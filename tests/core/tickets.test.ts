import { describe, expect, it } from 'vitest';
import { upsertCampaign } from '../../src/core/campaigns';
import { seedProfiles, upsertProfile } from '../../src/core/profiles';
import {
  acceptTicket,
  clearAttention,
  createMandate,
  currentAssignment,
  endAssignment,
  endTicket,
  newAssignment,
  setAttention,
  startAssignment,
  TicketError,
} from '../../src/core/tickets';
import { computeStage } from '../../src/core/stage';
import { human } from './helpers';

const mandate = createMandate({ policyVersion: 'h1', strength: 'explicit', repos: ['ROCm/ATOM'], pathScopes: ['atom/ops/**'] });
const accept = (profiles = seedProfiles(1), workerProfileId?: string) =>
  acceptTicket(profiles, { id: 'T1', title: 'x', shortName: 'x', decisionId: 'd1', mandate, now: 1, ...(workerProfileId ? { workerProfileId } : {}) });

describe('Ticket accept + Mandate', () => {
  it('defaults to profile "default" revision 1 and carries an immutable mandate', () => {
    const t = accept();
    expect(t).toMatchObject({ workerProfileId: 'default', workerProfileRevision: 1, repos: ['ROCm/ATOM'], campaignId: null });
    expect(Object.isFrozen(t.mandate)).toBe(true);
    expect(Object.isFrozen(t.mandate.repos)).toBe(true);
    expect(() => (t.mandate.repos as string[]).push('x')).toThrow();
  });

  it('the ticket binding and authorization cannot be rewritten in place', () => {
    const t = accept();
    expect(() => {
      (t as { workerProfileRevision: number }).workerProfileRevision = 99;
    }).toThrow(TypeError);
    expect(() => {
      (t as { workerProfileId: string }).workerProfileId = 'evil';
    }).toThrow(TypeError);
    expect(() => {
      (t.mandate as { strength: string }).strength = 'inferred';
    }).toThrow(TypeError);
    expect(() => (t.repos as string[]).push('x')).toThrow(TypeError);
    expect(Object.isFrozen(t)).toBe(true);
  });

  it('snapshots the Mandate: later edits of the caller object cannot widen the accepted ticket', () => {
    const live = {
      policyVersion: 'h1',
      strength: 'explicit',
      repos: ['ROCm/ATOM'],
      pathScopes: ['atom/ops/**'],
      allowedActions: ['edit'],
    };
    // an unfrozen, hand-built object passed straight in (bypassing createMandate)
    const t = acceptTicket(seedProfiles(1), {
      id: 'T1', title: 'x', shortName: 'x', decisionId: 'd', now: 1,
      mandate: live as never,
    });
    live.repos.push('ROCm/aiter');
    live.pathScopes.push('**');
    live.allowedActions.push('merge_pr');
    live.strength = 'inferred';
    expect(t.mandate).toMatchObject({ strength: 'explicit', repos: ['ROCm/ATOM'], pathScopes: ['atom/ops/**'], allowedActions: ['edit'] });
    expect(Object.isFrozen(t.mandate.allowedActions)).toBe(true);
    expect(t.repos).toEqual(['ROCm/ATOM']);
  });

  it('keeps its locked profile revision after the profile is revised', () => {
    const doc = { description: 'd', charter: 'c1' };
    const created = upsertProfile(seedProfiles(1), { id: 'split', doc, trigger: human(), changedBy: 'a', now: 2 });
    const ticket = accept(created.registry, 'split');
    expect(ticket.workerProfileRevision).toBe(1);

    const revised = upsertProfile(created.registry, {
      id: 'split',
      baseRevision: 1,
      doc: { ...doc, charter: 'c2' },
      trigger: human(),
      changedBy: 'a',
      now: 3,
    });
    expect(revised.revision.revision).toBe(2);
    // the existing ticket is unchanged; only a new ticket picks up revision 2
    expect(ticket.workerProfileRevision).toBe(1);
    expect(accept(revised.registry, 'split').workerProfileRevision).toBe(2);
  });

  it('rejects an unknown profile', () => {
    expect(() => accept(seedProfiles(1), 'nope')).toThrow(/not found/);
    expect(() => accept(seedProfiles(1), 'constructor')).toThrow(/not found/);
  });

  it('associates the ticket with an existing Campaign only', () => {
    const { book } = upsertCampaign({}, { id: 'dsv41', name: 'n', model: 'm', hardware: 'h', repos: [], matrix: [] }, 1);
    const input = { id: 'T1', title: 'x', shortName: 'x', decisionId: 'd', mandate, now: 1, campaignId: 'dsv41' };
    expect(acceptTicket(seedProfiles(1), input, book).campaignId).toBe('dsv41');
    expect(() => acceptTicket(seedProfiles(1), input, {})).toThrow(/campaign dsv41 not found/);
    expect(() => acceptTicket(seedProfiles(1), input)).toThrow(/campaign dsv41 not found/);
  });
});

describe('Attention', () => {
  it('set puts the ticket in person/answer; clear returns it to the normal stages', () => {
    let t = newAssignment(accept(), 'a1', 2);
    t = startAssignment(t, 'a1', 3);
    t = setAttention(t, 'Merge PR 12?', 4);
    const view = () => ({ attention: t.attention, assignmentState: currentAssignment(t)!.state, turnActive: true });
    expect(computeStage(view())).toBe('person/answer');
    expect(() => setAttention(t, 'again', 5)).toThrow(TicketError);
    t = clearAttention(t, 6);
    expect(t.attention).toBeNull();
    expect(computeStage(view())).toBe('working');
    expect(() => clearAttention(t, 7)).toThrow(TicketError);
  });

  it('refuses attention on an ended ticket', () => {
    expect(() => setAttention(endTicket(accept(), 'stopped', 2), 'q', 3)).toThrow(/ended/);
  });
});

describe('Assignment lifecycle', () => {
  it('pending -> running -> ended, then a new assignment may start', () => {
    let t = accept();
    t = newAssignment(t, 'a1', 2);
    expect(currentAssignment(t)).toMatchObject({ state: 'pending' });
    expect(() => newAssignment(t, 'a2', 2)).toThrow(/live assignment/);
    expect(() => endAssignment(newAssignment(accept(), 'a', 1), 'a', 2, 'x')).not.toThrow(); // pending may be cancelled

    t = startAssignment(t, 'a1', 3);
    expect(currentAssignment(t)).toMatchObject({ state: 'running', startedAt: 3 });
    expect(() => startAssignment(t, 'a1', 4)).toThrow(TicketError);

    t = endAssignment(t, 'a1', 5, 'worker crashed');
    expect(currentAssignment(t)).toMatchObject({ state: 'ended', endedAt: 5, endReason: 'worker crashed' });
    expect(() => endAssignment(t, 'a1', 6, 'again')).toThrow(TicketError);

    t = newAssignment(t, 'a2', 7);
    expect(t.assignments.map((a) => [a.id, a.state])).toEqual([
      ['a1', 'ended'],
      ['a2', 'pending'],
    ]);
    expect(() => newAssignment(endAssignment(t, 'a2', 8, 'x'), 'a1', 9)).toThrow(/exists/);
  });

  it('start/end must name the current assignment', () => {
    let t = endAssignment(newAssignment(accept(), 'a1', 2), 'a1', 3, 'gone');
    t = newAssignment(t, 'a2', 4);
    // a stale caller still holding a1 cannot start or end a2
    expect(() => startAssignment(t, 'a1', 5)).toThrow(/not the current/);
    expect(() => endAssignment(t, 'a1', 5, 'x')).toThrow(/not the current/);
    expect(currentAssignment(t)).toMatchObject({ id: 'a2', state: 'pending' });
  });

  it('cannot start an assignment on an ended ticket; ending the ticket cancels a pending one', () => {
    const pending = endTicket(newAssignment(accept(), 'a1', 2), 'stopped', 3, 'user');
    expect(currentAssignment(pending)).toMatchObject({ state: 'ended', endedAt: 3, endReason: 'ticket ended' });
    expect(() => startAssignment(pending, 'a1', 4)).toThrow(TicketError);
    expect(() => newAssignment(pending, 'a2', 4)).toThrow(/ended/);

    // started just before the ticket ended: start is refused, but teardown can still be recorded
    const running = startAssignment(newAssignment(accept(), 'a1', 2), 'a1', 3);
    const ended = endTicket(running, 'closed', 4);
    expect(currentAssignment(ended)).toMatchObject({ state: 'running' });
    expect(endAssignment(ended, 'a1', 5, 'worker stopped').assignments[0]).toMatchObject({ state: 'ended', endedAt: 5 });
  });

  it('does not mutate the input ticket', () => {
    const t = newAssignment(accept(), 'a1', 2);
    startAssignment(t, 'a1', 3);
    expect(currentAssignment(t)!.state).toBe('pending');
  });
});
