// Regression tests for the independent review of M2 (process supervision). Each test failed before its fix.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoCapacityError, PiExecutor, RouterTimeoutError, ShuttingDownError, type ExecutorEvent, type ExecutorLimits, type ExecutorOptions, type WorkerSpec } from '../../src/runtime/pi-executor';
import { childEnv } from '../../src/runtime/pi-executor';
import { systemProcessTable, type ProcInfo } from '../../src/runtime/proc-table';
import { expectGone } from './daemon-helpers';

vi.setConfig({ testTimeout: 240_000 }); // the real-process-table tests spawn PowerShell several times (slow when the machine is busy)

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-pi.mjs');
let dir: string;
let ex: PiExecutor;
let events: ExecutorEvent[];
let limits: ExecutorLimits;
let extraEnv: NodeJS.ProcessEnv;
let extraOpts: Partial<ExecutorOptions>;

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
// The nominal waits assume an idle machine; on a loaded one (other processes at 100% CPU, a node + git + PowerShell
// start costing many seconds) they are scaled instead of being guessed per call.
const LOAD_FACTOR = 6;
const until = async (fn: () => boolean | Promise<boolean>, ms = 15_000, what = 'condition'): Promise<void> => {
  const end = Date.now() + ms * LOAD_FACTOR;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const pidOf = (id: string): number => ex.status().find((s) => s.ticketId === id)!.pid!;
const childPids = (): number[] => log().filter((l) => l.child).map((l) => l.child as number);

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
    router: { model: 'm/m', thinking: 'medium', sessionId: 'router-sess' },
    graceMs: 1500,
    baseEnv: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), ...extraEnv },
    processTable: async () => [],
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
  const started = log().filter((l) => l.start).map((l) => l.pid as number);
  await ex.shutdown().catch(() => undefined);
  for (const c of childPids()) {
    try {
      process.kill(c, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await expectGone(started);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

describe('#3 a Worker with a live asynchronous subagent is never evicted', () => {
  it('a Pi child below the Worker (subagent_start already returned) blocks eviction until it is gone', async () => {
    let table: ProcInfo[] = [];
    extraOpts = { processTable: async () => table };
    ex = makeExecutor();
    limits.maxWarmWorkers = 1;
    await ex.startWorker(spec('w'));
    const pid = pidOf('w');
    table = [{ pid: 777001, ppid: pid, commandLine: 'node C:\\pi\\cli.js --mode rpc --subagent Coder' }];
    // both bookkeeping counters are zero (the tool call ended): only the process table knows
    expect(ex.status()[0]).toMatchObject({ subagents: 0, turnActive: false });
    expect(await ex.evictIdle(0)).toEqual([]);
    await expect(ex.startWorker(spec('other'))).rejects.toBeInstanceOf(NoCapacityError);
    expect(ex.hasWorker('w')).toBe(true);
    table = []; // the child finished
    expect(await ex.evictIdle(0)).toEqual(['w']);
    await ex.startWorker(spec('other'));
    expect(ex.hasWorker('other')).toBe(true);
  });

  it('unreadable process table = unknown child state = not evictable; non-Pi children (MCP servers) do not block', async () => {
    let mode: 'fail' | 'mcp' = 'fail';
    let wpid = 0;
    extraOpts = {
      processTable: async () => {
        if (mode === 'fail') throw new Error('access denied');
        // the MCP server lives and dies with its Worker
        return ex.hasWorker('w') ? [{ pid: 777002, ppid: wpid, commandLine: 'node C:\\npm\\mcp-server-memory\\index.js' }] : [];
      },
    };
    ex = makeExecutor();
    await ex.startWorker(spec('w'));
    wpid = pidOf('w');
    expect(await ex.evictIdle(0)).toEqual([]);
    mode = 'mcp';
    expect(await ex.evictIdle(0)).toEqual(['w']);
  });

  it.skipIf(process.platform !== 'win32')('real process table: a child that outlives the tool call keeps the Worker resident', async () => {
    // The executor reads the REAL OS table (the wrapper only records what it returned). A read that fails (PowerShell/WMI
    // timing out on a loaded machine) means "unknown = not evictable", which is also what a live child gives: so the
    // first half must not accept `[]` until a read that really SAW the child has happened, or it would pass vacuously.
    const reads: ProcInfo[][] = [];
    ex = new PiExecutor({
      ...makeExecutorOptions(),
      processTable: async () => {
        const t = await systemProcessTable();
        reads.push(t);
        return t;
      },
    });
    await ex.startWorker(spec('w'));
    await ex.deliver('w', 'please SPAWN_CHILD');
    await until(() => childPids().length === 1 && !ex.status()[0]!.turnActive, 15_000, 'child spawned and turn settled');
    const child = childPids()[0]!;
    const sawChild = (): boolean => reads.some((t) => t.some((p) => p.pid === child));
    const deadline = Date.now() + 200_000;
    while (!sawChild() && Date.now() < deadline) expect(await ex.evictIdle(0)).toEqual([]); // never evicted, read or not
    expect(sawChild()).toBe(true); // the guarantee was exercised against a table that listed the live child
    process.kill(child);
    await until(() => !alive(child), 5_000, 'child dead');
    // once the child is gone a successful read lets the Worker go (failed reads keep answering "unknown": retry)
    let evicted: string[] = [];
    while (evicted.length === 0 && Date.now() < deadline + 150_000) evicted = await ex.evictIdle(0);
    expect(evicted).toEqual(['w']);
  }, 420_000);
});

/** Options of the shared fixture without the injected process table. */
function makeExecutorOptions(): ExecutorOptions {
  const promptFile = join(dir, 'router.md');
  writeFileSync(promptFile, 'router prompt');
  return {
    location: { nodePath: process.execPath, cliPath: FAKE, installRoot: join(dir, 'install') },
    stateDir: dir,
    limits: () => limits,
    bridgeUrl: () => 'http://127.0.0.1:4242',
    tokenFor: (role, id) => `tok-${role}-${id ?? ''}`,
    routerExtensionPath: join(dir, 'router-ext.ts'),
    workerExtensionPath: join(dir, 'worker-ext.ts'),
    routerPromptFile: promptFile,
    router: { model: 'm/m', thinking: 'medium', sessionId: 'router-sess' },
    graceMs: 1500,
    baseEnv: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), ...extraEnv },
    onEvent: (e) => events.push(e),
  };
}

describe('#4 shutdown owns every child', () => {
  it('a shutdown during the Router cold start finds and stops the child, and the pending call fails', async () => {
    extraEnv = { FAKE_PI_COLD_MS: '6000' };
    ex = makeExecutor();
    const pending = ex.routerPrompt('hello', 20_000).then(() => 'resolved', (e: Error) => e);
    await until(() => log().some((l) => l.start), 10_000, 'router spawn');
    const report = await ex.shutdown(); // returns while the 6 s cold start is still going on: it does not wait for it
    expect(report.failures).toEqual([]);
    const result = await pending;
    expect(result).toBeInstanceOf(Error);
    expect(ex.routerRunning).toBe(false);
  });

  it('Router calls queued behind a running one are rejected on shutdown and never start a new Router', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '4000' };
    ex = makeExecutor();
    const first = ex.routerPrompt('first', 20_000).catch((e: Error) => e);
    await until(() => log().some((l) => l.cmd === 'prompt'), 10_000, 'first prompt');
    const queued = ex.routerPrompt('second', 20_000).then(() => 'ran', (e: Error) => e);
    await ex.shutdown();
    expect(await queued).toBeInstanceOf(ShuttingDownError);
    await first;
    expect(log().filter((l) => l.start)).toHaveLength(1);
    await expect(ex.routerPrompt('late', 1000)).rejects.toBeInstanceOf(ShuttingDownError);
    await expect(ex.startWorker(spec('late'))).rejects.toBeInstanceOf(ShuttingDownError);
  });

  it('a hard kill that fails is reported, not swallowed (and the process really is still there)', async () => {
    extraEnv = { FAKE_PI_IGNORE_STDIN_END: '1' };
    extraOpts = { taskkillPath: join(dir, 'no-such-taskkill.exe'), graceMs: 300 };
    ex = makeExecutor();
    await ex.startWorker(spec('stuck'));
    const pid = pidOf('stuck');
    try {
      const failures = await ex.stopWorker('stuck', 'stopped');
      expect(failures.join('\n')).toMatch(/process \d+ is still running/);
      expect(alive(pid)).toBe(true);
      const report = await ex.shutdown();
      expect(report.failures.length).toBeGreaterThan(0);
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });

  it.skipIf(process.platform !== 'win32')('descendants that outlive their Worker are reaped, using the recorded process table', async () => {
    ex = new PiExecutor(makeExecutorOptions());
    await ex.startWorker(spec('w'));
    await ex.deliver('w', 'please SPAWN_CHILD');
    await until(() => childPids().length === 1 && !ex.status()[0]!.turnActive, 15_000, 'child spawned');
    const child = childPids()[0]!;
    const failures = await ex.stopWorker('w', 'stopped'); // the Worker exits on stdin end; its child would be orphaned
    expect(failures).toEqual([]);
    await until(() => !alive(child), 5_000, 'orphaned child reaped');
  });
});

