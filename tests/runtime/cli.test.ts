import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Daemon } from '../../src/runtime/daemon';
import { alive, api, expectGone, FAKE_PI, piLog, prepareDaemonEnv, startDaemon, TEST_REPO, until, type DaemonEnv } from './daemon-helpers';

vi.setConfig({ testTimeout: 900_000, hookTimeout: 120_000 }); // every PowerShell start costs seconds, and far more on a loaded machine

const PS1 = resolve(import.meta.dirname, '../../bin/simple-agent.ps1');
const CMD = resolve(import.meta.dirname, '../../bin/simple-agent.cmd');

interface Run {
  code: number | null;
  out: string;
  err: string;
}

/**
 * Runs the real PowerShell 5.1 wrapper; stdout/stderr are decoded as UTF-8, exactly what a UTF-8 console shows.
 * Asynchronous on purpose: the daemon of most tests lives in this very process and must keep serving.
 */
function run(command: string, args: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    const timer = setTimeout(() => child.kill(), 420_000); // a PowerShell start can take minutes on a saturated machine; a kill here shows up as empty output
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    });
  });
}

const ps = (args: string[], env: Record<string, string | undefined> = {}): Promise<Run> =>
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', PS1, ...args], env);

let env: DaemonEnv;
let daemon: Daemon | null = null;
afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  await expectGone(piLog(env).filter((l) => l.start).map((l) => l.pid as number));
  env.cleanup();
});

const freePort = (): Promise<number> =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

describe('PowerShell CLI against an in-process daemon (fake Pi)', () => {
  it('Chinese text round-trips through ask, ticket show, answer and inbox', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);
    const common = ['--port', String(daemon.port), '--state-dir', env.stateDir];
    const request = '把 hello.txt 的内容改成中文问候 ASKME';
    // Windows PowerShell 5.1 drops embedded double quotes when it re-quotes arguments for a native command: the
    // wrapper hands the arguments over losslessly
    const quoted = 'say "hi" and \'single\' 然后 C:\\path with spaces & <angle> %PATH% $env:X';
    const q = await ps(['ask', quoted, '--no-wait', ...common]);
    expect(q.err).toBe('');
    expect(q.code).toBe(0);
    expect(Object.values(daemon.engine.core.s.intake.triggers).some((t) => (t.payload as { text?: string }).text === quoted)).toBe(true);

    const asked = await ps(['ask', request, ...common]);
    expect(asked.err).toBe('');
    expect(asked.code).toBe(0);
    expect(asked.out).toContain('Sent. Waiting for the Router...');
    expect(asked.out).toMatch(/Accepted as ticket T-[0-9a-f]+ "把 hello\.txt 的内容改成中文问候 ASKME"/);
    const ticketId = /ticket (T-[0-9a-f]+)/.exec(asked.out)![1]!;

    // the stored trigger holds the exact text
    const trig = Object.values(daemon.engine.core.s.intake.triggers).find((t) => t.sourceId === 'console' && (t.payload as { text?: string }).text === request);
    expect(trig).toBeTruthy();
    expect(trig!.human).toBe(true);
    expect(trig!.sourceId).toBe('console');

    await until(async () => (await api(daemon!, 'GET', `tickets/${ticketId}`)).stage === 'person/answer', 60_000, 'person/answer');
    const answer = '收到，请继续 ✓ 并保留 “引号”';
    const answered = await ps(['answer', ticketId, answer, ...common]);
    expect(answered.code).toBe(0);
    expect(answered.out).toContain(`Answer sent to ${ticketId}`);
    await until(async () => (await api(daemon!, 'GET', `tickets/${ticketId}`)).latestReport?.state === 'ready', 60_000, 'ready');
    const delivered = piLog(env).filter((l) => l.cmd === 'prompt').map((l) => String(l.message));
    expect(delivered.some((m) => m.includes(answer))).toBe(true);
    // the title came back through PowerShell and the daemon intact (inbox/show rendering: cli-run.test.ts, in-process)
    expect((await api(daemon, 'GET', `tickets/${ticketId}`)).title).toBe('把 hello.txt 的内容改成中文问候 ASKME');
  });

  it('worker upsert from a UTF-8 file, error exit codes and the .cmd wrapper (more subcommands: cli-run.test.ts)', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);
    const common = ['--port', String(daemon.port), '--state-dir', env.stateDir];

    const file = join(env.root, 'profile.json');
    writeFileSync(file, JSON.stringify({ description: '拆分 PR', charter: '每个 PR 不超过 300 行', defaultRepos: [TEST_REPO] }), 'utf8');
    const up = await ps(['worker', 'upsert', 'atom-pr-split', '--file', file, ...common]);
    expect(up.code).toBe(0);
    expect(up.out).toContain('revision 1');
    expect(daemon.engine.people.workerShow('atom-pr-split').doc.charter).toBe('每个 PR 不超过 300 行'); // the UTF-8 file arrived intact
    const stale = await ps(['worker', 'upsert', 'atom-pr-split', '--file', file, ...common]); // missing base revision
    expect(stale.code).toBe(1);
    expect(stale.err).toContain('base_revision');

    expect((await ps(['ticket', 'frobnicate', ...common])).code).toBe(2);

    const viaCmd = await run('cmd.exe', ['/c', CMD, 'inbox', ...common]);
    expect(viaCmd.out).toContain('Nothing needs you.');
  });
});

