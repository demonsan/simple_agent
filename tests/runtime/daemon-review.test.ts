// Regression tests for the independent review of M2 (daemon level, fake Pi). Each test failed before its fix.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Daemon } from '../../src/runtime/daemon';
import { alive, api, expectGone, piLog, prepareDaemonEnv, startDaemon, until, type DaemonEnv } from './daemon-helpers';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

let env: DaemonEnv;
let daemon: Daemon | null = null;
const startedPids = (): number[] => [...new Set(piLog(env).filter((l) => l.start).map((l) => l.pid as number))];

afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  await expectGone(startedPids());
  env.cleanup();
});

const waitDecision = (triggerId: string) =>
  until(async () => {
    const o = await api(daemon!, 'GET', `triggers/${triggerId}`);
    return o.decision ? o : undefined;
  }, 150_000, 'the Router decision');

describe('#1 operator token and children', () => {
  it('Worker and Router never see the operator token, the people-API port or SA_STATE_DIR; their bridge tokens do not open the people API', async () => {
    env = prepareDaemonEnv({ SA_STATE_DIR: 'C:/leak/state', SA_OPERATOR_TOKEN: 'leaky' });
    daemon = await startDaemon(env);
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'do it ASKME' });
    const ticketId: string = (await waitDecision(triggerId)).ticket.id;
    await until(async () => (await api(daemon!, 'GET', `tickets/${ticketId}`)).stage === 'person/answer', 150_000, 'worker asked');

    const starts = piLog(env).filter((l) => l.start);
    expect(starts.map((s) => s.start.env.SA_ROLE).sort()).toEqual(['router', 'worker']);
    for (const s of starts) {
      const text = JSON.stringify(s.start.env);
      expect(text).not.toContain(daemon.operatorToken);
      expect(text).not.toContain('leaky');
      expect(text).not.toContain('C:/leak/state');
      expect(text).not.toContain(`:${daemon.port}`);
      expect(Object.keys(s.start.env).filter((k) => k.startsWith('SA_')).sort()).toEqual(
        s.start.env.SA_ROLE === 'worker' ? ['SA_INTERNAL_TOKEN', 'SA_INTERNAL_URL', 'SA_ROLE', 'SA_TICKET_ID'] : ['SA_INTERNAL_TOKEN', 'SA_INTERNAL_URL', 'SA_ROLE'],
      );
      // the people API answers neither a missing token nor the child's own bridge token
      for (const authorization of [undefined, `Bearer ${s.start.env.SA_INTERNAL_TOKEN}`]) {
        const res = await fetch(`http://127.0.0.1:${daemon.port}/api/inbox`, { headers: { 'x-sa-request': '1', ...(authorization ? { authorization } : {}) } });
        expect(res.status).toBe(401);
      }
    }
    // the token is in the state directory for the operator's CLI only
    expect(readFileSync(join(env.stateDir, 'operator.token'), 'utf8').trim()).toBe(daemon.operatorToken);
  });
});

describe('#17 the state directory is normalized once (#10 health names it)', () => {
  it('a relative stateDir is resolved at startup: every path derived from it is absolute, and /api/health reports it', async () => {
    env = prepareDaemonEnv();
    const rel = relative(process.cwd(), env.stateDir);
    expect(isAbsolute(rel)).toBe(false);
    daemon = await startDaemon(env, {}, { stateDir: rel });
    expect(isAbsolute(daemon.stateDir)).toBe(true);
    expect(daemon.stateDir.toLowerCase()).toBe(resolve(env.stateDir).toLowerCase());
    const health = await api(daemon, 'GET', 'health');
    expect(health.stateDir.toLowerCase()).toBe(resolve(env.stateDir).toLowerCase());
    expect(JSON.parse(readFileSync(join(env.stateDir, 'daemon.json'), 'utf8')).stateDir.toLowerCase()).toBe(resolve(env.stateDir).toLowerCase());
    // a ticket's workspace, prompt file and session paths are absolute too (a child with another cwd must read them the same way)
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'do a thing' });
    const t = (await waitDecision(triggerId)).ticket.id;
    const ticket = await until(async () => {
      const x = await api(daemon!, 'GET', `tickets/${t}`);
      return x.workspaceDir ? x : undefined;
    }, 150_000, 'workspace prepared');
    expect(isAbsolute(ticket.workspaceDir)).toBe(true);
    for (const w of Object.values(ticket.worktrees as Record<string, { path: string }>)) expect(isAbsolute(w.path)).toBe(true);
    const start = piLog(env).find((l) => l.start && l.start.env.SA_ROLE === 'worker')?.start ?? piLog(env).find((l) => l.start)!.start;
    for (const flag of ['--session-dir', '--append-system-prompt']) {
      const i = (start.argv as string[]).indexOf(flag);
      if (i !== -1) expect(isAbsolute(start.argv[i + 1])).toBe(true);
    }
  });
});

describe('#4 stop is verified before it is reported', () => {
  it('POST /api/stop answers only after every child is gone, then the API closes and the token file is removed', async () => {
    env = prepareDaemonEnv({ FAKE_PI_BUSY_MS: '120000' });
    daemon = await startDaemon(env);
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'long job STAY_BUSY' });
    const outcome = await waitDecision(triggerId);
    await until(async () => (await api(daemon!, 'GET', `tickets/${outcome.ticket.id}`)).turnActive === true, 150_000, 'busy worker');
    const pids = startedPids();
    expect(pids.length).toBe(2); // router + worker
    expect(pids.every(alive)).toBe(true);

    const result = await api(daemon, 'POST', 'stop', {});
    expect(result).toEqual({ ok: true, failures: [] });
    for (const pid of pids) expect(alive(pid), `pid ${pid} must be gone when the answer arrives`).toBe(false);
    await daemon.stopped;
    await until(() => !existsSync(join(env.stateDir, 'operator.token')) && !existsSync(join(env.stateDir, 'daemon.json')), 10_000, 'state files removed');
    await expect(api(daemon, 'GET', 'health')).rejects.toThrow();
  });
});

