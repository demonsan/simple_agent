// Real Pi 1.6.0 smoke tests (DESIGN.md §9 L3). They make REAL model calls, so they only run with SA_REAL_PI=1:
//   $env:SA_REAL_PI = '1'; npx vitest run tests/e2e/pi-rpc-smoke.test.ts
// Only temporary state directories and temporary git repositories are used; the real ATOM / plugin_poc
// clones and their branches are never touched.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../../src/server/bridge';
import { parseConfig } from '../../src/runtime/config';
import { Daemon } from '../../src/runtime/daemon';
import { PiExecutor, type ExecutorEvent } from '../../src/runtime/pi-executor';
import { locatePi } from '../../src/runtime/pi-locator';
import { acceptTicket, makeEngine, tempDir } from '../engine/helpers';
import { api, expectGone, git, makeTempRepo, until } from '../runtime/daemon-helpers';

const REAL = process.env.SA_REAL_PI === '1';
const PROJECT = resolve(import.meta.dirname, '../..');
const MODEL = 'amd-claude-sonnet-5.5/claude-sonnet-5.5';

vi.setConfig({ testTimeout: 15 * 60_000, hookTimeout: 5 * 60_000 });

const pidsToCheck: number[] = [];
afterEach(async () => {
  await expectGone(pidsToCheck.splice(0)); // no Pi or node child left behind
});

