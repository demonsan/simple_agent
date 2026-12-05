import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectGone, until } from './daemon-helpers';
import { ROUTER_TOOL_NAMES } from '../../src/server/tool-specs';
import { NoCapacityError, PiExecutor, RouterTimeoutError, type ExecutorEvent, type ExecutorLimits, type ExecutorOptions, type WorkerSpec } from '../../src/runtime/pi-executor';

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-pi.mjs');
let dir: string;
let ex: PiExecutor;
let events: ExecutorEvent[];
let limits: ExecutorLimits;
let extraEnv: NodeJS.ProcessEnv;
let extraOpts: Partial<ExecutorOptions>;
const pids = new Set<number>();

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const log = (): Array<Record<string, any>> => {
  try {
    return readFileSync(join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const startLine = (pid: number) => log().find((l) => l.pid === pid && l.start)!.start as { argv: string[]; env: Record<string, string>; cwd: string };
const pidOf = (id: string): number => ex.status().find((s) => s.ticketId === id)!.pid!;

function makeExecutor(): PiExecutor {
  const promptFile = join(dir, 'router.md');
  writeFileSync(promptFile, 'router prompt');
  return new PiExecutor({
    location: { nodePath: process.execPath, cliPath: FAKE, installRoot: join(dir, 'install') },
    stateDir: dir,
    limits: () => limits,
    bridgeUrl: () => 'http://127.0.0.1:4242',
    tokenFor: (role, id) => `tok-${role}-${id ?? ''}`,
    routerExtensionPath: join(dir, 'router-ext.ts'),
    workerExtensionPath: join(dir, 'worker-ext.ts'),
    routerPromptFile: promptFile,
    router: { model: 'amd-claude-sonnet-5.5/claude-sonnet-5.5', thinking: 'medium', sessionId: 'router-sess' },
    graceMs: 2000,
    baseEnv: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), ...extraEnv },
    processTable: async () => [], // no OS process-table query unless a test wants one
    onEvent: (e) => events.push(e),
    ...extraOpts,
  });
}

const spec = (id: string, over: Partial<WorkerSpec> = {}): WorkerSpec => {
  const cwd = join(dir, 'ws', id);
  mkdirSync(cwd, { recursive: true });
  return { ticketId: id, assignmentId: `A-${id}`, cwd, sessionId: `sess-${id}`, resumeSessionFile: null, promptFile: join(dir, `p-${id}.md`), skills: [], ...over };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-exec-'));
  events = [];
  limits = { maxActiveTurns: 2, maxWarmWorkers: 3, coldStartTimeoutMs: 20_000 };
  extraEnv = {};
  extraOpts = {};
  ex = makeExecutor();
});
afterEach(async () => {
  for (const s of ex.status()) if (s.pid) pids.add(s.pid);
  for (const l of log()) if (l.start) pids.add(l.pid);
  await ex.shutdown();
  await expectGone(pids); // no Pi (node) child left behind
  pids.clear();
  rmSync(dir, { recursive: true, force: true });
});

