// Regression tests for round 2 of the independent review (process supervision). Each test failed before its fix.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoCapacityError, PiExecutor, RouterTimeoutError, inputTag, sessionHasInputTag, tagInput, type ExecutorEvent, type ExecutorLimits, type ExecutorOptions, type WorkerSpec } from '../../src/runtime/pi-executor';
import { alive, expectGone, rmTree } from './daemon-helpers';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 180_000 });

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-pi.mjs');
let dir: string;
let ex: PiExecutor;
let events: ExecutorEvent[];
let limits: ExecutorLimits;
let extraEnv: NodeJS.ProcessEnv;
let extraOpts: Partial<ExecutorOptions>;
const leaked: number[] = [];

const log = (): Array<Record<string, any>> => {
  try {
    return readFileSync(join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const until = async (fn: () => boolean | Promise<boolean>, ms = 20_000, what = 'condition'): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const pidOf = (id: string): number => ex.status().find((s) => s.ticketId === id)!.pid!;
const childPids = (): number[] => log().filter((l) => l.child).map((l) => l.child as number);

function opts(): ExecutorOptions {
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
    graceMs: 1000,
    baseEnv: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), ...extraEnv },
    processTable: async () => [],
    onEvent: (e) => events.push(e),
    ...extraOpts,
  };
}
const make = (): PiExecutor => new PiExecutor(opts());

const spec = (id: string, over: Partial<WorkerSpec> = {}): WorkerSpec => {
  const cwd = join(dir, 'ws', id);
  mkdirSync(cwd, { recursive: true });
  return { ticketId: id, assignmentId: `A-${id}`, cwd, sessionId: `sess-${id}`, resumeSessionFile: null, promptFile: join(dir, `p-${id}.md`), skills: [], ...over };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-exec2-'));
  events = [];
  limits = { maxActiveTurns: 2, maxWarmWorkers: 3, coldStartTimeoutMs: 20_000 };
  extraEnv = {};
  extraOpts = {};
  leaked.length = 0;
  ex = make();
});
afterEach(async () => {
  const started = log().filter((l) => l.start).map((l) => l.pid as number);
  for (const pid of leaked) {
    try {
      process.kill(pid, 'SIGKILL'); // processes the test deliberately made unkillable for the executor
    } catch {
      // gone
    }
  }
  await ex.shutdown().catch(() => undefined);
  for (const c of childPids()) {
    try {
      process.kill(c, 'SIGKILL');
    } catch {
      // gone
    }
  }
  await expectGone(started);
  await expectGone(childPids()); // a child still holds its working directory: the temp dir cannot be removed before
  // a killed process can keep its working directory for a while after it is gone from the table (busy machine)
  await rmTree(dir);
});

describe('#2a Router prompt acknowledgement timeout', () => {
  it('a prompt Pi never acknowledges reaps the Router before the lock is released: no old turn survives, a fresh Router serves the next evaluation', async () => {
    extraEnv = { FAKE_PI_DROP_PROMPT: 'router' };
    extraOpts = { rpcTimeoutMs: 300 };
    ex = make();
    await expect(ex.routerPrompt('first evaluation', 10_000)).rejects.toBeInstanceOf(RouterTimeoutError);
    const first = log().filter((l) => l.start)[0]!.pid as number;
    // by the time the caller sees the error, the process that might still run that turn is dead (verified)
    expect(alive(first)).toBe(false);
    expect(ex.routerRunning).toBe(false);
    // the next evaluation does not run into "Agent is already processing": it gets a NEW process
    await expect(ex.routerPrompt('second evaluation', 10_000)).rejects.toBeInstanceOf(RouterTimeoutError);
    const starts = log().filter((l) => l.start).map((l) => l.pid);
    expect(new Set(starts).size).toBe(2);
  });
});

