import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectGone } from './daemon-helpers';
import { LfLineParser, RpcClient, RpcError, type RpcRecord } from '../../src/runtime/rpc-client';

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-pi.mjs');
let dir: string;
const clients: RpcClient[] = [];

const alive = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function make(env: Record<string, string> = {}, args: string[] = [], script = FAKE): RpcClient {
  const c = new RpcClient({
    nodePath: process.execPath,
    cliPath: script,
    args: ['--mode', 'rpc', ...args],
    cwd: dir,
    env: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), ...env },
  });
  clients.push(c);
  c.start();
  return c;
}

const logLines = (): Array<Record<string, unknown>> => {
  try {
    return readFileSync(join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sa-rpc-'));
});
afterEach(async () => {
  const pids = clients.map((c) => c.pid);
  await Promise.all(clients.map((c) => c.stop(500).catch(() => undefined)));
  clients.length = 0;
  await expectGone(pids.filter((p): p is number => p !== undefined)); // no node child left behind
  rmSync(dir, { recursive: true, force: true });
});

describe('LfLineParser', () => {
  it('splits on LF only: U+2028/U+2029 inside a JSON string do not split a frame', () => {
    const p = new LfLineParser();
    const rec = JSON.stringify({ type: 'x', text: 'a\u2028b\u2029c\u0085d' });
    expect(rec).toContain('\u2028'); // JSON.stringify keeps them raw
    expect(p.push(`${rec}\n`)).toEqual([rec]);
    expect(JSON.parse(p.push(`${rec}\r\n`)[0]!).text).toBe('a\u2028b\u2029c\u0085d');
  });

  it('handles frames and multi-byte characters split across chunks', () => {
    const p = new LfLineParser();
    const bytes = Buffer.from('{"t":"中文"}\n{"t":2}\n', 'utf8');
    const out: string[] = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...p.push(bytes.subarray(i, i + 3)));
    expect(out).toEqual(['{"t":"中文"}', '{"t":2}']);
    expect(p.push('\n\n')).toEqual([]); // empty lines dropped
  });
});

