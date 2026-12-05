import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Daemon, type DaemonOptions } from '../../src/runtime/daemon';
import { parseConfig } from '../../src/runtime/config';
import { expect } from 'vitest';
import { allowRepo, makeEngine } from '../engine/helpers';

export const FAKE_PI = resolve(import.meta.dirname, 'fixtures/fake-pi.mjs');
export const TEST_REPO = 'test/repo';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();

/** A small temporary git repo standing in for a source clone (never ATOM or plugin_poc). */
export function makeTempRepo(root: string, name = 'repo'): string {
  const dir = join(root, 'clones', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'hello.txt'), 'hello\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

export interface DaemonEnv {
  root: string;
  stateDir: string;
  repo: string;
  logFile: string;
  cleanup(): void;
}

/** Temp state dir with a temp repo, a policy that allows writing it, and the fake Pi env vars set for children. */
export function prepareDaemonEnv(extraEnv: Record<string, string> = {}): DaemonEnv {
  const root = mkdtempSync(join(tmpdir(), 'sa-daemon-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const repo = makeTempRepo(root);
  const logFile = join(root, 'pi-log.jsonl');
  // widen the policy through a normal engine session on the same state dir, then close it before the daemon starts
  const h = makeEngine({ dir: stateDir, repos: [TEST_REPO] });
  allowRepo(h, TEST_REPO);
  h.close();
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_PI_LOG: logFile,
    FAKE_PI_BRIDGE: '1',
    FAKE_PI_ROUTER_REPO: TEST_REPO,
    FAKE_PI_TURN_MS: '30',
    ...extraEnv,
  });
  return {
    root,
    stateDir,
    repo,
    logFile,
    cleanup() {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    },
  };
}

export function startDaemon(env: DaemonEnv, overrides: Record<string, unknown> = {}, extra: Partial<DaemonOptions> = {}): Promise<Daemon> {
  const config = parseConfig({
    port: 0,
    repos: { [TEST_REPO]: env.repo },
    piCliPath: FAKE_PI,
    stopGraceMs: 3000,
    tickMs: 200,
    ...overrides,
  });
  // no OS process-table query (PowerShell, seconds each on Windows) unless a test passes its own `executor` options
  return Daemon.start({ stateDir: env.stateDir, config, log: () => undefined, executor: { processTable: async () => [] }, ...extra });
}

export async function api(d: Daemon, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${d.port}/api/${path}`, {
    method,
    headers: { 'x-sa-request': '1', 'content-type': 'application/json', authorization: `Bearer ${d.operatorToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as { ok: boolean; result?: unknown; error?: { message: string } };
  if (!json.ok) throw new Error(`${res.status} ${json.error?.message}`);
  return json.result;
}

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 30_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function piLog(env: DaemonEnv): Array<Record<string, any>> {
  try {
    return readFileSync(env.logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * No process left behind: every pid is gone. Windows needs a moment to finish tearing a process down after it
 * exited (and much longer on a loaded machine), so this polls before it asserts.
 */
export async function expectGone(pids: Iterable<number>, timeoutMs = 20_000): Promise<void> {
  const list = [...pids];
  const end = Date.now() + timeoutMs;
  while (list.some(alive) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  for (const pid of list) expect(alive(pid), `pid ${pid} is still running`).toBe(false);
}


/**
 * Removes a test directory. A process that was just killed (or is being torn down by a loaded Windows) can keep its
 * working directory for a while: retry for up to a minute, and only then give up quietly (the temp directory is not
 * what these tests are about; leftover PROCESSES are asserted separately and are never swallowed).
 */
export async function rmTree(dir: string): Promise<void> {
  const end = Date.now() + 60_000;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw err;
      if (Date.now() > end) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