describe('#3 eviction cannot use a snapshot that predates the Worker\'s latest activity', () => {
  it('a turn that starts and settles while the process snapshot is being taken invalidates the candidate', async () => {
    let first = true;
    extraOpts = {
      processTable: async () => {
        if (first && ex.hasWorker('w')) {
          first = false;
          // in the gap: the Worker runs a turn that starts a (non-blocking) subagent child, and settles;
          // the snapshot this call returns was taken BEFORE that child existed
          await ex.deliver('w', 'please SPAWN_CHILD');
          await until(() => events.some((e) => e.type === 'worker_settled'));
        }
        return [];
      },
    };
    ex = make();
    await ex.startWorker(spec('w'));
    expect(await ex.evictIdle(0)).toEqual([]); // before the fix: evicted although its child is alive
    expect(ex.hasWorker('w')).toBe(true);
    expect(childPids()).toHaveLength(1);
    // with no activity during the next snapshot the very same Worker is evictable again (the guard is not a latch)
    expect(await ex.evictIdle(0)).toEqual(['w']);
  });

  it('once an eviction is decided the instance is pinned: a delivery in the stop window is refused, not lost into a dying process', async () => {
    extraEnv = { FAKE_PI_IGNORE_STDIN_END: '1' };
    extraOpts = { graceMs: 700 };
    ex = make();
    await ex.startWorker(spec('w'));
    const stopping = ex.stopWorker('w', 'evicted');
    await expect(ex.deliver('w', 'too late')).rejects.toMatchObject({ code: 'closed' });
    await stopping;
    expect(ex.hasWorker('w')).toBe(false);
  });

  it('concurrent reconcile() ticks never double-evict below maxWarmWorkers', async () => {
    ex = make();
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    limits.maxWarmWorkers = 1;
    const [r1, r2] = await Promise.all([ex.reconcile(), ex.reconcile()]);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(ex.status()).toHaveLength(1);
  });
});

describe('#4 every process is owned until it is verified gone', () => {
  it('a Router that could not be stopped stays owned: it is reported, nothing starts beside it', async () => {
    extraEnv = { FAKE_PI_IGNORE_STDIN_END: '1' };
    extraOpts = { taskkillPath: join(dir, 'no-such-taskkill.exe'), graceMs: 300 };
    ex = make();
    await ex.routerPrompt('hello', 10_000);
    const pid = ex.routerPid!;
    leaked.push(pid);
    const failures = await ex.stopRouter();
    expect(failures.join('\n')).toMatch(/still running/);
    expect(ex.routerPid).toBe(pid); // ownership kept (before the fix `this.router` was dropped first)
    await expect(ex.routerPrompt('again', 5_000)).rejects.toThrow(/could not be stopped; refusing/);
    expect(log().filter((l) => l.start)).toHaveLength(1);
    const report = await ex.shutdown();
    expect(report.failures.length).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true); // honest: it is still there, and it was reported
  });

  it('a Worker whose start failed but could not be killed is quarantined, not forgotten', async () => {
    extraEnv = { FAKE_PI_FAIL_SET_MODEL: '1', FAKE_PI_IGNORE_STDIN_END: '1' };
    extraOpts = { taskkillPath: join(dir, 'no-such-taskkill.exe'), graceMs: 300 };
    ex = make();
    await expect(ex.startWorker(spec('w', { model: 'prov/unknown' }))).rejects.toThrow(/unknown model/);
    const pid = log().find((l) => l.start)!.pid as number;
    leaked.push(pid);
    expect(ex.status()).toEqual([expect.objectContaining({ ticketId: 'w', quarantined: true })]);
    const report = await ex.shutdown();
    expect(report.failures.join('\n')).toMatch(/process \d+ is still running/);
  });

  it('a failed eviction is not retried in a loop: the process is quarantined and admission fails cleanly (and fast)', async () => {
    extraEnv = { FAKE_PI_IGNORE_STDIN_END: '1' };
    extraOpts = { taskkillPath: join(dir, 'no-such-taskkill.exe'), graceMs: 300 };
    limits.maxWarmWorkers = 1;
    ex = make();
    await ex.startWorker(spec('a'));
    leaked.push(pidOf('a'));
    await expect(ex.startWorker(spec('b'))).rejects.toBeInstanceOf(NoCapacityError);
    expect(ex.status().find((s) => s.ticketId === 'a')).toMatchObject({ quarantined: true });
    // a second attempt does not select (and try to kill) the quarantined process again
    const t0 = Date.now();
    await expect(ex.startWorker(spec('b'))).rejects.toBeInstanceOf(NoCapacityError);
    expect(Date.now() - t0).toBeLessThan(200);
    await expect(ex.deliver('a', 'x')).rejects.toMatchObject({ code: 'closed' });
    expect(log().filter((l) => l.stdin === 'end')).toHaveLength(1); // one stop attempt only
    expect(await ex.evictIdle(0)).toEqual([]); // and the idle sweep skips it too
  });

  it.skipIf(process.platform !== 'win32')('an unexpected Worker exit reaps the descendants it left behind (real process table)', async () => {
    ex = new PiExecutor({ ...opts(), processTable: undefined });
    await ex.startWorker(spec('w'));
    await ex.deliver('w', 'please SPAWN_CHILD');
    await until(() => childPids().length === 1 && events.some((e) => e.type === 'worker_settled'));
    const child = childPids()[0]!;
    process.kill(pidOf('w'), 'SIGKILL'); // the Worker dies on its own: nobody asked it to stop
    await until(() => events.some((e) => e.type === 'worker_exit'), 20_000, 'exit event');
    await until(() => !alive(child), 60_000, 'the orphaned child was reaped in the background'); // before the fix it lived on
    expect(events.find((e) => e.type === 'worker_exit')).toMatchObject({ reason: 'crashed' });
  });
});