describe('start / ask / stop through the CLI (background daemon)', () => {
  it('starts a detached daemon, runs an ask end to end, and stops it leaving no process behind', async () => {
    env = prepareDaemonEnv();
    // a RELATIVE path in the config is resolved against the state directory, not the process's working directory
    writeFileSync(
      join(env.stateDir, 'config.json'),
      JSON.stringify({ repos: { [TEST_REPO]: join('..', 'clones', 'repo') }, piCliPath: FAKE_PI, stopGraceMs: 3000, tickMs: 200, port: 0 }),
    );
    const common = ['--state-dir', env.stateDir];

    // A configured `"port": 0` is "any free port" exactly like `--port 0`: `start` never probes the default port 8799, so a
    // foreign service there is no conflict (and is never contacted). The CLI finds the daemon from its own metadata.
    const hits: string[] = [];
    const foreign = createHttpServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(401).end('nope');
    });
    const bound = await new Promise<boolean>((r) => {
      foreign.once('error', () => r(false)); // 8799 is somebody else's here: the stronger scenario cannot be staged, the rest still runs
      foreign.listen(8799, '127.0.0.1', () => r(true));
    });
    let started: Run;
    try {
      started = await ps(['start', ...common]);
    } finally {
      if (bound) await new Promise<void>((r) => foreign.close(() => r()));
    }
    if (bound) expect(hits).toEqual([]);
    expect(started.err).toBe('');
    expect(started.code).toBe(0);
    expect(started.out).toContain('daemon started');
    const info = JSON.parse(readFileSync(join(env.stateDir, 'daemon.json'), 'utf8')) as { pid: number; port: number };
    expect(info.port).toBeGreaterThan(0);
    expect(started.out).toContain(`http://127.0.0.1:${info.port}/`);
    expect(alive(info.pid)).toBe(true);
    expect(readFileSync(join(env.stateDir, 'operator.token'), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    expect((await ps(['start', '--port', '0', ...common])).out).toContain('already running'); // the explicit flag too

    const asked = await ps(['ask', '帮我修复一个小问题', ...common]);
    expect(asked.code).toBe(0);
    expect(asked.out).toMatch(/Accepted as ticket T-[0-9a-f]+/);
    const ticketId = /ticket (T-[0-9a-f]+)/.exec(asked.out)![1]!;
    // poll over HTTP (a PowerShell start per poll costs seconds each): the same API the CLI uses, with the operator token
    const get = async (path: string): Promise<any> => {
      const res = await fetch(`http://127.0.0.1:${info.port}/api/${path}`, {
        headers: { 'x-sa-request': '1', authorization: `Bearer ${readFileSync(join(env.stateDir, 'operator.token'), 'utf8').trim()}` },
      });
      return ((await res.json()) as { result: unknown }).result;
    };
    await until(async () => (await get(`tickets/${ticketId}`)).latestReport?.state === 'ready', 300_000, 'ready ticket');

    const stopped = await ps(['stop', ...common]);
    expect(stopped.err).toBe('');
    expect(stopped.code).toBe(0);
    expect(stopped.out).toContain('daemon stopped');
    await until(() => !alive(info.pid), 20_000, 'daemon exit');
    const again = await ps(['stop', ...common]);
    expect(again.out + again.err).toContain('not running');
  });
});