describe('#5 an input Pi acknowledged but never took into its session survives a restart', () => {
  it('a human steer queued behind a running turn is replayed to the resumed Worker after the daemon restarts', async () => {
    env = prepareDaemonEnv({ FAKE_PI_BUSY_MS: '120000' });
    daemon = await startDaemon(env);
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'long job STAY_BUSY' });
    const ticketId: string = (await waitDecision(triggerId)).ticket.id;
    await until(async () => (await api(daemon!, 'GET', `tickets/${ticketId}`)).turnActive === true, 150_000, 'busy worker');

    await api(daemon, 'POST', `tickets/${ticketId}/steer`, { text: 'IMPORTANT: use approach B' });
    // Pi acknowledged it (queued behind the running turn) but the turn never reaches it: accepted, not delivered
    await until(() => piLog(env).some((l) => l.cmd === 'prompt' && String(l.message).includes('approach B')), 30_000, 'steer sent to Pi');
    await until(() => daemon!.engine.core.ticket(ticketId).extra.inputs.some((i) => i.text.includes('approach B') && i.acceptedAt !== null), 10_000, 'accepted recorded');
    const steer = daemon.engine.core.ticket(ticketId).extra.inputs.find((i) => i.text.includes('approach B'))!;
    expect(steer.deliveredAt).toBeNull();

    await daemon.stop(); // the daemon (and with it Pi's in-memory queue) goes away
    daemon = null;
    process.env.FAKE_PI_BUSY_MS = '10';
    daemon = await startDaemon(env);
    await until(() => piLog(env).filter((l) => l.cmd === 'prompt' && String(l.message).includes('approach B')).length >= 2, 150_000, 'steer replayed');
    const replays = piLog(env).filter((l) => l.cmd === 'prompt' && String(l.message).includes('approach B'));
    expect(new Set(replays.map((l) => l.pid)).size).toBe(2); // by two different Pi processes
    await until(() => daemon!.engine.core.ticket(ticketId).extra.inputs.find((i) => i.id === steer.id)?.deliveredAt != null, 150_000, 'replayed steer confirmed');
  });
});

describe('#8 lowering maxWarmWorkers while Workers are idle', () => {
  it('the daemon evicts the excess Workers on its own, without waiting for an idle timeout', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env, { idleEvictMs: 3_600_000 });
    const tickets: string[] = [];
    for (const text of ['first job', 'second job']) {
      const { triggerId } = await api(daemon, 'POST', 'ask', { text });
      tickets.push((await waitDecision(triggerId)).ticket.id);
    }
    await until(async () => (await Promise.all(tickets.map((t) => api(daemon!, 'GET', `tickets/${t}`)))).every((t) => t.latestReport?.state === 'ready'), 150_000, 'both ready');
    await until(() => daemon!.executor.status().length === 2 && daemon!.executor.status().every((w) => !w.turnActive), 150_000, 'two idle workers');

    // a human asks for a tighter limit; the Router applies it (done here on the engine, synchronously)
    const eng = daemon.engine;
    const { threadKey } = eng.people.ask('IGNORE lower the worker limit');
    const ev = eng.system.beginEval(threadKey) as { triggers: Array<{ id: string }> };
    const res = eng.router.policyPropose({ base_revision: eng.people.policyShow().revision, patch: { limits: { maxWarmWorkers: 1 } }, reason: 'less memory', trigger_id: ev.triggers[0]!.id }) as { classification: string };
    expect(res.classification).toBe('tighten');
    await until(() => daemon!.executor.status().length === 1, 150_000, 'the excess Worker was evicted');
  });
});

describe('#9 a cold start that never succeeds ends in a visible failure, not an endless loop', () => {
  it('three failed launches (bounded backoff, same effect) mark the ticket failed and stop relaunching', async () => {
    env = prepareDaemonEnv({ FAKE_PI_CRASH_AT_START: 'worker' });
    daemon = await startDaemon(env);
    const { triggerId } = await api(daemon, 'POST', 'ask', { text: 'will never start' });
    const ticketId: string = (await waitDecision(triggerId)).ticket.id;
    const failed = await until(async () => {
      const t = await api(daemon!, 'GET', `tickets/${ticketId}`);
      return t.stage === 'person/failed' ? t : undefined;
    }, 300_000, 'person/failed');
    expect(failed.latestReport.summary).toMatch(/launch failed/i);
    const workerStarts = () => piLog(env).filter((l) => l.start && l.start.env.SA_ROLE === 'worker').length;
    expect(workerStarts()).toBe(3);
    await until(() => !daemon!.queue.pending().some((e) => e.kind === 'launch'), 10_000, 'the launch effect is completed');
    await new Promise((r) => setTimeout(r, 4_000)); // and it stays that way
    expect(workerStarts()).toBe(3);
    expect((await api(daemon, 'GET', 'inbox')).some((i: any) => i.type === 'failed' && i.ticketId === ticketId)).toBe(true);
  });
});