describe('#5 delivery confirmation is verified in the session file', () => {
  it("sessionHasInputTag finds exactly the input's correlation tag in a USER message, ignores assistant text, other ids and half-written lines", () => {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    expect(sessionHasInputTag(file, 'I-1')).toBe(false);
    appendFileSync(file, `${JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: tagInput('hello', 'I-1') }] } })}\n`);
    expect(sessionHasInputTag(file, 'I-1')).toBe(false); // an assistant message quoting the tag proves nothing
    appendFileSync(file, `${JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: tagInput('world', 'I-12') }] } })}\n{"type":"mess`);
    expect(sessionHasInputTag(file, 'I-12')).toBe(true);
    expect(sessionHasInputTag(file, 'I-1')).toBe(false); // I-1 is not a prefix match of I-12: the tag is closed
    expect(inputTag('I-1')).toBe('[sa-input:I-1]');
    expect(sessionHasInputTag(join(dir, 'missing.jsonl'), 'x')).toBe(false);
  });

  it('message_end alone does not confirm: the event comes only once the message is in the persisted session', async () => {
    extraEnv = { FAKE_PI_NO_USER_ECHO: '' };
    ex = make();
    await ex.startWorker(spec('w'));
    const sessionFile = join(dir, 'sessions', 'workers', 'w', 'sess-w.jsonl');
    expect(await ex.deliver('w', 'persist me', { inputId: 'I-1' })).toBe('accepted');
    // the fake announces message_end first and appends to the file 60 ms later (like Pi 1.6.0)
    await until(() => events.some((e) => e.type === 'worker_settled'));
    await until(() => events.some((e) => e.type === 'input_confirmed'));
    expect(sessionHasInputTag(sessionFile, 'I-1')).toBe(true); // at the moment of the event the file had it
  });

  it('a message that never reaches the session file is never confirmed by the executor (the engine decides at settle)', async () => {
    extraOpts = { confirmWaitMs: 400 };
    // a Worker whose session file is not the one Pi writes: the verification cannot succeed
    ex = make();
    await ex.startWorker(spec('w'));
    rmSync(join(dir, 'sessions', 'workers', 'w', 'sess-w.jsonl'), { force: true });
    mkdirSync(join(dir, 'sessions', 'workers', 'w', 'sess-w.jsonl'), { recursive: true }); // unreadable as a file
    await ex.deliver('w', 'lost message', { inputId: 'I-9' });
    await until(() => events.some((e) => e.type === 'worker_settled'));
    await sleep(1000);
    expect(events.some((e) => e.type === 'input_confirmed')).toBe(false);
    expect(events.find((e) => e.type === 'worker_settled')).toMatchObject({ aborted: false });
  });
});