describe('#5 delivery confirmation events', () => {
  it('a delivered input is confirmed when its user message is seen; every run reports its start and settle', async () => {
    await ex.startWorker(spec('w'));
    expect(await ex.deliver('w', 'hello worker', { inputId: 'I-1' })).toBe('accepted');
    await until(() => events.some((e) => e.type === 'worker_settled'), 10_000, 'settled');
    expect(events.filter((e) => e.type === 'worker_turn_started')).toHaveLength(1);
    expect(events.find((e) => e.type === 'worker_settled')).toMatchObject({ aborted: false });
    // Pi announces the user message BEFORE it writes it to the session file: the confirmation waits for the file
    await until(() => events.some((e) => e.type === 'input_confirmed'), 10_000, 'input confirmed from the session file');
    expect(events.find((e) => e.type === 'input_confirmed')).toMatchObject({ ticketId: 'w', assignmentId: 'A-w', inputId: 'I-1' });
  });

  it('without the user message there is no confirmation event (the engine confirms at settle or replays on exit)', async () => {
    extraEnv = { FAKE_PI_NO_USER_ECHO: '1' };
    ex = makeExecutor();
    await ex.startWorker(spec('w'));
    await ex.deliver('w', 'quiet', { inputId: 'I-2' });
    await until(() => events.some((e) => e.type === 'worker_settled'), 10_000, 'settled');
    expect(events.some((e) => e.type === 'input_confirmed')).toBe(false);
  });
});

