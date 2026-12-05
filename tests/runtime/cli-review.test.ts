// Regression tests for the independent review of M2 (CLI layer). Each test failed before its fix.
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeArgv, encodeArgv } from '../../src/cli/argv';
import { probePort } from '../../src/cli/probe';
import { runCli } from '../../src/cli/run';
import type { Daemon } from '../../src/runtime/daemon';
import { expectGone, piLog, prepareDaemonEnv, startDaemon, type DaemonEnv } from './daemon-helpers';

async function cli(common: string[], ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli([...args, ...common], { out: (t) => (out += t), err: (t) => (err += t), env: process.env });
  return { code, out, err };
}

describe('lossless argument transfer (PowerShell -> node)', () => {
  it('round-trips quotes, unicode, backslashes, empty strings and an empty list', () => {
    for (const args of [
      [],
      [''],
      ['say "hi"', "it's", '中文 ✓', 'C:\\path with spaces\\', '%PATH% $env:X <>&|', '--flag=va"lue'],
    ]) {
      expect(decodeArgv(encodeArgv(args))).toEqual(args);
    }
    expect(() => decodeArgv(Buffer.from('{"a":1}').toString('base64'))).toThrow(/array of strings/);
  });
});

describe('operator token in the CLI', () => {
  let env: DaemonEnv;
  let daemon: Daemon;
  afterEach(async () => {
    await daemon.stop();
    await expectGone(piLog(env).filter((l) => l.start).map((l) => l.pid as number));
    env.cleanup();
  });

  it('a CLI without the operator token (another state dir) is refused with a clear message; with it, commands work', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);
    const noToken = mkdtempSync(join(tmpdir(), 'sa-notoken-'));
    try {
      const denied = await cli(['--port', String(daemon.port), '--state-dir', noToken], 'inbox');
      expect(denied.code).toBe(1);
      expect(denied.err).toContain('operator token');
      expect((await cli(['--port', String(daemon.port), '--state-dir', env.stateDir], 'inbox')).out).toContain('Nothing needs you.');
      // a daemon that does not accept this state dir's token is NOT this state dir's daemon: a port conflict, not "running"
      const again = await cli(['--port', String(daemon.port), '--state-dir', noToken], 'start');
      expect(again.code).toBe(1);
      expect(again.err).toContain('port conflict');
      // the right state dir recognizes its own daemon (authenticated health naming that very directory)
      const mine = await cli(['--port', String(daemon.port), '--state-dir', env.stateDir], 'start');
      expect(mine.out).toContain('already running');
    } finally {
      rmSync(noToken, { recursive: true, force: true });
    }
  });

  it('worker proposals / approve / reject: the Router proposes, only this command makes it effective', async () => {
    env = prepareDaemonEnv();
    daemon = await startDaemon(env);
    const common = ['--port', String(daemon.port), '--state-dir', env.stateDir];
    const eng = daemon.engine;
    const { threadKey } = eng.people.ask('IGNORE make me a splitter profile');
    const ev = eng.system.beginEval(threadKey) as { triggers: Array<{ id: string }> };
    const a = eng.router.workerProfileUpsert({ id: 'splitter', description: 'splits PRs', charter: 'small PRs', trigger_id: ev.triggers[0]!.id }) as { proposal_id: string };
    const b = eng.router.workerProfileUpsert({ id: 'reviewer', description: 'reviews', charter: 'strict', trigger_id: ev.triggers[0]!.id }) as { proposal_id: string };
    eng.router.route([{ kind: 'ignore', trigger_id: ev.triggers[0]!.id }]);

    const listed = await cli(common, 'worker', 'proposals');
    expect(listed.out).toContain(a.proposal_id);
    expect(listed.out).toContain('asked by: IGNORE make me a splitter profile');
    expect((await cli(common, 'inbox')).out).toContain(`worker approve ${a.proposal_id}`);
    expect((await cli(common, 'worker', 'list')).out).not.toContain('splitter');

    const approved = await cli(common, 'worker', 'approve', a.proposal_id);
    expect(approved.out).toContain('Profile splitter is now at revision 1');
    expect((await cli(common, 'worker', 'list')).out).toContain('splitter');
    expect((await cli(common, 'worker', 'reject', b.proposal_id)).out).toContain('Rejected');
    expect((await cli(common, 'worker', 'approve', b.proposal_id)).code).toBe(1);
    expect((await cli(common, 'worker', 'proposals')).out).toContain('No pending worker profile proposals.');
    expect((await cli(common, 'worker', 'history', 'splitter')).out).toMatch(/1\s+console/);
  });
});