describe('#6 the turn slot outlives every prompt request', () => {
  it('a follow-up that Pi processes only after the running turn settled keeps the slot: no second Worker takes it meanwhile', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300', FAKE_PI_CMD_DELAY_MS: '900' };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'first')).toBe('accepted');
    const follow = ex.deliver('a', 'follow-up'); // mid-run: Pi will only get to it after the run settled
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'));
    expect(ex.status().find((s) => s.ticketId === 'a')!.turnActive).toBe(false); // the run is over ...
    expect(ex.activeTurns).toBe(1); // ... but the request is still outstanding: the slot is still held
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot'); // before the fix: accepted, two runs at once
    expect(await follow).toBe('accepted');
    // the follow-up now starts its own run on the slot that was kept for it, and the slot is free only after it
    expect(await ex.deliver('b', 'still no slot')).toBe('no_slot');
    await until(() => events.filter((e) => e.type === 'worker_settled' && e.ticketId === 'a').length === 2);
    await until(() => ex.activeTurns === 0);
    expect(await ex.deliver('b', 'now')).toBe('accepted');
  });

  it('a timed-out follow-up on a RUNNING Worker has an unknown outcome too: the slot stays after the run settles, until Pi proves what happened', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '1500', FAKE_PI_CMD_DELAY_MS: '3500' };
    extraOpts = { rpcTimeoutMs: 1000, unknownPromptGraceMs: 8000 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'first')).toBe('accepted');
    expect(await ex.deliver('a', 'follow-up', { inputId: 'I-1' })).toBe('unknown'); // RPC timed out, nothing proves it: NOT `accepted`
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'));
    expect(ex.activeTurns).toBe(1); // the run settled, the unknown prompt may still start one: slot held
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    expect(ex.hasWorker('a')).toBe(true); // a long run is not "silence": it is not killed
    // the delayed prompt does start a run (agent_start proves it); the slot is released after that run settles
    await until(() => events.filter((e) => e.type === 'worker_turn_started' && e.ticketId === 'a').length === 2, 30_000);
    await until(() => ex.activeTurns === 0, 30_000);
    expect(await ex.deliver('b', 'now')).not.toBe('no_slot');
  });

  it('an unknown prompt that Pi never acts on after the run settled: the silent Worker is stopped and only its exit frees the slot', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '1500', FAKE_PI_CMD_DELAY_MS: '60000' };
    extraOpts = { rpcTimeoutMs: 1000, unknownPromptGraceMs: 600 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    expect(await ex.deliver('a', 'first')).toBe('accepted');
    expect(await ex.deliver('a', 'swallowed follow-up')).toBe('unknown');
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'));
    expect(ex.activeTurns).toBe(1);
    await until(() => !ex.hasWorker('a'), 20_000, 'the silent Worker was stopped');
    expect(ex.activeTurns).toBe(0);
    expect(events.find((e) => e.type === 'worker_exit')).toMatchObject({ ticketId: 'a', reason: 'stopped' });
  });
});

describe('#6 (round 3) an unrelated settle is no evidence for a timed-out follow-up', () => {
  it('the old run settles BEFORE the follow-up RPC times out: the slot is still held (unknown), and a second non-human Worker gets no_slot', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300', FAKE_PI_CMD_DELAY_MS: '1800' };
    extraOpts = { rpcTimeoutMs: 900, unknownPromptGraceMs: 8000 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    await ex.deliver('a', 'first');
    // sent mid-run, answered only at ~1800 ms: the run settles at ~300 ms, the RPC times out at ~900 ms. Before the fix the
    // settle emptied `expecting` and the timeout read the missing entry as "Pi saw it": slot released, outcome "accepted".
    expect(await ex.deliver('a', 'follow-up', { inputId: 'I-1' })).toBe('unknown');
    expect(events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a')).toBe(true); // the settle came first
    expect(ex.activeTurns).toBe(1);
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    // Pi does process it later (agent_start): that is the proof, the slot is released after that run
    await until(() => events.filter((e) => e.type === 'worker_turn_started' && e.ticketId === 'a').length === 2, 30_000);
    await until(() => ex.activeTurns === 0, 30_000);
    expect(await ex.deliver('b', 'now')).not.toBe('no_slot');
  });

  it('the RPC times out BEFORE the old run settles: same result (unknown), slot held across the settle', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '2500', FAKE_PI_CMD_DELAY_MS: '5000' };
    extraOpts = { rpcTimeoutMs: 1000, unknownPromptGraceMs: 8000 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'first')).toBe('accepted');
    expect(await ex.deliver('a', 'follow-up', { inputId: 'I-1' })).toBe('unknown');
    expect(events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a')).toBe(false); // timeout first
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'), 20_000);
    expect(ex.activeTurns).toBe(1);
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
  });

  it('a prompt that Pi answers in time is accepted, never unknown', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300' };
    extraOpts = { rpcTimeoutMs: 3000 };
    ex = make();
    await ex.startWorker(spec('a'));
    expect(await ex.deliver('a', 'plain', { inputId: 'I-1' })).toBe('accepted'); // answered in time: not unknown
  });
});