describe('#6 a timed-out prompt keeps its turn slot', () => {
  it('the outcome is unknown: the slot stays reserved until Pi settles, so capacity is not oversubscribed', async () => {
    extraEnv = { FAKE_PI_PROMPT_DELAY_MS: '1500', FAKE_PI_TURN_MS: '2500' };
    extraOpts = { rpcTimeoutMs: 300 };
    ex = makeExecutor();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'slow ack', { inputId: 'I-1' })).toBe('accepted'); // timed out, but accepted-maybe
    expect(ex.activeTurns).toBe(1); // before the fix the slot was released here although the run goes on
    expect(await ex.deliver('b', 'second', {})).toBe('no_slot');
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'), 15_000, 'a settled');
    expect(ex.activeTurns).toBe(0);
    expect(await ex.deliver('b', 'second', {})).toBe('accepted');
  });

  it('a prompt Pi never answers or runs: the Worker is stopped, and only its exit gives the slot back', async () => {
    extraEnv = { FAKE_PI_DROP_PROMPT: '1' };
    extraOpts = { rpcTimeoutMs: 200, unknownPromptGraceMs: 600 };
    ex = makeExecutor();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    expect(await ex.deliver('a', 'lost', { inputId: 'I-1' })).toBe('unknown'); // never answered, nothing proves what Pi did
    expect(ex.activeTurns).toBe(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(ex.activeTurns).toBe(1); // still reserved while the process may be running something
    await until(() => !ex.hasWorker('a'), 15_000, 'the Worker was stopped');
    expect(ex.activeTurns).toBe(0);
    expect(events.find((e) => e.type === 'worker_exit')).toMatchObject({ ticketId: 'a', reason: 'stopped' });
  });
});

describe('#8 lowering maxWarmWorkers evicts the excess', () => {
  it('reconcile evicts the longest-idle evictable Workers regardless of their idle time, never a busy one', async () => {
    limits.maxWarmWorkers = 3;
    extraEnv = { FAKE_PI_TURN_MS: '3000' };
    ex = makeExecutor();
    for (const id of ['old', 'mid', 'new']) {
      await ex.startWorker(spec(id));
      await new Promise((r) => setTimeout(r, 30));
    }
    await ex.deliver('old', 'busy'); // `old` is the longest idle but is running a turn
    limits.maxWarmWorkers = 1;
    const evicted = await ex.reconcile();
    expect(evicted.sort()).toEqual(['mid', 'new']);
    expect(ex.hasWorker('old')).toBe(true);
    expect(await ex.reconcile()).toEqual([]); // only evictable Workers go: 1 remains (busy), limit holds
  });
});

