import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import routerExtension from '../../extensions/router-ext';
import workerExtension from '../../extensions/worker-ext';
import type { PiLike } from '../../extensions/bridge-client';
import { Bridge } from '../../src/server/bridge';
import { ROUTER_TOOLS, WORKER_TOOLS } from '../../src/server/tool-specs';
import { acceptTicket, allowRepo, askAndEval, makeEngine, type Harness } from '../engine/helpers';

const REPO = 'org/repo';
let h: Harness;
let bridge: Bridge;
let subagents: Array<[string, number]>;
const savedEnv = { ...process.env };

class FakePi implements PiLike {
  tools = new Map<string, any>();
  handlers = new Map<string, Array<(e: any) => unknown>>();
  active: string[];
  constructor(active: string[]) {
    this.active = active;
  }
  registerTool(def: Record<string, unknown>): void {
    this.tools.set(def.name as string, def);
    if (!this.active.includes(def.name as string)) this.active.push(def.name as string);
  }
  on(event: string, handler: (e: any) => unknown): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  getActiveTools(): string[] {
    return [...this.active];
  }
  setActiveTools(names: string[]): void {
    this.active = [...names];
  }
  async emit(event: string, payload: unknown = {}): Promise<void> {
    for (const fn of this.handlers.get(event) ?? []) await fn(payload);
  }
}

function asProcess(role: 'router' | 'worker', ticket?: string): void {
  process.env.SA_INTERNAL_URL = bridge.url;
  process.env.SA_INTERNAL_TOKEN = bridge.tokenFor(role, ticket);
  process.env.SA_ROLE = role;
  if (ticket) process.env.SA_TICKET_ID = ticket;
  else delete process.env.SA_TICKET_ID;
}

beforeEach(async () => {
  h = makeEngine({ deterministic: true, repos: [REPO] });
  allowRepo(h, REPO);
  subagents = [];
  bridge = new Bridge({ engine: h.engine, onSubagents: (t, n) => subagents.push([t, n]) });
  await bridge.listen();
});
afterEach(async () => {
  process.env = { ...savedEnv };
  await bridge.close();
  h.close();
});

describe('router-ext', () => {
  it('registers exactly the Router tools with JSON Schema parameters and and activates them when started with nothing active', async () => {
    asProcess('router');
    const pi = new FakePi([]); // the real Router starts with `--tools <these names>`; here nothing is active yet
    routerExtension(pi);
    expect([...pi.tools.keys()]).toEqual(ROUTER_TOOLS.map((t) => t.name));
    const route = pi.tools.get('sa_route');
    expect(route.parameters.type).toBe('object');
    expect(route.parameters.properties.decisions.items.properties).toHaveProperty('worker_profile_id');
    await pi.emit('session_start');
    expect(pi.active.sort()).toEqual(ROUTER_TOOLS.map((t) => t.name).sort());
  });

  it('executes a tool through the bridge and turns a refusal into an error', async () => {
    asProcess('router');
    const pi = new FakePi([]);
    routerExtension(pi);
    const { triggerId, ev } = askAndEval(h, 'please do it');
    // the turn starts: the extension reads the evaluation generation from the prompt
    await pi.emit('before_agent_start', { prompt: `Evaluation id: ${ev.evalId}\nNew evaluation ...` });
    const ok = await pi.tools.get('sa_route').execute('call-1', { decisions: [{ kind: 'ignore', trigger_id: triggerId }] });
    expect(JSON.parse(ok.content[0].text)[0]).toMatchObject({ kind: 'ignore' });
    await expect(pi.tools.get('sa_route').execute('call-2', { decisions: [{ kind: 'ignore', trigger_id: triggerId }] })).rejects.toThrow(/conflict: .*no Router evaluation is running/);
    await expect(pi.tools.get('sa_read').execute('call-3', { nope: 1 })).rejects.toThrow(/invalid: invalid arguments/);
  });
});