describe('spawn arguments (DESIGN.md §4.2)', () => {
  it('Router: rpc, no extensions/tools, its own extension, session, model and system prompt', async () => {
    await ex.routerPrompt('hello router', 10_000);
    const pid = log().find((l) => l.start)!.pid as number;
    pids.add(pid);
    const { argv, env } = startLine(pid);
    expect(argv).toEqual([
      '--mode', 'rpc',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files',
      '--tools', ROUTER_TOOL_NAMES.join(','),
      '-e', join(dir, 'router-ext.ts'),
      '--session-dir', join(dir, 'sessions', 'router'),
      '--session-id', 'router-sess',
      '--model', 'amd-claude-sonnet-5.5/claude-sonnet-5.5',
      '--thinking', 'medium',
      '--system-prompt', join(dir, 'router.md'),
    ]);
    expect(env).toMatchObject({ SA_ROLE: 'router', SA_INTERNAL_URL: 'http://127.0.0.1:4242', SA_INTERNAL_TOKEN: 'tok-router-', PI_MANAGED_INSTALL_ROOT: join(dir, 'install') });
    expect(env.SA_TICKET_ID).toBeUndefined();
  });

  it('Worker: SuperAgent, worker-ext, approve, append prompt, skills; model/thinking only after the get_state handshake', async () => {
    await ex.startWorker(spec('T1', { skills: ['C:/skills/a', 'C:/skills/b'], model: 'prov/some/model-id', thinking: 'high' }));
    const pid = pidOf('T1');
    const { argv, env, cwd } = startLine(pid);
    expect(argv).toEqual([
      '--mode', 'rpc', '--agent', 'SuperAgent', '-e', join(dir, 'worker-ext.ts'), '--approve',
      '--session-dir', join(dir, 'sessions', 'workers', 'T1'), '--session-id', 'sess-T1',
      '--append-system-prompt', join(dir, 'p-T1.md'),
      '--skill', 'C:/skills/a', '--skill', 'C:/skills/b',
    ]);
    expect(argv).not.toContain('--model');
    expect(env).toMatchObject({ SA_ROLE: 'worker', SA_TICKET_ID: 'T1', SA_INTERNAL_TOKEN: 'tok-worker-T1' });
    expect(cwd.toLowerCase()).toBe(join(dir, 'ws', 'T1').toLowerCase());
    const cmds = log().filter((l) => l.pid === pid && l.cmd).map((l) => l.cmd);
    expect(cmds).toEqual(['get_state', 'set_model', 'set_thinking_level']);
    const sm = log().find((l) => l.pid === pid && l.cmd === 'set_model')!;
    expect([sm.provider, sm.modelId]).toEqual(['prov', 'some/model-id']);
  });

  it('a resumed Worker is opened from its session file, not by session id', async () => {
    const file = join(dir, 'sessions', 'workers', 'T2', 'old.jsonl');
    await ex.startWorker(spec('T2', { resumeSessionFile: file }));
    const { argv } = startLine(pidOf('T2'));
    expect(argv).toContain('--session');
    expect(argv[argv.indexOf('--session') + 1]).toBe(file);
    expect(argv).not.toContain('--session-id');
  });

  it('a malformed profile model fails the launch and leaves no process', async () => {
    await expect(ex.startWorker(spec('T3', { model: 'no-slash' }))).rejects.toThrow(/provider\/id/);
    expect(ex.hasWorker('T3')).toBe(false);
    for (const l of log()) if (l.start) pids.add(l.pid);
  });

  it('startWorker for the same assignment reuses the process; a new assignment replaces it', async () => {
    const a = await ex.startWorker(spec('T4'));
    const pid = pidOf('T4');
    await ex.startWorker(spec('T4'));
    expect(pidOf('T4')).toBe(pid);
    expect(a.sessionFile).toContain('sess-T4.jsonl');
    pids.add(pid);
    await ex.startWorker(spec('T4', { assignmentId: 'A-new' }));
    expect(pidOf('T4')).not.toBe(pid);
    expect(alive(pid)).toBe(false);
    expect(ex.workerAssignment('T4')).toBe('A-new');
  });

  it('cold start timeout: a Worker that does not answer get_state in time is torn down', async () => {
    extraEnv = { FAKE_PI_COLD_MS: '5000' };
    ex = makeExecutor();
    limits.coldStartTimeoutMs = 300;
    await expect(ex.startWorker(spec('T5'))).rejects.toMatchObject({ code: 'timeout' });
    expect(ex.hasWorker('T5')).toBe(false);
    for (const l of log()) if (l.start) pids.add(l.pid);
  });
});

describe('turn slots (maxActiveTurns, +1 human)', () => {
  beforeEach(() => {
    extraEnv = { FAKE_PI_TURN_MS: '2500' };
    ex = makeExecutor();
  });

  it('an idle Worker needs a slot; a mid-turn Worker takes steer/follow-up without one; humans get one extra', async () => {
    limits.maxWarmWorkers = 6;
    for (const id of ['a', 'b', 'c', 'd']) await ex.startWorker(spec(id));
    expect(await ex.deliver('a', 'one')).toBe('accepted');
    expect(await ex.deliver('b', 'two')).toBe('accepted');
    expect(ex.activeTurns).toBe(2);
    expect(await ex.deliver('c', 'three')).toBe('no_slot');
    expect(await ex.deliver('c', 'human three', { human: true })).toBe('accepted'); // the human-priority slot
    expect(await ex.deliver('d', 'human four', { human: true })).toBe('no_slot');
    // a Worker that is already running a turn is steered without a slot
    expect(await ex.deliver('a', 'steer me', { steer: true })).toBe('accepted');
    const steers = log().filter((l) => l.cmd === 'prompt' && l.message === 'steer me');
    expect(steers[0]!.streamingBehavior).toBe('steer');
    await until(() => ex.activeTurns === 0, 20_000); // turns settle (and the queued steer runs)
    expect(ex.activeTurns).toBe(0);
    expect(events.filter((e) => e.type === 'worker_settled').length).toBeGreaterThanOrEqual(3);
    expect(await ex.deliver('d', 'now', {})).toBe('accepted');
  });

  it('deliver to a missing Worker rejects', async () => {
    await expect(ex.deliver('ghost', 'x')).rejects.toMatchObject({ code: 'closed' });
  });
});