describe('start/stop only trust THIS state directory\'s daemon (#19)', () => {
  let server: Server;
  let stateDir: string;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** A listener that is not a simple-agent daemon, or one that belongs to another state directory. */
  async function listen(handler: (url: string) => { status: number; body: unknown }): Promise<number> {
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      const r = handler(req.url ?? '');
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
    (server as Server & { hits: string[] }).hits = hits;
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    stateDir = mkdtempSync(join(tmpdir(), 'sa-probe-'));
    writeFileSync(join(stateDir, 'operator.token'), 'd'.repeat(64));
    return (server.address() as { port: number }).port;
  }
  const hitsOf = (): string[] => (server as Server & { hits: string[] }).hits;

  it('an unrelated service answering 401 on the port is a port conflict, never "already running", and no daemon is launched beside it', async () => {
    const port = await listen(() => ({ status: 401, body: { ok: false, error: { message: 'nope' } } }));
    const r = await cli(['--port', String(port), '--state-dir', stateDir], 'start');
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('already running');
    expect(r.err).toContain('port conflict');
    expect(r.err).toContain('--port');
    expect(hitsOf()).toEqual(['GET /api/health']); // it only probed; nothing was launched (a launch would take ~seconds and write daemon.json)
  });

  it('a daemon of ANOTHER state directory on the port is a port conflict too', async () => {
    const other = join(tmpdir(), 'some-other-state');
    const port = await listen(() => ({ status: 200, body: { ok: true, result: { ok: true, pid: 1, port: 1, startedAt: Date.now(), stateDir: other, needsAttentionCount: 0 } } }));
    const r = await cli(['--port', String(port), '--state-dir', stateDir], 'start');
    expect(r.code).toBe(1);
    expect(r.err).toContain('another state directory');
    expect(r.err).toContain(other);
  });

  it('an authenticated health answer that names this state directory is "already running"', async () => {
    let dirForHealth = '';
    const port = await listen(() => ({ status: 200, body: { ok: true, result: { ok: true, pid: 4242, port: 1, startedAt: Date.now(), stateDir: dirForHealth, needsAttentionCount: 0 } } }));
    dirForHealth = stateDir;
    const r = await cli(['--port', String(port), '--state-dir', stateDir], 'start');
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('already running');
  });

  it('stop does not stop (or claim to stop) a daemon that is not this state directory\'s', async () => {
    const port = await listen(() => ({ status: 401, body: { ok: false, error: { message: 'nope' } } }));
    const r = await cli(['--port', String(port), '--state-dir', stateDir], 'stop');
    expect(r.code).toBe(1);
    expect(r.err).toContain('not what answers');
    expect(hitsOf().every((h) => h === 'GET /api/health')).toBe(true); // never a POST /api/stop
  });
});