describe('router-ext evaluation generation (#2a)', () => {
  it('sends the generation of the turn that is running; a run without a marker has none, and an old turn is refused', async () => {
    asProcess('router');
    const pi = new FakePi([]);
    routerExtension(pi);
    const first = askAndEval(h, 'first request');
    // no marker in the prompt: the call carries no generation and the engine refuses it
    await pi.emit('before_agent_start', { prompt: 'hello, no marker here' });
    await expect(pi.tools.get('sa_route').execute('c0', { decisions: [{ kind: 'ignore', trigger_id: first.triggerId }] })).rejects.toThrow(/carries no evaluation id/);
    // a turn that belongs to a DIFFERENT (retired) generation of the same triggers is refused ...
    await pi.emit('before_agent_start', { prompt: 'Evaluation id: E-retired\n...' });
    await expect(pi.tools.get('sa_route').execute('c1', { decisions: [{ kind: 'ignore', trigger_id: first.triggerId }] })).rejects.toThrow(/stale Router evaluation generation E-retired/);
    // ... and the right one is accepted
    await pi.emit('before_agent_start', { prompt: `Evaluation id: ${first.ev.evalId}` });
    const ok = await pi.tools.get('sa_route').execute('c2', { decisions: [{ kind: 'ignore', trigger_id: first.triggerId }] });
    expect(JSON.parse(ok.content[0].text)[0]).toMatchObject({ kind: 'ignore' });
    // sa_read is read-only and needs no generation
    await pi.emit('before_agent_start', { prompt: 'no marker' });
    await expect(pi.tools.get('sa_read').execute('c3', { resource: 'overview' })).resolves.toBeTruthy();
  });
});

describe('worker-ext', () => {
  it('re-activates sa_* tools after SuperAgent narrowed the active set, keeping its own tools', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    asProcess('worker', t);
    const pi = new FakePi(['read', 'bash', 'subagent_start']); // SuperAgent's frontmatter list: no sa_*
    workerExtension(pi);
    expect([...pi.tools.keys()]).toEqual(WORKER_TOOLS.map((x) => x.name));
    pi.active = ['read', 'bash', 'subagent_start']; // main-agent-selection ran after registration
    const event = { systemPromptOptions: { selectedTools: ['read', 'bash', 'subagent_start'] } };
    await pi.emit('before_agent_start', event);
    expect(pi.active).toEqual(['read', 'bash', 'subagent_start', ...WORKER_TOOLS.map((x) => x.name)]);
    // pi-agent-suite fixes the provider's tool declarations in systemPromptOptions.selectedTools: the sa_* tools must be there too
    expect(event.systemPromptOptions.selectedTools).toEqual(['read', 'bash', 'subagent_start', ...WORKER_TOOLS.map((x) => x.name)]);
    const res = await pi.tools.get('sa_report').execute('c', { state: 'progress', summary: 'hello' });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ state: 'progress' });
    expect(h.engine.core.ticket(t).extra.reports).toHaveLength(1);
  });

  it('narrows the active sa_* tools to exactly the ticket profile\'s list', async () => {
    h.engine.people.workerUpsert('reader', { description: 'r', charter: 'c', tools: ['sa_read', 'sa_report'] });
    const t = acceptTicket(h, 'work', { repo: REPO, worker_profile_id: 'reader' });
    asProcess('worker', t);
    const pi = new FakePi(['read']);
    workerExtension(pi);
    const event = { systemPromptOptions: { selectedTools: ['read', 'sa_gpu_acquire', 'sa_read'] } };
    await pi.emit('before_agent_start', event);
    expect(pi.active).toEqual(['read', 'sa_read', 'sa_report']);
    expect(event.systemPromptOptions.selectedTools).toEqual(['read', 'sa_read', 'sa_report']);
    await expect(pi.tools.get('sa_gpu_acquire').execute('c', { target_id: 'a', slot_name: 'b', purpose: 'c' })).rejects.toThrow(/forbidden/);
  });

  it('fails closed (only sa_report) when the bridge cannot be reached', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    asProcess('worker', t);
    process.env.SA_INTERNAL_URL = 'http://127.0.0.1:1';
    const pi = new FakePi(['read']);
    workerExtension(pi);
    await pi.emit('before_agent_start');
    expect(pi.active).toEqual(['read', 'sa_report']);
  });

  it('reports in-flight subagent_* tool executions to the daemon', async () => {
    const t = acceptTicket(h, 'work', { repo: REPO });
    asProcess('worker', t);
    const pi = new FakePi(['read']);
    workerExtension(pi);
    await pi.emit('tool_execution_start', { toolName: 'subagent_start', toolCallId: 'a' });
    await pi.emit('tool_execution_start', { toolName: 'subagent_wait', toolCallId: 'b' });
    await pi.emit('tool_execution_start', { toolName: 'read', toolCallId: 'c' }); // not a subagent
    await pi.emit('tool_execution_end', { toolCallId: 'a' });
    await pi.emit('tool_execution_end', { toolCallId: 'b' });
    await pi.emit('tool_execution_end', { toolCallId: 'c' });
    for (let i = 0; i < 100 && subagents.length < 4; i++) await new Promise((r) => setTimeout(r, 50));
    expect(subagents.map(([, n]) => n)).toEqual([1, 2, 1, 0]);
    expect(subagents.every(([id]) => id === t)).toBe(true);
  });
});
