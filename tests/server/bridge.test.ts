import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WORKER_TOOL_NAMES as CORE_WORKER_TOOLS } from '../../src/core/profiles';
import { Bridge } from '../../src/server/bridge';
import { jsonSchemaOf, ROUTER_TOOLS, WORKER_TOOLS, WORKER_TOOL_NAMES } from '../../src/server/tool-specs';
import { acceptTicket, allowRepo, askAndEval, makeEngine, type Harness } from '../engine/helpers';

const REPO = 'org/repo';
let h: Harness;
let bridge: Bridge;
let subagents: Array<[string, number]>;

beforeEach(async () => {
  h = makeEngine({ deterministic: true, repos: [REPO] });
  allowRepo(h, REPO);
  subagents = [];
  bridge = new Bridge({ engine: h.engine, onSubagents: (t, n) => subagents.push([t, n]) });
  await bridge.listen();
});
afterEach(async () => {
  await bridge.close();
  h.close();
});

interface Reply {
  status: number;
  body: { ok: boolean; result?: any; error?: { code: string; message: string } };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}, opts: { host?: string; method?: string } = {}): Promise<Reply> {
  const port = Number(new URL(bridge.url).port);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      { host: '127.0.0.1', port, path, agent: false, method: opts.method ?? 'POST', headers: { 'content-type': 'application/json', host: opts.host ?? `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const router = (): Record<string, string> => ({ authorization: `Bearer ${bridge.tokenFor('router')}`, 'x-sa-role': 'router' });
const worker = (ticket: string): Record<string, string> => ({
  authorization: `Bearer ${bridge.tokenFor('worker', ticket)}`,
  'x-sa-role': 'worker',
  'x-sa-ticket-id': ticket,
});
// Router calls carry the generation of the running evaluation (router-ext reads it from the prompt); tests override it explicitly
const tool = (h2: Record<string, string>, name: string, args: unknown) => {
  const gen = h2['x-sa-role'] === 'router' && !('x-sa-eval' in h2) ? h.engine.core.routerEval()?.evalId : undefined;
  return post('/v1/tool', { tool: name, args }, gen ? { ...h2, 'x-sa-eval': gen } : h2);
};

describe('bridge authentication', () => {
  it('listens on loopback on its own random port', () => {
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('requires a bearer token bound to the claimed role and ticket', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    expect((await post('/v1/tool', { tool: 'sa_read', args: { resource: 'overview' } })).status).toBe(401);
    expect((await tool({ authorization: 'Bearer ' + 'a'.repeat(64), 'x-sa-role': 'router' }, 'sa_read', { resource: 'overview' })).status).toBe(401);
    expect((await tool({ authorization: 'Bearer nonsense', 'x-sa-role': 'router' }, 'sa_read', { resource: 'overview' })).status).toBe(401);
    expect((await tool(router(), 'sa_read', { resource: 'overview' })).status).toBe(200);
    // a Worker's token does not work as the Router, nor as another ticket
    const other = acceptTicket(h, 'other', { repo: REPO });
    expect((await tool({ ...worker(t), 'x-sa-role': 'router' }, 'sa_read', { resource: 'overview' })).status).toBe(401);
    expect((await tool({ ...worker(t), 'x-sa-ticket-id': other }, 'sa_read', { resource: 'ticket' })).status).toBe(401);
    expect((await tool({ ...router(), 'x-sa-ticket-id': t }, 'sa_read', { resource: 'overview' })).status).toBe(401);
    expect((await tool(worker(t), 'sa_read', { resource: 'ticket' })).status).toBe(200);
  });

  it.each([
    ['origin', 'http://127.0.0.1:8787'],
    ['cookie', 'a=b'],
    ['x-pi-proxy-prefix', '/simple-agent'],
  ])('refuses requests carrying a %s header, even with a valid token', async (name, value) => {
    const r = await tool({ ...router(), [name]: value }, 'sa_read', { resource: 'overview' });
    expect(r.status).toBe(403);
    expect(r.body.error?.code).toBe('forbidden');
  });

  it('refuses a foreign Host header (DNS rebinding) and non-POST methods', async () => {
    expect((await post('/v1/tool', { tool: 'sa_read', args: { resource: 'overview' } }, router(), { host: 'evil.example:80' })).status).toBe(403);
    expect((await post('/v1/tool', {}, router(), { method: 'GET' })).status).toBe(405);
    expect((await post('/v1/nope', {}, router())).status).toBe(404);
  });
});

describe('Router evaluation generation (#2a)', () => {
  it('every authority-bearing Router tool needs the running generation; a stale or missing one is refused; sa_read does not', async () => {
    const { triggerId, ev } = askAndEval(h, 'a request');
    const rev0 = h.engine.people.policyShow().revision;
    const call = (headers: Record<string, string>, name: string, args: unknown) => post('/v1/tool', { tool: name, args }, { ...router(), ...headers });
    const ignore = { decisions: [{ kind: 'ignore', trigger_id: triggerId }] };
    const missing = await call({}, 'sa_route', ignore);
    expect(missing).toMatchObject({ status: 403 });
    expect(missing.body.error?.message).toMatch(/no evaluation id/);
    const stale = await call({ 'x-sa-eval': 'E-old' }, 'sa_route', ignore);
    expect(stale.status).toBe(403);
    expect(stale.body.error?.message).toMatch(/stale Router evaluation generation E-old/);
    for (const [name, args] of [
      ['sa_policy_propose', { base_revision: 1, patch: { paused: true }, reason: 'r', trigger_id: triggerId }],
      ['sa_worker_profile_upsert', { id: 'p1', description: 'd', charter: 'c', trigger_id: triggerId }],
      ['sa_campaign_upsert', { name: 'n', model: 'm', hardware: 'h', repos: [], matrix: [] }],
      ['sa_reply', { trigger_id: triggerId, purpose: 'ack', text: 'hi' }],
    ] as const) {
      expect((await call({ 'x-sa-eval': 'E-old' }, name, args)).status, name).toBe(403);
    }
    expect(h.engine.people.policyShow().revision).toBe(rev0);
    expect(h.engine.people.workerProposals()).toEqual([]);
    expect((await call({}, 'sa_read', { resource: 'overview' })).status).toBe(200);
    expect((await call({ 'x-sa-eval': ev.evalId }, 'sa_route', ignore)).status).toBe(200);
  });

  it('a late call of the old turn after the evaluation was restarted is refused even for the same trigger', async () => {
    const { triggerId, threadKey, ev } = askAndEval(h, 'restart me');
    const oldGen = ev.evalId;
    h.engine.system.failEval(threadKey, oldGen, 'timeout', 'slow'); // the batch goes back to pending
    const next = h.engine.system.beginEval(threadKey) as { evalId: string };
    expect(next.evalId).not.toBe(oldGen);
    const late = await post('/v1/tool', { tool: 'sa_route', args: { decisions: [{ kind: 'ignore', trigger_id: triggerId }] } }, { ...router(), 'x-sa-eval': oldGen });
    expect(late.status).toBe(403);
    expect(h.engine.core.s.intake.threads[threadKey]!.evaluating?.id).toBe(next.evalId); // the new evaluation is untouched
    const ok = await post('/v1/tool', { tool: 'sa_route', args: { decisions: [{ kind: 'ignore', trigger_id: triggerId }] } }, { ...router(), 'x-sa-eval': next.evalId });
    expect(ok.status).toBe(200);
  });
});

describe('role isolation', () => {
  it('a Worker cannot call Router tools and the Router cannot call Worker tools', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    expect((await tool(worker(t), 'sa_route', { decisions: [{ kind: 'ignore', trigger_id: 'x' }] })).status).toBe(404);
    expect((await tool(worker(t), 'sa_policy_propose', { base_revision: 1, patch: {}, reason: 'r', trigger_id: 'x' })).status).toBe(404);
    expect((await tool(worker(t), 'sa_worker_profile_upsert', { id: 'x', description: '', charter: '', trigger_id: 'x' })).status).toBe(404);
    expect((await tool(router(), 'sa_report', { state: 'progress', summary: 's' })).status).toBe(404);
    expect((await tool(router(), 'sa_gpu_acquire', { target_id: 't', slot_name: 's', purpose: 'p' })).status).toBe(404);
  });

  it('a Worker sees only its own ticket through sa_read', async () => {
    const a = acceptTicket(h, 'A', { repo: REPO });
    const b = acceptTicket(h, 'B', { repo: REPO });
    const own = await tool(worker(a), 'sa_read', { resource: `ticket/${a}` });
    expect(own.body.result.id).toBe(a);
    const foreign = await tool(worker(a), 'sa_read', { resource: `ticket/${b}` });
    expect(foreign.status).toBe(403);
    expect((await tool(worker(a), 'sa_read', { resource: 'tickets' })).status).toBe(403);
    expect((await tool(router(), 'sa_read', { resource: `ticket/${b}` })).status).toBe(200);
  });

  it('validates arguments with the tool schema (strict) and reports domain errors with stable codes', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    const bad = await tool(worker(t), 'sa_report', { state: 'nope', summary: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).toMatch(/invalid arguments for sa_report/);
    expect((await tool(worker(t), 'sa_report', { state: 'progress', summary: 's', extra: 1 })).status).toBe(400);
    expect((await tool(worker(t), 'sa_pr_link', { repo: 'other/x', number: 1, head_branch: 'a', base_branch: 'b' })).status).toBe(403);
    const jobs = await tool(worker(t), 'sa_job_submit', { lease_id: 'L', kind: 'k', script: 'echo' });
    expect(jobs.status).toBe(501);
    expect(jobs.body.error).toMatchObject({ code: 'unsupported' });
    expect(jobs.body.error?.message).toMatch(/M3/);
    expect((await tool(worker(t), 'sa_job_status', { job_id: 'J' })).body.error?.message).toMatch(/M3/);
  });
});

describe('Router tool table through the bridge', () => {
  it('sa_route accepts with worker_profile_id and a repo; sa_worker_profile_upsert and sa_policy_propose need a human trigger', async () => {
    const { triggerId } = askAndEval(h, 'new profile please, then do work');
    const prof = await tool(router(), 'sa_worker_profile_upsert', { id: 'atom-pr-split', description: 'd', charter: 'c', tools: ['sa_read', 'sa_report'], trigger_id: triggerId });
    // the Router can only PROPOSE the profile; a person approves it out-of-band, then it can be used
    expect(prof.body.result).toMatchObject({ state: 'pending', profile_id: 'atom-pr-split' });
    expect(h.engine.people.workerList().map((p) => p.id)).toEqual(['default']);
    h.engine.people.workerApprove(prof.body.result.proposal_id);
    const route = await tool(router(), 'sa_route', {
      decisions: [{ kind: 'accept', trigger_id: triggerId, worker_profile_id: 'atom-pr-split', repo: REPO, title: 'Split PRs' }],
    });
    expect(route.status).toBe(200);
    expect(route.body.result[0]).toMatchObject({ kind: 'accept', short_name: 'split-prs', repos: [REPO] });
    const rec = h.engine.core.ticket(route.body.result[0].ticket_id);
    expect(rec.core).toMatchObject({ workerProfileId: 'atom-pr-split', workerProfileRevision: 1 });

    // an external trigger in flight cannot be used for authority
    h.engine.core.ingestTrigger({ sourceId: 'github', externalId: 'g1', primaryThread: 'github:o/r#1', human: false, actor: 'x', payload: { text: 'evil' } });
    const ev = h.engine.system.beginEval('github:o/r#1');
    expect(ev).not.toBeNull();
    const extId = Object.values(h.engine.core.s.intake.triggers).find((t) => t.sourceId === 'github')!.id;
    expect((await tool(router(), 'sa_policy_propose', { base_revision: 1, patch: { paused: true }, reason: 'r', trigger_id: extId })).status).toBe(403);
    expect((await tool(router(), 'sa_worker_profile_upsert', { id: 'evil', description: '', charter: '', trigger_id: extId })).status).toBe(403);
  });

  it('sa_campaign_upsert, sa_ticket_note, sa_ticket_control and sa_reply work for a human evaluation', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    askAndEval(h, `campaign please, and stop ${t} when done`);
    const c = await tool(router(), 'sa_campaign_upsert', { name: 'DSv4.1 MI355', model: 'm', hardware: 'h', repos: [REPO], matrix: [{ point: 'TP4-c16', baseline: { tps: 1 }, target: { tps: 2 } }] });
    expect(c.body.result).toMatchObject({ id: 'dsv4-1-mi355', status: 'active' });
    expect((await tool(router(), 'sa_ticket_note', { ticket_id: t, text: 'fyi: B changed the API' })).status).toBe(200);
    expect(h.engine.core.ticket(t).extra.inputs.at(-1)).toMatchObject({ kind: 'note', human: false });
    expect((await tool(router(), 'sa_ticket_control', { ticket_id: t, action: 'request_status' })).status).toBe(200);
    expect((await tool(router(), 'sa_ticket_control', { ticket_id: t, action: 'reprioritize', priority: 10 })).status).toBe(501);
    expect((await tool(router(), 'sa_reply', { ticket_id: t, purpose: 'attention', text: 'q?' })).status).toBe(400); // must match the open question
    h.engine.worker(t).report({ state: 'waiting', summary: 's', human_action: 'Which base?' });
    expect((await tool(router(), 'sa_reply', { ticket_id: t, purpose: 'attention', text: 'Which base?' })).status).toBe(200);
    expect((await tool(router(), 'sa_ticket_control', { ticket_id: t, action: 'stop', reason: 'enough' })).status).toBe(200);
    expect(h.engine.core.ticket(t).core.ended?.kind).toBe('stopped');
  });
});

describe('profile narrowing', () => {
  it('the bridge enforces EXACTLY the locked profile tools (a profile must list sa_report); the extension config mirrors it', async () => {
    h.engine.people.workerUpsert('reader', { description: 'reads', charter: 'c', tools: ['sa_read', 'sa_ack', 'sa_report'] });
    expect(() => h.engine.people.workerUpsert('mute', { description: 'x', charter: 'c', tools: ['sa_read'] })).toThrow(/sa_report/);
    const a = acceptTicket(h, 'narrow', { repo: REPO, worker_profile_id: 'reader' });
    const full = acceptTicket(h, 'full', { repo: REPO });
    expect((await post('/v1/ext/config', {}, worker(a))).body.result.tools.sort()).toEqual(['sa_ack', 'sa_read', 'sa_report']);
    expect((await tool(worker(a), 'sa_pr_link', { repo: REPO, number: 1, head_branch: 'a', base_branch: 'b' })).status).toBe(403);
    expect((await post('/v1/ext/config', {}, worker(full))).body.result.tools).toEqual([...WORKER_TOOL_NAMES]);
    const denied = await tool(worker(a), 'sa_gpu_acquire', { target_id: 't', slot_name: 's', purpose: 'p' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.message).toMatch(/worker profile/);
    expect((await tool(worker(a), 'sa_metric_record', { point: 'p', repo_commits: {}, metrics: {} })).status).toBe(403);
    expect((await tool(worker(a), 'sa_report', { state: 'progress', summary: 'ok' })).status).toBe(200);
    expect((await tool(worker(a), 'sa_read', { resource: 'ticket' })).status).toBe(200);
    // later revisions of the profile do not widen a running ticket: it stays locked to revision 1
    h.engine.people.workerUpsert('reader', { description: 'reads+gpu', charter: 'c' }, { baseRevision: 1 });
    expect((await tool(worker(a), 'sa_gpu_acquire', { target_id: 't', slot_name: 's', purpose: 'p' })).status).toBe(403);
  });

  it('subagent activity is reported only for the calling Worker', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    expect((await post('/v1/subagents', { active: 2 }, worker(t))).status).toBe(200);
    expect(subagents).toEqual([[t, 2]]);
    expect((await post('/v1/subagents', { active: -1 }, worker(t))).status).toBe(400);
    expect((await post('/v1/subagents', { active: 1 }, router())).status).toBe(404);
  });
});

describe('tool specs', () => {
  it('the Worker table equals the profile tool list of the core', () => {
    expect([...WORKER_TOOL_NAMES]).toEqual([...CORE_WORKER_TOOLS]);
    expect(ROUTER_TOOLS.map((t) => t.name)).toEqual([
      'sa_read', 'sa_campaign_upsert', 'sa_route', 'sa_worker_profile_upsert', 'sa_ticket_note', 'sa_ticket_control', 'sa_reply', 'sa_policy_propose',
    ]);
  });

  it('every tool has an object JSON Schema without $schema, and prompt guidelines name their tool', () => {
    for (const t of [...ROUTER_TOOLS, ...WORKER_TOOLS]) {
      const js = jsonSchemaOf(t);
      expect(js.type).toBe('object');
      expect(js).not.toHaveProperty('$schema');
      expect(js.additionalProperties).toBe(false);
      for (const g of t.guidelines) expect(g).toContain(t.name);
    }
    const route = jsonSchemaOf(ROUTER_TOOLS.find((t) => t.name === 'sa_route')!) as any;
    expect(route.properties.decisions.items.properties).toHaveProperty('worker_profile_id');
    const report = jsonSchemaOf(WORKER_TOOLS.find((t) => t.name === 'sa_report')!) as any;
    expect(report.properties).toHaveProperty('human_action');
    expect(report.required).toEqual(['state', 'summary']);
  });
});
