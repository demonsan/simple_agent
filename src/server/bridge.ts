// Internal tool bridge (DESIGN.md §4.3, §7.4): a loopback listener on a random port, separate from the CLI/Web
// API port, used only by the router-ext / worker-ext extensions inside Pi children.
//  - requests that carry `Origin`, `Cookie` or `x-pi-proxy-prefix` are refused (browsers and pi-web-ui's
//    proxy can never reach it, even by mistake);
//  - `Authorization: Bearer <token>`: one secret per daemon boot; each child gets a token DERIVED from it and
//    bound to its role and ticket (HMAC), so a Worker cannot present another ticket's (or the Router's)
//    identity even though the identity travels in headers;
//  - the Worker's WorkerProfile `tools` list is enforced here (authoritative), the extension only mirrors it.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { getProfile } from '../core/profiles';
import type { Engine } from '../engine';
import { slugify } from '../engine/router-api';
import { describeError, HttpError, readJsonBody, sendJson } from './http-util';
import { ROUTER_TOOLS, WORKER_TOOLS, WORKER_TOOL_NAMES, type ToolSpec } from './tool-specs';

export type BridgeRole = 'router' | 'worker';

export interface BridgeOptions {
  engine: Engine;
  /** Per-boot secret (default: 32 random bytes). */
  secret?: Buffer;
  /** The worker-ext reports the number of `subagent_*` tool executions in flight. */
  onSubagents?: (ticketId: string, active: number) => void;
  onInternalError?: (err: unknown, context: string) => void;
}

const FORBIDDEN_HEADERS = ['origin', 'cookie', 'x-pi-proxy-prefix'] as const;

type Any = any; // eslint-disable-line -- arguments were validated by the tool's zod schema