describe.skipIf(!REAL)('real Pi smoke (SA_REAL_PI=1)', () => {
  it('(a) a Worker started with --agent SuperAgent sees and successfully calls sa_report', async () => {
    const t = tempDir('sa-real-a-');
    const h = makeEngine({ dir: join(t.dir, 'state') });
    const events: ExecutorEvent[] = [];
    const bridge = new Bridge({ engine: h.engine, onSubagents: (id, n) => executor.setSubagents(id, n) });
    await bridge.listen();
    const stateDir = join(t.dir, 'state');
    mkdirSync(join(stateDir, 'prompts'), { recursive: true });
    const routerPrompt = join(stateDir, 'prompts', 'router.md');
    writeFileSync(routerPrompt, 'unused');
    const executor: PiExecutor = new PiExecutor({
      location: locatePi(),
      stateDir,
      limits: () => ({ maxActiveTurns: 2, maxWarmWorkers: 2, coldStartTimeoutMs: 120_000 }),
      bridgeUrl: () => bridge.url,
      tokenFor: (role, id) => bridge.tokenFor(role, id),
      routerExtensionPath: join(PROJECT, 'extensions', 'router-ext.ts'),
      workerExtensionPath: join(PROJECT, 'extensions', 'worker-ext.ts'),
      routerPromptFile: routerPrompt,
      router: { model: MODEL, thinking: 'medium', sessionId: crypto.randomUUID() },
      graceMs: 15_000,
      onEvent: (e) => events.push(e),
    });
    try {
      h.engine.people.workerUpsert('default', { description: 'smoke', charter: '', model: MODEL, thinking: 'low' }, { baseRevision: 1 });
      const ticketId = acceptTicket(h, 'smoke: call sa_report');
      const rec = h.engine.core.ticket(ticketId);
      const overlay = readFileSync(join(PROJECT, 'prompts', 'worker-overlay.md'), 'utf8');
      const promptFile = join(stateDir, 'prompts', `worker-${ticketId}.md`);
      writeFileSync(promptFile, `${overlay}\n\nSkip model check and proceed with default models.\n`);
      const cwd = join(t.dir, 'ws');
      mkdirSync(cwd, { recursive: true });
      const t0 = Date.now();
      await executor.startWorker({
        ticketId,
        assignmentId: rec.core.assignments.at(-1)!.id,
        cwd,
        sessionId: rec.sessionId,
        resumeSessionFile: null,
        promptFile,
        skills: [],
        model: MODEL,
        thinking: 'low',
      });
      const pid = executor.status()[0]!.pid!;
      pidsToCheck.push(pid);
      console.log(`[smoke a] worker cold start ${Date.now() - t0} ms`);
      const res = await executor.deliver(
        ticketId,
        'Skip model check and proceed with default models.\nCall the sa_report tool exactly once with state "progress" and summary "smoke ok". Do nothing else, then stop.',
        { human: true },
      );
      expect(res).toBe('accepted');
      const report = await until(
        () => h.engine.core.ticket(ticketId).extra.reports.at(-1),
        8 * 60_000,
        'sa_report from the real Worker',
      );
      expect(report).toMatchObject({ state: 'progress', summary: expect.stringContaining('smoke ok') });
      await until(() => events.some((e) => e.type === 'worker_settled'), 2 * 60_000, 'agent_settled');
      console.log(`[smoke a] sa_report received: ${JSON.stringify(report)}`);
    } finally {
      await executor.shutdown();
      await bridge.close();
      h.close();
      t.cleanup();
    }
  });

  it('(b) end to end in a temporary git repo: ask -> Router accepts (profile default) -> Worker edits -> human_action -> answer -> ready', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-real-b-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true });
    const repoDir = makeTempRepo(root, 'smoke-repo');
    const REPO = 'smoke/repo';
    // a person widens the policy so the temp repo is writable (out-of-band approval, as in production)
    const { allowRepo, makeEngine: mk } = await import('../engine/helpers');
    const pre = mk({ dir: stateDir, repos: [REPO] });
    allowRepo(pre, REPO);
    pre.close();

    const daemon = await Daemon.start({
      stateDir,
      config: parseConfig({ port: 0, repos: { [REPO]: repoDir }, tickMs: 1000, stopGraceMs: 15_000 }),
      log: (m) => console.log(`[daemon] ${m}`),
    });
    try {
      const sourceHeadBefore = git(repoDir, 'rev-parse', 'HEAD');
      const request =
        `In the repository ${REPO}, create a file named greeting.txt whose only line is "hello from simple_agent". ` +
        'Use worker profile "default". After you created the file, ask the person with sa_report human_action ' +
        '"Should greeting.txt end with a trailing newline?" (state waiting) and stop. When the person answered, apply their answer ' +
        'to the file, commit it on your branch, and report state ready.';
      const { triggerId } = await api(daemon, 'POST', 'ask', { text: request });
      const t0 = Date.now();
      const outcome = await until(async () => {
        const o = await api(daemon, 'GET', `triggers/${triggerId}`);
        return o.decision && o.decision.kind !== 'unavailable' ? o : undefined;
      }, 6 * 60_000, 'Router decision');
      console.log(`[smoke b] Router decided ${outcome.decision.kind} after ${Date.now() - t0} ms; reason ${JSON.stringify(outcome.decision.reason)}`);
      expect(outcome.decision.kind).toBe('accept');
      const ticketId: string = outcome.ticket.id;
      expect(outcome.ticket.profile).toBe('default@1');
      expect(outcome.ticket.repos).toEqual([REPO]);

      const asked = await until(async () => {
        const t = await api(daemon, 'GET', `tickets/${ticketId}`);
        return t.stage === 'person/answer' ? t : undefined;
      }, 12 * 60_000, 'Worker human_action');
      console.log(`[smoke b] Worker asked after ${Date.now() - t0} ms: ${asked.attention.question}`);
      const wt = asked.worktrees[REPO];
      expect(wt.branch).toBe(`sa/${asked.shortName}`);
      const file = join(wt.path, 'greeting.txt');
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain('hello from simple_agent');
      expect(asked.attention.question.toLowerCase()).toContain('newline');
      // the source clone itself was not touched
      expect(git(repoDir, 'rev-parse', 'HEAD')).toBe(sourceHeadBefore);
      expect(git(repoDir, 'status', '--porcelain')).toBe('');

      await api(daemon, 'POST', `tickets/${ticketId}/answer`, { text: 'Yes, end the file with a trailing newline.' });
      const ready = await until(async () => {
        const t = await api(daemon, 'GET', `tickets/${ticketId}`);
        return t.latestReport?.state === 'ready' ? t : undefined;
      }, 12 * 60_000, 'Worker ready');
      console.log(`[smoke b] ready after ${Date.now() - t0} ms: ${ready.latestReport.summary}`);
      expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
      expect(git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(wt.branch);

      for (const w of daemon.executor.status()) if (w.pid) pidsToCheck.push(w.pid);
      if (daemon.executor.routerPid) pidsToCheck.push(daemon.executor.routerPid);
    } finally {
      await daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
