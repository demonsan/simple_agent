// The people API (CLI / web panel): loopback, x-sa-request, local Origin and the OPERATOR TOKEN.
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bridge } from '../../src/server/bridge';
import { ApiServer } from '../../src/server/api';
import { askAndEval, makeEngine, type Harness } from '../engine/helpers';

const TOKEN = 'a'.repeat(64);
let h: Harness;
let api: ApiServer;
let bridge: Bridge;

beforeEach(async () => {
  h = makeEngine({ deterministic: true });
  api = new ApiServer({ engine: h.engine, operatorToken: TOKEN, port: 0 });
  await api.listen();
  bridge = new Bridge({ engine: h.engine });
  await bridge.listen();
});
afterEach(async () => {
  await api.close();
  await bridge.close();
  h.close();
});

interface Reply {
  status: number;
  body: { ok: boolean; result?: any; error?: { code: string; message: string } };
}

function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: api.port, path: `/api/${path}`, method, agent: false, headers: { host: `127.0.0.1:${api.port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const op = { 'x-sa-request': '1', authorization: `Bearer ${TOKEN}` };

describe('operator token on the people API', () => {
  it('every route needs the token: none, a wrong one and a malformed one are 401', async () => {
    for (const authorization of [undefined, `Bearer ${'b'.repeat(64)}`, 'Bearer nonsense', TOKEN, `Basic ${TOKEN}`]) {
      const r = await call('GET', 'health', { 'x-sa-request': '1', ...(authorization ? { authorization } : {}) });
      expect(r.status, String(authorization)).toBe(401);
      expect(r.body.error?.code).toBe('unauthorized');
    }
    expect((await call('GET', 'health', op)).status).toBe(200);
  });

  it('a Worker (or Router) context cannot use the people API: its bridge token is not the operator token', async () => {
    h.engine.core.ingestTrigger({ sourceId: 'console', externalId: 'x', primaryThread: 'console:x', human: true, actor: 'cli', payload: { text: 'work' } });
    const workerToken = bridge.tokenFor('worker', 'T-1');
    const routerToken = bridge.tokenFor('router');
    for (const token of [workerToken, routerToken]) {
      for (const [method, path, body] of [
        ['GET', 'inbox', undefined],
        ['POST', 'policy/proposals/P-1/approve', {}],
        ['POST', 'policy/rollback', { toRevision: 1 }],
        ['POST', 'workers/proposals/PP-1/approve', {}],
        ['POST', 'workers/perf', { doc: { description: 'd', charter: 'c' } }],
        ['POST', 'tickets/T-1/stop', {}],
        ['POST', 'stop', {}],
      ] as const) {
        const r = await call(method, path, { 'x-sa-request': '1', authorization: `Bearer ${token}` }, body);
        expect(r.status, `${method} ${path}`).toBe(401);
      }
    }
    expect(h.engine.people.workerList().map((p) => p.id)).toEqual(['default']);
    expect(h.engine.people.policyShow().revision).toBe(1);
  });

  it('keeps x-sa-request, the Host check and the Origin allowlist in front of the token', async () => {
    expect((await call('GET', 'health', { authorization: `Bearer ${TOKEN}` })).status).toBe(403); // no x-sa-request
    expect((await call('GET', 'health', { ...op, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call('GET', 'health', { ...op, origin: `http://127.0.0.1:${api.port}` })).status).toBe(200);
    expect((await call('GET', 'health', { ...op, host: 'evil.example:80' })).status).toBe(403);
  });

  it('the Router bridge has no route to people operations at all', async () => {
    const { triggerId } = askAndEval(h, 'profile please');
    const r = h.engine.router.workerProfileUpsert({ id: 'x', description: 'd', charter: 'c', trigger_id: triggerId }) as { proposal_id: string };
    // approval exists only on the people API
    expect((await call('POST', `workers/proposals/${r.proposal_id}/approve`, op)).body.result).toMatchObject({ id: 'x', revision: 1 });
    expect(h.engine.people.workerList().map((p) => p.id).sort()).toEqual(['default', 'x']);
  });
});

describe('stop answers only after the shutdown was verified', () => {
  it('POST /api/stop awaits onStop, returns what could not be cleaned, then closes the API', async () => {
    const order: string[] = [];
    await api.close();
    api = new ApiServer({
      engine: h.engine,
      operatorToken: TOKEN,
      port: 0,
      onStop: async () => {
        await new Promise((r) => setTimeout(r, 200));
        order.push('cleaned');
        return { ok: false, failures: ['worker T-1: process 123 is still running'] };
      },
      afterStop: () => order.push('after'),
    });
    await api.listen();
    const r = await call('POST', 'stop', op, {});
    order.push('answered');
    expect(r.body.result).toEqual({ ok: false, failures: ['worker T-1: process 123 is still running'] });
    await new Promise((res) => setTimeout(res, 50));
    expect(order).toEqual(['cleaned', 'answered', 'after']);
  });
});