describe('RpcClient against a fake Pi', () => {
  it('handshakes, runs a prompt to agent_settled and round-trips U+2028 in events', async () => {
    const c = make();
    const events: RpcRecord[] = [];
    c.onEvent((e) => events.push(e));
    const state = await c.request({ type: 'get_state' }, 10_000);
    expect(state.data).toMatchObject({ isStreaming: false });
    const { disposition, settled } = await c.prompt('hello \u2028 世界');
    expect(disposition).toBe('started');
    expect(await settled).toEqual({ aborted: false });
    const types = events.map((e) => e.type);
    expect(types.indexOf('agent_end')).toBeLessThan(types.indexOf('agent_settled'));
    const delta = events.find((e) => e.type === 'message_update') as unknown as { assistantMessageEvent: { delta: string } };
    expect(delta.assistantMessageEvent.delta).toContain('\u2028');
    // the prompt text with U+2028 arrived as one frame
    expect(logLines().find((l) => l.cmd === 'prompt')?.message).toBe('hello \u2028 世界');
    expect(c.badLines).toBe(0);
  });

  it('a prompt while streaming without streamingBehavior is rejected; with one it is queued', async () => {
    const c = make({ FAKE_PI_TURN_MS: '300' });
    await c.request({ type: 'get_state' }, 10_000);
    const first = await c.prompt('one');
    await expect(c.prompt('two')).rejects.toMatchObject({ code: 'rejected' });
    expect((await c.prompt('three', { streamingBehavior: 'followUp' })).disposition).toBe('queued');
    await first.settled;
  });

  it('survives stdin EPIPE: writes into a closed pipe fail cleanly, nothing is thrown', async () => {
    const script = join(dir, 'closes-stdin.mjs');
    writeFileSync(script, "import { closeSync } from 'node:fs'; closeSync(0); setTimeout(() => process.exit(0), 600);");
    const c = make({}, [], script);
    const results: PromiseSettledResult<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      results.push(...(await Promise.allSettled([c.request({ type: 'get_state' }, 150)])));
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    for (const r of results) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(RpcError);
    for (let i = 0; i < 200 && !c.exited; i++) await new Promise((r) => setTimeout(r, 50)); // 'close' can lag on a loaded machine
    await expect(c.send({ type: 'x' })).rejects.toBeInstanceOf(RpcError); // the process is gone by now
  });

  it('a request fails with code "closed" when the child exits, and exit listeners see a crash', async () => {
    const script = join(dir, 'dies.mjs');
    writeFileSync(script, 'setTimeout(() => process.exit(7), 100);');
    const c = make({}, [], script);
    const exit = new Promise<{ code: number | null; requested: boolean }>((r) => c.onExit(r));
    await expect(c.request({ type: 'get_state' }, 5000)).rejects.toMatchObject({ code: 'closed' });
    expect(await exit).toMatchObject({ code: 7, requested: false });
    await expect(c.send({ type: 'x' })).rejects.toMatchObject({ code: 'closed' });
  });

  it('reports a spawn failure instead of throwing', async () => {
    const c = new RpcClient({ nodePath: join(dir, 'no-such-node.exe'), cliPath: FAKE, args: [], cwd: dir, env: process.env });
    clients.push(c);
    c.start();
    await expect(c.request({ type: 'get_state' }, 3000)).rejects.toBeInstanceOf(RpcError);
    expect(c.exited).toBe(true);
  });

  it('cold start: a slow Pi answers late; a short command timeout does not lose the handshake', async () => {
    const c = make({ FAKE_PI_COLD_MS: '1200' });
    await expect(c.request({ type: 'get_state' }, 200)).rejects.toMatchObject({ code: 'timeout' });
    // the long-budget handshake (as the executor uses) succeeds once the process is up
    const state = await c.request({ type: 'get_state' }, 15_000);
    expect(state.success).toBe(true);
  });

  it('cancels a blocking extension_ui_request so the Worker is not stuck, and reports it', async () => {
    const c = make({ FAKE_PI_UI_REQUEST: '1' });
    const events: RpcRecord[] = [];
    c.onEvent((e) => events.push(e));
    await c.request({ type: 'get_state' }, 10_000);
    const { settled } = await c.prompt('go');
    await settled;
    const cancelled = events.find((e) => e.type === 'sa_ui_cancelled');
    expect(cancelled).toMatchObject({ method: 'confirm', title: 'Allow?' });
    const result = events.find((e) => e.type === 'fake_ui_result') as unknown as { reply: Record<string, unknown> };
    expect(result.reply).toMatchObject({ type: 'extension_ui_response', cancelled: true });
    expect(events.some((e) => e.type === 'extension_ui_request')).toBe(false); // not passed on as a dialog
  });

  it('graceful stop: abort while streaming, then stdin end; the process is gone and no kill was needed', async () => {
    const c = make({ FAKE_PI_TURN_MS: '5000' });
    await c.request({ type: 'get_state' }, 10_000);
    await c.prompt('long');
    await new Promise((r) => setTimeout(r, 100));
    expect(c.isStreaming).toBe(true);
    const pid = c.pid;
    await c.stop(5000);
    expect(alive(pid)).toBe(false);
    expect(c.exitInfo).toMatchObject({ code: 0, requested: true });
    const cmds = logLines().map((l) => l.cmd ?? l.stdin);
    expect(cmds.indexOf('abort')).toBeGreaterThan(-1);
    expect(cmds.indexOf('abort')).toBeLessThan(cmds.indexOf('end'));
  });

  it('stop falls back to a process-tree kill when Pi ignores the closed stdin', async () => {
    const c = make({ FAKE_PI_IGNORE_STDIN_END: '1' });
    await c.request({ type: 'get_state' }, 10_000);
    const pid = c.pid;
    const t0 = Date.now();
    await c.stop(400);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    expect(alive(pid)).toBe(false);
  });

  it('settled rejects when the process dies mid-run', async () => {
    const c = make({ FAKE_PI_TURN_MS: '5000' });
    await c.request({ type: 'get_state' }, 10_000);
    const { settled } = await c.prompt('long');
    await c.killTree();
    await expect(settled).rejects.toMatchObject({ code: 'closed' });
  });

  it('stop reports what happened: graceful, forced, and a failed kill (never swallowed)', async () => {
    const graceful = make();
    await graceful.request({ type: 'get_state' }, 10_000);
    expect(await graceful.stop(5000)).toEqual({ exited: true, forced: false });
    expect(await graceful.stop(5000)).toEqual({ exited: true, forced: false }); // idempotent

    const forced = make({ FAKE_PI_IGNORE_STDIN_END: '1' });
    await forced.request({ type: 'get_state' }, 10_000);
    expect(await forced.stop(300)).toEqual({ exited: true, forced: true });

    const stuck = new RpcClient({
      nodePath: process.execPath,
      cliPath: FAKE,
      args: ['--mode', 'rpc'],
      cwd: dir,
      env: { ...process.env, FAKE_PI_LOG: join(dir, 'log.jsonl'), FAKE_PI_IGNORE_STDIN_END: '1' },
      taskkillPath: join(dir, 'no-such-taskkill.exe'),
    });
    clients.push(stuck);
    stuck.start();
    await stuck.request({ type: 'get_state' }, 10_000);
    const pid = stuck.pid!;
    try {
      const out = await stuck.stop(300);
      expect(out.exited).toBe(false);
      expect(out.forced).toBe(true);
      expect(out.error).toMatch(/taskkill/);
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  });

  it('killProcessTree: a process that is already gone is not an error', async () => {
    const { killProcessTree } = await import('../../src/runtime/rpc-client');
    expect(await killProcessTree(2_000_000_000)).toEqual({ ok: true });
  });
});