describe('#9 a cold start that never succeeds is the launch handler\'s to report', () => {
  it('a Worker that dies before its handshake emits no worker_exit event (which would relaunch it forever)', async () => {
    extraEnv = { FAKE_PI_CRASH_AT_START: '1' };
    ex = makeExecutor();
    await expect(ex.startWorker(spec('w'))).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 300));
    expect(events.some((e) => e.type === 'worker_exit')).toBe(false);
    expect(ex.hasWorker('w')).toBe(false);
  });

  it('a failing model setup rejects the launch, leaves no process and emits no exit event', async () => {
    extraEnv = { FAKE_PI_FAIL_SET_MODEL: '1' };
    ex = makeExecutor();
    await expect(ex.startWorker(spec('w', { model: 'prov/unknown' }))).rejects.toThrow(/unknown model/);
    expect(events.some((e) => e.type === 'worker_exit')).toBe(false);
    expect(ex.status()).toEqual([]);
  });
});

describe('#2 the Router is serialized and a turn that survives its abort is killed', () => {
  it('withRouter holds the Router for the whole function: two evaluations never interleave', async () => {
    const order: string[] = [];
    const slow = ex.withRouter(async (prompt) => {
      order.push('a:start');
      await prompt('first', 10_000);
      order.push('a:end');
    });
    const quick = ex.withRouter(async (prompt) => {
      order.push('b:start');
      await prompt('second', 10_000);
      order.push('b:end');
    });
    await Promise.all([slow, quick]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
  });

  it('an aborted Router turn that does not end is killed: a retired evaluation can never act later', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '30000', FAKE_PI_IGNORE_ABORT: '1' };
    extraOpts = { routerAbortGraceMs: 300 };
    ex = makeExecutor();
    await expect(ex.routerPrompt('stuck', 300)).rejects.toBeInstanceOf(RouterTimeoutError);
    expect(ex.routerRunning).toBe(false);
    const pid = log().find((l) => l.start)!.pid as number;
    await until(() => !alive(pid), 10_000, 'router killed');
  });
});

describe('#1 children never receive the operator token or the people-API port', () => {
  it('SA_* variables of the daemon (operator token, state dir, CLI args) are stripped from every Pi child', () => {
    const env = childEnv(
      { PATH: 'p', SA_OPERATOR_TOKEN: 'secret', SA_STATE_DIR: 'C:/state', sa_cli_args_b64: 'x', SA_API_PORT: '8799', KEEP: 'yes' },
      'C:/pi/install',
      { SA_INTERNAL_URL: 'http://127.0.0.1:1', SA_INTERNAL_TOKEN: 'bridge', SA_ROLE: 'worker', SA_TICKET_ID: 'T-1' },
    );
    expect(Object.keys(env).filter((k) => /^sa_/i.test(k)).sort()).toEqual(['SA_INTERNAL_TOKEN', 'SA_INTERNAL_URL', 'SA_ROLE', 'SA_TICKET_ID']);
    expect(env.KEEP).toBe('yes');
    expect(JSON.stringify(env)).not.toContain('secret');
    expect(JSON.stringify(env)).not.toContain('8799');
  });

  it('a spawned Worker and Router see exactly their bridge identity', async () => {
    extraEnv = { SA_OPERATOR_TOKEN: 'op-secret-token', SA_API_PORT: '8799', SA_STATE_DIR: 'C:/somewhere' };
    ex = makeExecutor();
    await ex.startWorker(spec('w'));
    await ex.routerPrompt('hi', 10_000);
    for (const l of log().filter((x) => x.start)) {
      const env = l.start.env as Record<string, string>;
      expect(Object.keys(env).filter((k) => k.startsWith('SA_')).sort()).toEqual(
        l.start.env.SA_ROLE === 'worker' ? ['SA_INTERNAL_TOKEN', 'SA_INTERNAL_URL', 'SA_ROLE', 'SA_TICKET_ID'] : ['SA_INTERNAL_TOKEN', 'SA_INTERNAL_URL', 'SA_ROLE'],
      );
      expect(JSON.stringify(env)).not.toContain('op-secret-token');
      expect(JSON.stringify(env)).not.toContain('8799');
    }
  });
});