describe('probePort (#19)', () => {
  it('--port 0 never falls back to the default/configured port; daemon.json counts only while its process lives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-pp-'));
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 18123 }));
      expect(probePort(dir, 0)).toBeUndefined(); // before the fix the fallback port was probed (and any 401 there was "running")
      expect(probePort(dir, undefined)).toBe(18123);
      expect(probePort(dir, 9000)).toBe(9000);
      writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: 2_000_000_000, port: 20001 })); // a crashed daemon's leftover
      expect(probePort(dir, 0)).toBeUndefined();
      expect(probePort(dir, undefined)).toBe(18123);
      writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 20002 })); // a live one
      expect(probePort(dir, 0)).toBe(20002);
      expect(probePort(dir, undefined)).toBe(20002);
      expect(probePort(dir, 9000)).toBe(9000); // an explicit port still wins
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a configured "port": 0 is "any free port", never the default port (round 3 #19)', () => {
  it('probePort: no probing of 8799 for a configured 0, the metadata of a live daemon still wins, an explicit port wins over both', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-pp0-'));
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 0 }));
      expect(probePort(dir, undefined)).toBeUndefined(); // before the fix: DEFAULT_PORT (8799)
      writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: 2_000_000_000, port: 20001 })); // a crashed daemon's leftover
      expect(probePort(dir, undefined)).toBeUndefined();
      writeFileSync(join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, port: 20002 })); // a live one
      expect(probePort(dir, undefined)).toBe(20002);
      expect(probePort(dir, 9100)).toBe(9100);
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 9300 })); // a configured port is still used
      rmSync(join(dir, 'daemon.json'));
      expect(probePort(dir, undefined)).toBe(9300);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the other commands (ask, inbox, ...) say "not running" instead of sending the operator token to port 8799', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-pp0-'));
    const hits: string[] = [];
    const foreign = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200).end('{}');
    });
    const bound = await new Promise<boolean>((r) => {
      foreign.once('error', () => r(false));
      foreign.listen(8799, '127.0.0.1', () => r(true));
    });
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 0 }));
      writeFileSync(join(dir, 'operator.token'), 'f'.repeat(64));
      let err = '';
      const code = await runCli(['inbox', '--state-dir', dir], { out: () => undefined, err: (t) => { err += t; }, env: process.env });
      expect(code).toBe(1);
      expect(err).toContain('not running');
      if (bound) expect(hits).toEqual([]);
    } finally {
      if (bound) await new Promise<void>((r) => foreign.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stop reports incomplete cleanup (#4)', () => {
  let server: Server;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const serve = async (stopResult: { ok: boolean; failures: string[] }) => {
    let stopped = false;
    const stateDir = mkdtempSync(join(tmpdir(), 'sa-stub-'));
    server = createServer((req, res) => {
      req.resume();
      if (stopped) return void req.destroy(); // the daemon is gone after its stop answer
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/stop') {
        res.end(JSON.stringify({ ok: true, result: stopResult }));
        stopped = true;
      } else res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 1, port: 1, startedAt: Date.now(), stateDir, needsAttentionCount: 0 } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    writeFileSync(join(stateDir, 'operator.token'), 'e'.repeat(64));
    return { port: (server.address() as { port: number }).port, stateDir };
  };

  it('a verified-clean stop says "stopped"; a stop with leftovers lists them and exits non-zero', async () => {
    const clean = await serve({ ok: true, failures: [] });
    try {
      const r = await cli(['--port', String(clean.port), '--state-dir', clean.stateDir], 'stop');
      expect(r).toMatchObject({ code: 0, out: 'The daemon stopped.\n', err: '' });
    } finally {
      rmSync(clean.stateDir, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
    const dirty = await serve({ ok: false, failures: ['worker T-1: process 4242 is still running', 'worker T-1: orphaned child 77 is still running'] });
    try {
      const r = await cli(['--port', String(dirty.port), '--state-dir', dirty.stateDir], 'stop');
      expect(r.code).toBe(1);
      expect(r.out).not.toContain('The daemon stopped.');
      expect(r.err).toContain('cleanup was incomplete');
      expect(r.err).toContain('process 4242 is still running');
      expect(r.err).toContain('orphaned child 77');
    } finally {
      rmSync(dirty.stateDir, { recursive: true, force: true });
    }
  });
});

describe('--json ask acknowledges receipts only after printing the JSON (#18)', () => {
  let server: Server;
  let stateDir: string;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** A daemon stub with a real "waiting" receipt store: a receipt is returned until it is acknowledged. */
  async function stub(decideAtPoll: number | null): Promise<{ port: number; events: string[] }> {
    const events: string[] = [];
    const waiting = new Map<string, string>([['RC-1', 'working on it']]);
    let poll = 0;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const send = (result: unknown): void => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        };
        if (req.url === '/api/ask') return send({ triggerId: 'TR-1', threadKey: 'console:ask-1' });
        if (req.url === '/api/triggers/TR-1') {
          poll++;
          events.push(`poll ${poll}`);
          const decided = decideAtPoll !== null && poll >= decideAtPoll;
          return send({ trigger: {}, ticket: null, decision: decided ? { kind: 'ignore', reason: { reason: 'answered' } } : null, receipts: [...waiting].map(([id, text]) => ({ id, text })) });
        }
        if (req.url === '/api/triggers/TR-1/ack') {
          const ids = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { receiptIds: string[] }).receiptIds;
          events.push(`ack ${ids.join(',')}`);
          for (const id of ids) waiting.delete(id);
          return send({ acknowledged: ids.length });
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    stateDir = mkdtempSync(join(tmpdir(), 'sa-ack-'));
    writeFileSync(join(stateDir, 'operator.token'), 'c'.repeat(64));
    return { port: (server.address() as { port: number }).port, events };
  }

  const run = async (port: number, events: string[], ...args: string[]): Promise<string> => {
    let out = '';
    await runCli([...args, '--port', String(port), '--state-dir', stateDir], { out: (t) => { events.push(`out ${t.trimStart().slice(0, 1)}`); out += t; }, err: () => undefined, env: process.env });
    return out;
  };

  it('the receipts are acknowledged AFTER the JSON document was printed, and the document contains them', async () => {
    const { port, events } = await stub(2);
    const out = await run(port, events, 'ask', 'x', '--json');
    const doc = JSON.parse(out.slice(out.indexOf('{'))) as { receipts: Array<{ id: string }>; decision: { kind: string } };
    expect(doc.decision.kind).toBe('ignore');
    expect(doc.receipts.map((r) => r.id)).toEqual(['RC-1']);
    expect(events.indexOf('ack RC-1')).toBeGreaterThan(events.indexOf('out {')); // before the fix: acknowledged during polling
    expect(events.filter((e) => e.startsWith('ack'))).toEqual(['ack RC-1']);
  });

  it('on a wait timeout the collected receipts are printed (timedOut) and only then acknowledged', async () => {
    const { port, events } = await stub(null);
    const out = await run(port, events, 'ask', 'x', '--json', '--wait', '1');
    const doc = JSON.parse(out.slice(out.indexOf('{'))) as { timedOut: boolean; triggerId: string; receipts: Array<{ id: string; text: string }> };
    expect(doc).toMatchObject({ timedOut: true, triggerId: 'TR-1', receipts: [{ id: 'RC-1', text: 'working on it' }] });
    expect(events.indexOf('ack RC-1')).toBeGreaterThan(events.indexOf('out {'));
  });

  it('a failure before the output leaves the receipts unacknowledged (they are shown by the next call)', async () => {
    const { port, events } = await stub(2);
    server.close(); // the daemon disappears after the first poll
    server = createServer(() => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const bad = (server.address() as { port: number }).port;
    await new Promise<void>((r) => server.close(() => r()));
    server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    let err = '';
    const code = await runCli(['ask', 'x', '--json', '--port', String(bad), '--state-dir', stateDir], { out: () => undefined, err: (t) => { err += t; }, env: process.env });
    expect(code).toBe(1);
    expect(err).toContain('error');
    expect(events.filter((e) => e.startsWith('ack'))).toEqual([]);
  });
});

describe('ask polling is non-destructive and shows every reply (#18)', () => {
  let server: Server;
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('receipts are acknowledged only after they were printed, --json keeps receipts of non-final polls, and an unavailable decision is not final', async () => {
    const calls: string[] = [];
    let poll = 0;
    server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const send = (result: unknown): void => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        };
        if (req.url === '/api/ask') return send({ triggerId: 'TR-1', threadKey: 'console:ask-1' });
        if (req.url === '/api/triggers/TR-1') {
          poll++;
          const base = { trigger: {}, ticket: null };
          if (poll === 1) return send({ ...base, decision: { kind: 'unavailable', reason: {} }, receipts: [{ id: 'RC-1', text: 'working on it' }] });
          if (poll === 2) return send({ ...base, decision: { kind: 'unavailable', reason: {} }, receipts: [{ id: 'RC-1', text: 'working on it' }] }); // not acked yet / re-read
          return send({ ...base, decision: { kind: 'ignore', reason: { reason: 'answered' } }, receipts: [{ id: 'RC-2', text: 'it is done' }] });
        }
        if (req.url === '/api/triggers/TR-1/ack') return send({ acknowledged: JSON.parse(Buffer.concat(chunks).toString('utf8')).receiptIds.length });
        res.writeHead(404);
        res.end(JSON.stringify({ ok: false, error: { message: 'no' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const stateDir = mkdtempSync(join(tmpdir(), 'sa-stub-'));
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'operator.token'), 'f'.repeat(64));
    try {
      const text = await cli(['--port', String(port), '--state-dir', stateDir], 'ask', 'anything');
      expect(text.out).toContain('Router: working on it');
      expect(text.out).toContain('Router: it is done');
      expect(text.out.match(/working on it/g)).toHaveLength(1); // shown once although it was returned twice
      expect(text.out).toContain('Router decision: ignore (answered)'); // the later decision, not the first `unavailable`
      expect(calls.filter((c) => c.includes('consume'))).toEqual([]);
      const acks = calls.filter((c) => c.endsWith('/ack'));
      expect(acks).toHaveLength(2);
      // each ack came after the poll that returned it
      expect(calls.indexOf(acks[0]!)).toBeGreaterThan(calls.indexOf('GET /api/triggers/TR-1'));

      poll = 0;
      const json = await cli(['--port', String(port), '--state-dir', stateDir], 'ask', 'anything', '--json');
      const out = JSON.parse(json.out.slice(json.out.indexOf('{'))) as { decision: { kind: string }; receipts: Array<{ id: string }> };
      expect(out.decision.kind).toBe('ignore');
      expect(out.receipts.map((r) => r.id).sort()).toEqual(['RC-1', 'RC-2']); // the non-final poll's receipt is kept
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