describe('#8 (round 3) maxWarmWorkers is read live during admission', () => {
  it('lowering the cap while admission awaits the eviction snapshot never leaves more Workers than the live cap', async () => {
    let gated = false;
    let tableCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    extraOpts = {
      processTable: async () => {
        tableCalls++;
        if (gated) await gate;
        return [];
      },
    };
    limits.maxWarmWorkers = 2;
    ex = make();
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    gated = true;
    const third = ex.startWorker(spec('c')); // full at 2: it needs an eviction and waits for the process snapshot
    await until(() => tableCalls >= 1, 20_000, 'the snapshot is being taken');
    limits.maxWarmWorkers = 1; // an operator lowers the cap meanwhile
    gated = false;
    release();
    await third;
    expect(ex.status().map((s) => s.ticketId)).toEqual(['c']); // before the fix: a evicted, then c spawned beside b (2 > 1)
  });

  it('a cap lowered while the launch guard runs is honoured right before the spawn', async () => {
    limits.maxWarmWorkers = 2;
    ex = make();
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'), { guard: () => void (limits.maxWarmWorkers = 1) });
    expect(ex.status().map((s) => s.ticketId)).toEqual(['b']);
  });
});

describe('#5 (round 4) each input is correlated by its own tag', () => {
  it('the same text sent twice: only the input whose message really reached the session file is confirmed', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300', FAKE_PI_ECHO_LIMIT: '1' }; // the second append never lands (a crash before it)
    extraOpts = { confirmWaitMs: 800 };
    ex = make();
    await ex.startWorker(spec('w'));
    expect(await ex.deliver('w', 'please continue', { inputId: 'I-1' })).toBe('accepted');
    expect(await ex.deliver('w', 'please continue', { inputId: 'I-2' })).toBe('accepted'); // the very same text, queued behind it
    await until(() => events.some((e) => e.type === 'worker_settled'));
    await until(() => events.some((e) => e.type === 'input_confirmed'));
    await sleep(1500); // longer than the confirmation window of the second one
    // before the fix both were confirmed: the first message's text satisfied the second input's check too
    expect(events.filter((e) => e.type === 'input_confirmed').map((e) => (e as { inputId: string }).inputId)).toEqual(['I-1']);
    expect(log().filter((l) => l.cmd === 'prompt').map((l) => l.message)).toEqual([tagInput('please continue', 'I-1'), tagInput('please continue', 'I-2')]);
  });
});

describe('#6 (round 4) an unknown prompt is resolved only by its own evidence', () => {
  it('an intervening run that nobody prompted does not clear it: the slot stays held, further prompts are deferred, until THAT prompt is correlated', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300', FAKE_PI_CMD_DELAY_MS: '3000', FAKE_PI_SELF_RUN_MS: '1300' };
    extraOpts = { rpcTimeoutMs: 700, unknownPromptGraceMs: 30_000 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    await ex.deliver('a', 'first'); // run A: 0-300 ms; Pi starts a run of its own at ~1300 ms
    expect(await ex.deliver('a', 'delayed follow-up', { inputId: 'I-1' })).toBe('unknown'); // Pi gets to it only at ~3000 ms
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    expect(await ex.deliver('a', 'one more')).toBe('no_slot'); // deferred: nothing new races the unknown prompt
    const turns = (): number => events.filter((e) => e.type === 'worker_turn_started' && e.ticketId === 'a').length;
    await until(() => turns() === 2, 30_000, "Pi's own run starts");
    await until(() => events.filter((e) => e.type === 'worker_settled' && e.ticketId === 'a').length === 2, 30_000, "Pi's own run settles");
    // before the fix the intervening agent_start cleared the Worker-wide doubt: the slot was free here, a second Worker
    // took it, and then the delayed follow-up started a second concurrent run
    expect(ex.activeTurns).toBe(1);
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    await until(() => turns() === 3, 30_000, 'the delayed follow-up starts its run');
    await until(() => ex.activeTurns === 0, 30_000);
    expect(await ex.deliver('b', 'now')).not.toBe('no_slot');
  });

  it('a Worker that never acts on the unknown prompt is stopped after the grace, and only its exit releases the slot', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '300', FAKE_PI_CMD_DELAY_MS: '60000', FAKE_PI_SELF_RUN_MS: '900' };
    extraOpts = { rpcTimeoutMs: 200, unknownPromptGraceMs: 1500 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.deliver('a', 'first');
    expect(await ex.deliver('a', 'swallowed', { inputId: 'I-1' })).toBe('unknown');
    await until(() => events.filter((e) => e.type === 'worker_settled').length === 2, 30_000, "the intervening run settled"); // not a resolution
    expect(ex.hasWorker('a')).toBe(true);
    await until(() => !ex.hasWorker('a'), 30_000, 'the silent Worker was stopped after the grace');
    expect(ex.activeTurns).toBe(0);
  });
});

