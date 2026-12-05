import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateLockError } from '../../src/store/lock';
import type { Daemon } from '../../src/runtime/daemon';
import { alive, api, expectGone, git, piLog, prepareDaemonEnv, startDaemon, until, type DaemonEnv, TEST_REPO } from './daemon-helpers';

vi.setConfig({ testTimeout: 400_000, hookTimeout: 120_000 });

let env: DaemonEnv;
let daemon: Daemon | null = null;
const pids = (): number[] => [...new Set(piLog(env).filter((l) => l.start).map((l) => l.pid as number))];

afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  await expectGone(pids()); // no Pi child left behind
  env.cleanup();
});

const waitDecision = (triggerId: string) =>
  until(async () => {
    const o = await api(daemon!, 'GET', `triggers/${triggerId}`);
    return o.decision ? o : undefined;
  }, 200_000, 'the Router decision');

describe('daemon end to end with a fake Pi', () => {
  it('ask -> Router accepts -> Worker edits its worktree, raises human_action -> answer -> ready', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);

    // the CLI/web API demands the marker header and a local Host/Origin
    const bare = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
    expect(bare.status).toBe(403);
    const evil = await fetch(`http://127.0.0.1:${daemon.port}/api/health`, { headers: { 'x-sa-request': '1', origin: 'http://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await api(daemon, 'GET', 'health')).ok).toBe(true);

    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'Make a small change to hello.txt ASKME' });
    const outcome = await waitDecision(triggerId);
    expect(outcome.decision.kind).toBe('accept');
    const ticketId: string = outcome.ticket.id;

    const q = await until(async () => {
      const t = await api(daemon!, 'GET', `tickets/${ticketId}`);
      return t.stage === 'person/answer' ? t : undefined;
    }, 200_000, 'person/answer');
    expect(q.attention.question).toBe('Proceed with approach X?');
    expect(q.assignments.at(-1).state).toBe('running');
    expect(q.profile).toBe('default@1');

    // the Worker ran in a per-ticket worktree of the source repo on branch sa/<short_name>
    const wt = q.worktrees[TEST_REPO];
    expect(wt.branch).toBe(`sa/${q.shortName}`);
    expect(wt.path).toContain(join(env.stateDir, 'workspaces', q.shortName));
    expect(existsSync(join(q.workspaceDir, 'fake-pi-was-here.txt'))).toBe(true);
    expect(git(env.repo, 'branch', '--list', wt.branch)).toContain(wt.branch);
    expect(git(env.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');

    const inbox = await api(daemon, 'GET', 'inbox');
    expect(inbox).toContainEqual(expect.objectContaining({ type: 'answer', ticketId, text: 'Proceed with approach X?' }));
    expect((await api(daemon, 'GET', 'status')).personTickets).toBe(1);

    // spawn arguments the executor used for this Worker
    const start = piLog(env).find((l) => l.start && l.start.env.SA_ROLE === 'worker')!.start;
    expect(start.argv).toEqual(expect.arrayContaining(['--agent', 'SuperAgent', '--approve', '--session-id']));
    expect(start.env.SA_TICKET_ID).toBe(ticketId);

    await api(daemon, 'POST', `tickets/${ticketId}/answer`, { text: '继续，使用方案 X' });
    await until(async () => {
      const t = await api(daemon!, 'GET', `tickets/${ticketId}`);
      return t.latestReport?.state === 'ready' && t.stage === 'idle' ? t : undefined;
    }, 200_000, 'ready');
    const prompts = piLog(env).filter((l) => l.cmd === 'prompt').map((l) => String(l.message));
    expect(prompts.some((m) => m.includes('Human answer') && m.includes('继续，使用方案 X'))).toBe(true);
    expect((await api(daemon, 'GET', 'inbox')).some((i: any) => i.type === 'ready')).toBe(true);

    await api(daemon, 'POST', `tickets/${ticketId}/stop`, {});
    await until(async () => (await api(daemon!, 'GET', 'status')).workers.length === 0, 30_000, 'worker stopped');
    const ended = await api(daemon, 'GET', `tickets/${ticketId}`);
    expect(ended.stage).toBe('ended');
    expect(existsSync(wt.path)).toBe(true); // worktrees are kept after the ticket ends
  });

  it('a second daemon on the same state dir is refused by the lock', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);
    await expect(startDaemon(env)).rejects.toBeInstanceOf(StateLockError);
  });

  it('restart recovery: an interrupted Worker is resumed from its session file with a recovery note', async () => {
    env = prepareDaemonEnv({ FAKE_PI_BUSY_MS: '120000' });
    daemon = await startDaemon(env);
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'Long job STAY_BUSY' });
    const outcome = await waitDecision(triggerId);
    const ticketId: string = outcome.ticket.id;
    await until(async () => {
      const t = await api(daemon!, 'GET', `tickets/${ticketId}`);
      return t.turnActive && t.assignments.at(-1)?.state === 'running' ? t : undefined;
    }, 200_000, 'busy worker');
    const firstWorkerPid = piLog(env).find((l) => l.start && l.start.env.SA_ROLE === 'worker')!.pid;

    await daemon.stop(); // the daemon goes away mid-turn
    daemon = null;
    expect(alive(firstWorkerPid)).toBe(false);

    process.env.FAKE_PI_BUSY_MS = '10'; // after the restart the Worker is able to finish
    daemon = await startDaemon(env);
    const done = await until(async () => {
      const t = await api(daemon!, 'GET', `tickets/${ticketId}`);
      return t.latestReport?.state === 'ready' ? t : undefined;
    }, 200_000, 'recovered worker report');
    expect(done.assignments.map((a: any) => [a.state, a.endReason])).toEqual([
      ['ended', 'daemon restarted'],
      ['running', undefined],
    ]);
    const workerStarts = piLog(env).filter((l) => l.start && l.start.env.SA_ROLE === 'worker');
    expect(workerStarts).toHaveLength(2);
    // the second launch resumed the first session file instead of opening a new session
    const argv: string[] = workerStarts[1]!.start.argv;
    expect(argv).toContain('--session');
    expect(argv).not.toContain('--session-id');
    expect(argv[argv.indexOf('--session') + 1]).toBe(done.sessionFile);
    expect(readFileSync(done.sessionFile, 'utf8')).toContain('Long job STAY_BUSY'); // the same session file, with the first run in it
    const recovery = piLog(env).filter((l) => l.cmd === 'prompt').map((l) => String(l.message)).find((m) => m.includes('daemon restarted'));
    expect(recovery).toContain('Skip model check and proceed with default models.');
  });

  it('a Router failure leaves the trigger pending and reported, not lost', async () => {
    env = prepareDaemonEnv({ FAKE_PI_CRASH_ON_PROMPT: '1' });
    daemon = await startDaemon(env);
    const { triggerId, threadKey } = await api(daemon, 'POST', 'ask', { text: 'anything' });
    await until(async () => daemon!.engine.core.s.intake.threads[threadKey]!.expiredCount >= 1, 200_000, 'first Router failure');
    const th = daemon.engine.core.s.intake.threads[threadKey]!;
    expect(th.pending).toEqual([triggerId]);
    expect(daemon.engine.core.s.intake.decisions.at(-1)).toMatchObject({ kind: 'unavailable' });
  });
});