describe('eviction (maxWarmWorkers)', () => {
  it('evicts the longest-idle evictable Worker; never one with a running turn', async () => {
    limits.maxWarmWorkers = 2;
    extraEnv = { FAKE_PI_TURN_MS: '2500' };
    ex = makeExecutor();
    await ex.startWorker(spec('old'));
    await new Promise((r) => setTimeout(r, 30));
    await ex.startWorker(spec('new'));
    const oldPid = pidOf('old');
    pids.add(oldPid);
    await ex.deliver('old', 'busy now'); // `old` is the longest-idle, but it is running a turn
    await new Promise((r) => setTimeout(r, 100));
    await ex.startWorker(spec('third'));
    expect(ex.hasWorker('old')).toBe(true);
    expect(ex.hasWorker('new')).toBe(false); // the idle one went
    const exit = events.find((e) => e.type === 'worker_exit' && e.ticketId === 'new');
    expect(exit).toMatchObject({ reason: 'evicted', assignmentId: 'A-new' });
    expect(alive(oldPid)).toBe(true);
  });

  it('never evicts a Worker with active subagents (worker-ext report); NoCapacityError when none can go', async () => {
    limits.maxWarmWorkers = 2;
    await ex.startWorker(spec('s1'));
    await ex.startWorker(spec('s2'));
    ex.setSubagents('s1', 2);
    ex.setSubagents('s2', 1);
    await expect(ex.startWorker(spec('s3'))).rejects.toBeInstanceOf(NoCapacityError);
    expect(ex.hasWorker('s1') && ex.hasWorker('s2')).toBe(true);
    ex.setSubagents('s2', 0);
    await ex.startWorker(spec('s3'));
    expect(ex.hasWorker('s2')).toBe(false);
    expect(ex.hasWorker('s1')).toBe(true);
  });

  it('counts subagent_* tool executions seen on the RPC stream as live subagents too', async () => {
    limits.maxWarmWorkers = 1;
    await ex.startWorker(spec('r1'));
    await ex.deliver('r1', 'please SUBAGENT');
    await until(() => ex.status()[0]!.subagents === 1 && !ex.status()[0]!.turnActive, 60_000, 'the turn settled, the subagent execution never ended');
    expect(ex.status()[0]).toMatchObject({ subagents: 1, turnActive: false });
    await expect(ex.startWorker(spec('r2'))).rejects.toBeInstanceOf(NoCapacityError);
    await ex.deliver('r1', 'END_SUBAGENT');
    await until(() => ex.status()[0]!.subagents === 0 && !ex.status()[0]!.turnActive, 60_000, 'the subagent execution ended and the turn settled');
    expect(ex.status()[0]).toMatchObject({ subagents: 0, turnActive: false });
    await ex.startWorker(spec('r2')); // r1 may go now
    expect(ex.hasWorker('r1')).toBe(false);
  });

  it('evictIdle stops only idle, evictable Workers past the threshold; the session file stays for resume', async () => {
    await ex.startWorker(spec('i1'));
    await ex.startWorker(spec('i2'));
    ex.setSubagents('i2', 1);
    await new Promise((r) => setTimeout(r, 150));
    const evicted = await ex.evictIdle(100);
    expect(evicted).toEqual(['i1']);
    expect(ex.hasWorker('i2')).toBe(true);
    const sessionFile = join(dir, 'sessions', 'workers', 'i1', 'sess-i1.jsonl');
    expect(readFileSync(sessionFile, 'utf8')).toBe('');
    await ex.startWorker(spec('i1', { assignmentId: 'A2', resumeSessionFile: sessionFile })); // resumes
    expect(ex.hasWorker('i1')).toBe(true);
  });

  it('a graceful eviction leaves no process (stdin end, no kill)', async () => {
    await ex.startWorker(spec('g1'));
    const pid = pidOf('g1');
    pids.add(pid);
    await ex.stopWorker('g1', 'evicted');
    expect(alive(pid)).toBe(false);
    expect(log().some((l) => l.pid === pid && l.stdin === 'end')).toBe(true);
  });
});

describe('crash reporting', () => {
  it('an unexpected exit is reported as crashed; a requested stop as stopped', async () => {
    extraEnv = { FAKE_PI_CRASH_ON_PROMPT: '1' };
    ex = makeExecutor();
    await ex.startWorker(spec('c1'));
    await ex.deliver('c1', 'boom').catch(() => undefined);
    await until(() => events.some((x) => x.type === 'worker_exit' && x.ticketId === 'c1'), 60_000, 'the crash is reported');
    const e = events.find((x) => x.type === 'worker_exit' && x.ticketId === 'c1');
    expect(e).toMatchObject({ reason: 'crashed', assignmentId: 'A-c1' });
    expect(ex.hasWorker('c1')).toBe(false);
  });
});

describe('Router', () => {
  it('serializes turns and aborts + reports a timeout', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '5000' };
    ex = makeExecutor();
    const t0 = Date.now();
    await expect(ex.routerPrompt('slow', 400)).rejects.toBeInstanceOf(RouterTimeoutError);
    expect(Date.now() - t0).toBeLessThan(4500);
    expect(log().some((l) => l.cmd === 'abort')).toBe(true);
    for (const l of log()) if (l.start) pids.add(l.pid);
  });

  it('restarts a dead Router on the next call', async () => {
    await ex.routerPrompt('one', 10_000);
    const first = log().find((l) => l.start)!.pid as number;
    pids.add(first);
    await ex.stopRouter();
    await ex.routerPrompt('two', 10_000);
    const starts = log().filter((l) => l.start);
    expect(starts).toHaveLength(2);
    expect(starts[1]!.pid).not.toBe(first);
    for (const l of starts) pids.add(l.pid);
  });
});