describe('#6 (round 5) an acknowledged start keeps the slot until agent_start or the exit', () => {
  it('agent_start later than startGraceMs: time does not release the slot; the silent Worker is stopped, and only its exit frees it', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '100', FAKE_PI_START_DELAY_MS: '60000' }; // acknowledged at once, agent_start never in time
    extraOpts = { startGraceMs: 500 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'go')).toBe('accepted'); // disposition "started"
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    // past the grace the slot used to be given away (pendingStart cleared by the timer) while Pi could still start its run
    let gaveAway = false;
    const end = Date.now() + 1500;
    while (Date.now() < end && ex.hasWorker('a')) {
      if ((await ex.deliver('b', 'still no slot')) !== 'no_slot') gaveAway = true;
      await sleep(50);
    }
    expect(gaveAway).toBe(false);
    await until(() => !ex.hasWorker('a'), 30_000, 'the silent Worker was stopped');
    expect(events.find((e) => e.type === 'worker_exit' && e.ticketId === 'a')).toMatchObject({ reason: 'stopped' });
    expect(events.some((e) => e.type === 'worker_turn_started' && e.ticketId === 'a')).toBe(false); // it never started
    expect(ex.activeTurns).toBe(0); // the exit released the slot
    expect(await ex.deliver('b', 'now')).not.toBe('no_slot');
  });

  it('a start that does arrive (even after most of the grace) releases the slot by its settle, and nothing is stopped', async () => {
    extraEnv = { FAKE_PI_TURN_MS: '100', FAKE_PI_START_DELAY_MS: '600' };
    extraOpts = { startGraceMs: 3000 };
    ex = make();
    limits.maxActiveTurns = 1;
    await ex.startWorker(spec('a'));
    await ex.startWorker(spec('b'));
    expect(await ex.deliver('a', 'go')).toBe('accepted');
    expect(await ex.deliver('b', 'second Worker')).toBe('no_slot');
    await until(() => events.some((e) => e.type === 'worker_settled' && e.ticketId === 'a'), 30_000);
    await until(() => ex.activeTurns === 0, 30_000);
    expect(ex.hasWorker('a')).toBe(true);
    expect(await ex.deliver('b', 'now')).not.toBe('no_slot');
  });
});

describe('#7 the launch guard runs after admission, right before the spawn', () => {
  it('a guard that refuses prevents the spawn, after the eviction it waited for', async () => {
    limits.maxWarmWorkers = 1;
    ex = make();
    await ex.startWorker(spec('old'));
    const order: string[] = [];
    await expect(
      ex.startWorker(spec('new'), {
        guard: () => {
          order.push(`guard, old resident: ${ex.hasWorker('old')}`);
          throw new Error('policy changed while waiting');
        },
      }),
    ).rejects.toThrow(/policy changed while waiting/);
    expect(order).toEqual(['guard, old resident: false']); // admission (the eviction) came first, then the guard
    expect(log().filter((l) => l.start)).toHaveLength(1); // no process for `new`
    expect(ex.hasWorker('new')).toBe(false);
    // an allowing guard spawns normally
    await ex.startWorker(spec('new'), { guard: () => undefined });
    expect(ex.hasWorker('new')).toBe(true);
  });
});
