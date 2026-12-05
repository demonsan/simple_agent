// The CLI command layer (src/cli/run.ts) in-process against an in-process daemon with a fake Pi: every
// subcommand, fast. The PowerShell wrapper itself is covered by cli.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run';
import type { Daemon } from '../../src/runtime/daemon';
import { expectGone, api, piLog, prepareDaemonEnv, startDaemon, TEST_REPO, until, type DaemonEnv } from './daemon-helpers';

let env: DaemonEnv;
let daemon: Daemon;
let common: string[];

beforeEach(async () => {
  env = prepareDaemonEnv();
  daemon = await startDaemon(env);
  common = ['--port', String(daemon.port), '--state-dir', env.stateDir];
});
afterEach(async () => {
  await daemon.stop();
  await expectGone(piLog(env).filter((l) => l.start).map((l) => l.pid as number)); // no Pi child left behind
  env.cleanup();
});

async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli([...args, ...common], { out: (t) => (out += t), err: (t) => (err += t), env: process.env });
  return { code, out, err };
}

describe('CLI subcommands', () => {
  it('empty-state views', async () => {
    expect((await cli('status')).out).toMatch(/needs you: 0/);
    expect((await cli('ticket', 'list')).out).toContain('No tickets.');
    expect((await cli('campaign', 'list')).out).toContain('No campaigns.');
    expect((await cli('gpu', 'status')).out).toContain('No active or queued GPU leases.');
    expect((await cli('inbox')).out).toContain('Nothing needs you.');
    expect((await cli('policy', 'proposals')).out).toContain('No pending proposals.');
    expect(JSON.parse((await cli('policy', 'show', '--json')).out).revision).toBeGreaterThanOrEqual(2);
    expect((await cli('policy', 'history')).out).toContain('REV');
    expect((await cli('--help')).code).toBe(0);
    expect((await runCli([], { out: () => undefined, err: () => undefined, env: process.env }))).toBe(1);
  });

  it('ticket lifecycle: ask, steer, retry, stop', async () => {
    const asked = await cli('ask', 'do a thing STAY_BUSY', '--no-wait');
    expect(asked.out).toContain('Sent (trigger');
    const ticketId = await until(async () => (await api(daemon, 'GET', 'tickets'))[0]?.id, 60_000, 'ticket');
    const list = await cli('ticket', 'list');
    expect(list.out).toContain(ticketId);
    expect((await cli('ticket', 'show', ticketId)).out).toContain('short name:');
    expect((await cli('ticket', 'steer', ticketId, '请', '换个方案')).out).toContain(`Message sent to ${ticketId}`);
    expect(daemon.engine.core.ticket(ticketId).extra.inputs.at(-1)).toMatchObject({ kind: 'steer', text: expect.stringContaining('请 换个方案') });
    expect((await cli('ticket', 'retry', ticketId)).out).toContain('Retry requested');
    expect((await cli('ticket', 'stop', ticketId, '--reason', 'done')).out).toContain('stopped');
    expect((await cli('ticket', 'show', ticketId)).out).toContain('ended: stopped');
    expect((await cli('ticket', 'list')).out).toContain('No tickets.');
    expect((await cli('ticket', 'list', '--all')).out).toContain(ticketId);
    expect((await cli('answer', ticketId, 'x')).code).toBe(1); // ended
  });

  it('worker profiles and campaign views', async () => {
    const eng = daemon.engine;
    eng.people.workerUpsert('perf', { description: 'perf worker', charter: 'be fast' });
    expect((await cli('worker', 'list')).out).toMatch(/perf\s+1/);
    expect(JSON.parse((await cli('worker', 'show', 'perf')).out).doc.charter).toBe('be fast');
    expect((await cli('worker', 'history', 'perf')).out).toMatch(/1\s+console/);
    expect((await cli('worker', 'upsert', 'perf')).code).toBe(2); // --file missing

    // a campaign through the Router tool path, plus a metric through the Worker tool path
    const { threadKey } = eng.people.ask('IGNORE campaign please');
    const ev = eng.system.beginEval(threadKey);
    expect(ev).toBeTruthy();
    const trig = (ev as { triggers: Array<{ id: string }> }).triggers[0]!.id;
    eng.router.campaignUpsert({ id: 'dsv41', name: 'DSv4.1', model: 'm', hardware: 'MI355X', repos: [TEST_REPO], matrix: [{ point: 'TP4-c16', baseline: { tps: 1 }, target: { tps: 2 } }] });
    eng.router.route([{ kind: 'ignore', trigger_id: trig }]);
    expect((await cli('campaign', 'list')).out).toMatch(/dsv41\s+active/);
    expect((await cli('campaign', 'show', 'dsv41')).out).toContain('TP4-c16');
    expect((await cli('campaign', 'metrics', 'dsv41')).out).toContain('No metric records yet.');
  });

  it('policy proposals are approved, rejected and rolled back only through the CLI', async () => {
    const eng = daemon.engine;
    const rev0 = eng.people.policyShow().revision;
    const { threadKey } = eng.people.ask('IGNORE policy');
    const ev = eng.system.beginEval(threadKey) as { triggers: Array<{ id: string }> };
    const trig = ev.triggers[0]!.id;
    const widen = eng.router.policyPropose({ base_revision: rev0, patch: { autonomy: { requireHumanApproval: [] } }, reason: 'less asking', trigger_id: trig }) as { proposal_id: string; state: string };
    expect(widen.state).toBe('pending');
    eng.router.route([{ kind: 'ignore', trigger_id: trig }]);

    const listed = await cli('policy', 'proposals');
    expect(listed.out).toContain(widen.proposal_id);
    expect(listed.out).toContain('[widen]');
    expect((await cli('inbox')).out).toContain(`policy approve ${widen.proposal_id}`);
    const bad = await cli('policy', 'approve', widen.proposal_id, '--digest', 'deadbeef');
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('digest');
    const ok = await cli('policy', 'approve', widen.proposal_id);
    expect(ok.out).toContain(`revision ${rev0 + 1}`);
    expect(eng.people.policyShow().autonomy.requireHumanApproval).toEqual([]);
    const back = await cli('policy', 'rollback', String(rev0), '--reason', 'oops');
    expect(back.out).toContain(`revision ${rev0 + 2}`);
    expect(eng.people.policyShow().autonomy.requireHumanApproval.length).toBeGreaterThan(0);
    expect((await cli('policy', 'reject', widen.proposal_id)).code).toBe(1); // already resolved
    expect((await cli('policy', 'history')).out).toContain('rollback');
  });
});