export class Bridge {
  readonly secret: Buffer;
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly opts: BridgeOptions) {
    this.secret = opts.secret ?? randomBytes(32);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Token for a child: HMAC(per-boot secret, role + ticket). */
  tokenFor(role: BridgeRole, ticketId?: string): string {
    return createHmac('sha256', this.secret).update(`${role}\n${ticketId ?? ''}`).digest('hex');
  }

  async listen(): Promise<number> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private authenticate(req: IncomingMessage): { role: BridgeRole; ticketId: string | undefined; evalId: string | undefined } {
    for (const h of FORBIDDEN_HEADERS) {
      if (req.headers[h] !== undefined) throw new HttpError(403, 'forbidden', `requests with a ${h} header are refused`);
    }
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) throw new HttpError(403, 'forbidden', 'unexpected Host header');
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer ([0-9a-f]{64})$/.exec(auth);
    const role = req.headers['x-sa-role'];
    const ticketHeader = req.headers['x-sa-ticket-id'];
    if (!m || (role !== 'router' && role !== 'worker')) throw new HttpError(401, 'unauthorized', 'missing or invalid credentials');
    const ticketId = typeof ticketHeader === 'string' && ticketHeader !== '' ? ticketHeader : undefined;
    if (role === 'worker' && !ticketId) throw new HttpError(401, 'unauthorized', 'a worker identity needs X-SA-Ticket-Id');
    if (role === 'router' && ticketId) throw new HttpError(401, 'unauthorized', 'the router has no ticket');
    const expected = Buffer.from(this.tokenFor(role, ticketId));
    const given = Buffer.from(m[1]!);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpError(401, 'unauthorized', 'missing or invalid credentials');
    }
    const evalHeader = req.headers['x-sa-eval'];
    return { role, ticketId, evalId: typeof evalHeader === 'string' && evalHeader !== '' ? evalHeader : undefined };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const { role, ticketId, evalId } = this.authenticate(req);
      if (req.method !== 'POST') throw new HttpError(405, 'method', 'POST only');
      const url = (req.url ?? '').split('?')[0];
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      let result: unknown;
      if (url === '/v1/tool') result = this.callTool(role, ticketId, String(body.tool ?? ''), body.args ?? {}, evalId);
      else if (url === '/v1/ext/config' && role === 'worker') result = { tools: [...this.workerTools(ticketId!)] };
      else if (url === '/v1/ext/config') result = { tools: ROUTER_TOOLS.map((t) => t.name) };
      else if (url === '/v1/subagents' && role === 'worker') {
        const active = Number(body.active);
        if (!Number.isFinite(active) || active < 0) throw new HttpError(400, 'invalid', 'active must be a non-negative number');
        this.opts.onSubagents?.(ticketId!, active);
        result = { active };
      } else throw new HttpError(404, 'not_found', `no such endpoint ${url}`);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      req.resume(); // drain an unread body so the client sees the response, not a reset
      const d = describeError(err);
      if (d.status === 500) this.opts.onInternalError?.(err, 'bridge');
      sendJson(res, d.status, { ok: false, error: { code: d.code, message: d.message } });
    }
  }

  /** The sa_* tools this Worker may use: exactly its locked profile's subset (a profile must list `sa_report`, enforced at its creation). */
  workerTools(ticketId: string): Set<string> {
    const sys = this.opts.engine.system;
    const rec = sys.requireTicket(ticketId);
    const profile = getProfile(sys.state.profiles, rec.core.workerProfileId, rec.core.workerProfileRevision);
    const subset = profile.doc.tools;
    return new Set(subset ?? WORKER_TOOL_NAMES);
  }

  /**
   * `evalId`: the evaluation generation the calling Router turn belongs to (`x-sa-eval`, read by router-ext from its
   * prompt). Every Router tool except the read-only `sa_read` must carry the generation of the evaluation that is
   * running NOW: a late call of an old turn (timed out, restarted, retired) is refused by the engine.
   */
  callTool(role: BridgeRole, ticketId: string | undefined, name: string, args: unknown, evalId?: string): unknown {
    const table: ToolSpec[] = role === 'router' ? ROUTER_TOOLS : WORKER_TOOLS;
    const spec = table.find((t) => t.name === name);
    if (!spec) throw new HttpError(404, 'not_found', `unknown ${role} tool "${name}"`);
    if (role === 'worker' && !this.workerTools(ticketId!).has(name)) {
      throw new HttpError(403, 'forbidden', `tool ${name} is not enabled by this ticket's worker profile`);
    }
    const parsed = spec.schema.safeParse(args);
    if (!parsed.success) {
      throw new HttpError(400, 'invalid', `invalid arguments for ${name}: ${parsed.error.issues.map(formatIssue).join('; ')}`);
    }
    const a = parsed.data as Any;
    if (role === 'router' && name !== 'sa_read') this.opts.engine.router.assertGeneration(evalId);
    return role === 'router' ? this.routerCall(name, a) : this.workerCall(ticketId!, name, a);
  }

  private routerCall(name: string, a: Any): unknown {
    const r = this.opts.engine.router;
    switch (name) {
      case 'sa_read':
        return r.read(a.resource, a.offset, a.limit);
      case 'sa_campaign_upsert':
        return r.campaignUpsert({ ...a, id: a.id ?? slugify(a.name) });
      case 'sa_route':
        return r.route(a.decisions);
      case 'sa_worker_profile_upsert':
        return r.workerProfileUpsert(a);
      case 'sa_ticket_note':
        return r.ticketNote(a.ticket_id, a.text);
      case 'sa_ticket_control':
        return r.ticketControl(a);
      case 'sa_reply':
        return r.reply(a);
      case 'sa_policy_propose':
        return r.policyPropose(a);
      default:
        throw new HttpError(404, 'not_found', `unknown router tool "${name}"`);
    }
  }

  private workerCall(ticketId: string, name: string, a: Any): unknown {
    const w = this.opts.engine.worker(ticketId);
    switch (name) {
      case 'sa_read':
        return w.read(a.resource, a.offset, a.limit);
      case 'sa_ack':
        return w.ack(a.trigger_id, a.text);
      case 'sa_handback':
        return w.handback(a.trigger_id, a.reason);
      case 'sa_report':
        return w.report(a);
      case 'sa_pr_link':
        return w.prLink(a);
      case 'sa_gpu_acquire':
        return w.gpuAcquire(a);
      case 'sa_gpu_release':
        return w.gpuRelease(a.lease_id);
      case 'sa_job_submit':
        return w.jobSubmit();
      case 'sa_job_status':
        return w.jobStatus();
      case 'sa_metric_record':
        return w.metricRecord(a);
      case 'sa_thread_follow':
        return w.threadFollow(a.thread_key, a.reason);
      default:
        throw new HttpError(404, 'not_found', `unknown worker tool "${name}"`);
    }
  }
}

function formatIssue(i: z.core.$ZodIssue): string {
  const path = i.path.join('.');
  return path ? `${path}: ${i.message}` : i.message;
}
