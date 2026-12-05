// The daemon's CLI/web JSON API (DESIGN.md §7.1, §7.4): bound to 127.0.0.1 only, every request must carry
// `x-sa-request: 1` (a header a cross-site form or image cannot set), and a browser `Origin`, when present, must
// be one of the local origins. Every request also needs the OPERATOR TOKEN (`authorization: Bearer <token>`, the
// token in `<stateDir>/operator.token`): this is the people API (policy approval, profile changes, ticket control),
// and Workers and the Router never receive the token or this port. The internal tool bridge is a different listener
// on a different port.
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Engine } from '../engine';
import { EngineError } from '../engine';
import type { PiExecutor } from '../runtime/pi-executor';
import { describeError, HttpError, readJsonBody, sendJson } from './http-util';

export interface ApiOptions {
  engine: Engine;
  executor?: PiExecutor;
  /** The operator token every request must present. */
  operatorToken: string;
  /** The daemon's (absolute) state directory: `GET /api/health` reports it so a client can tell WHICH daemon answered. */
  stateDir?: string;
  /** Port to bind (0 = free port). */
  port: number;
  /** Extra browser origins (e.g. a pi-web-ui on a non-default port). */
  allowedOrigins?: readonly string[];
  startedAt?: number;
  /** `POST /api/stop`: shuts everything down and resolves with what could not be cleaned; the answer is sent after that. */
  onStop?: () => Promise<StopResult>;
  /** Called after the stop answer was sent (closes this API). */
  afterStop?: () => void;
  onInternalError?: (err: unknown, context: string) => void;
}

export interface StopResult {
  ok: boolean;
  failures: string[];
}

type Body = Record<string, unknown>;

const str = (b: Body, key: string, required = true): string => {
  const v = b[key];
  if (typeof v === 'string' && v.trim() !== '') return v;
  if (!required && v === undefined) return '';
  throw new HttpError(400, 'invalid', `"${key}" must be a non-empty string`);
};
const num = (v: unknown, key: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  throw new HttpError(400, 'invalid', `"${key}" must be a number`);
};

const qnum = (q: URLSearchParams, key: string): number | undefined => {
  const v = q.get(key);
  return v === null ? undefined : num(Number(v), key);
};

export class ApiServer {
  private server: Server | null = null;
  port = 0;
  private readonly startedAt: number;

  constructor(private readonly opts: ApiOptions) {
    this.startedAt = opts.startedAt ?? Date.now();
  }

  get origins(): string[] {
    return [
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`,
      'http://127.0.0.1:8787',
      'http://localhost:8787',
      ...(this.opts.allowedOrigins ?? []),
    ];
  }

  async listen(): Promise<number> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, '127.0.0.1', () => resolve());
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

  private guard(req: IncomingMessage): void {
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) throw new HttpError(403, 'forbidden', 'unexpected Host header');
    if (req.headers['x-sa-request'] !== '1') throw new HttpError(403, 'forbidden', 'missing header x-sa-request: 1');
    const origin = req.headers.origin;
    if (origin !== undefined && !this.origins.includes(origin)) throw new HttpError(403, 'forbidden', `origin ${origin} is not allowed`);
    const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    const given = Buffer.from(m?.[1] ?? '');
    const expected = Buffer.from(this.opts.operatorToken);
    if (!m || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpError(401, 'unauthorized', 'the operator token is missing or wrong (the CLI reads it from the state directory)');
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      this.guard(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found', 'not found');
      const parts = url.pathname.slice('/api/'.length).split('/').filter(Boolean).map(decodeURIComponent);
      const body: Body = req.method === 'POST' ? ((await readJsonBody(req)) as Body) : {};
      const result = await this.route(req.method ?? 'GET', parts, url.searchParams, body);
      sendJson(res, 200, { ok: true, result });
      if (parts[0] === 'stop' && req.method === 'POST') setImmediate(() => this.opts.afterStop?.());
    } catch (err) {
      req.resume();
      const d = describeError(err);
      if (d.status === 500) this.opts.onInternalError?.(err, 'api');
      sendJson(res, d.status, { ok: false, error: { code: d.code, message: d.message } });
    }
  }

  private route(method: string, p: string[], q: URLSearchParams, b: Body): unknown {
    // (async only for `stop`, which answers after the shutdown was verified)
    const { people } = this.opts.engine;
    const [a, id, c, d] = p;
    const get = method === 'GET';
    const post = method === 'POST';
    const notFound = (): never => {
      throw new HttpError(404, 'not_found', `no route for ${method} /api/${p.join('/')}`);
    };

    switch (a) {
      case 'health': {
        if (!get) return notFound();
        return { ok: true, pid: process.pid, port: this.port, startedAt: this.startedAt, stateDir: this.opts.stateDir ?? null, needsAttentionCount: people.status().needsAttention };
      }
      case 'status':
        return get ? { ...people.status(), workers: this.opts.executor?.status() ?? [], routerRunning: this.opts.executor?.routerRunning ?? false } : notFound();
      case 'inbox':
        return get ? people.inbox() : notFound();
      case 'ask':
        return post ? people.ask(str(b, 'text'), { ...(typeof b.campaignId === 'string' ? { campaignId: b.campaignId } : {}), surface: b.surface === 'web' ? 'web' : 'cli' }) : notFound();
      case 'triggers': {
        if (get && id && !c) return people.triggerOutcome(id);
        if (post && id && c === 'ack') {
          const ids = b.receiptIds;
          if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) throw new HttpError(400, 'invalid', '"receiptIds" must be a list of ids');
          return people.ackReceipts(ids as string[]);
        }
        return notFound();
      }
      case 'tickets': {
        if (get && !id) return people.ticketList({ all: q.get('all') === '1' });
        if (get && id && !c) return people.ticketShow(id);
        if (post && id && c === 'answer') return people.answer(id, str(b, 'text'));
        if (post && id && c === 'steer') return people.steer(id, str(b, 'text'));
        if (post && id && c === 'retry') return (people.retry(id, str(b, 'reason', false) || undefined), { ticketId: id });
        if (post && id && c === 'stop') return (people.stop(id, str(b, 'reason', false) || undefined), { ticketId: id });
        return notFound();
      }
      case 'workers': {
        // out-of-band approval of the profile changes the Router proposed (only a person can make them effective)
        if (id === 'proposals') {
          if (get && !c) return people.workerProposals({ all: q.get('all') === '1' });
          if (post && c && d === 'approve') return people.workerApprove(c);
          if (post && c && d === 'reject') return people.workerReject(c);
          return notFound();
        }
        if (get && !id) return people.workerList();
        if (get && id && !c) return people.workerShow(id);
        if (get && id && c === 'history') return people.workerHistory(id);
        if (post && id && !c) {
          if (typeof b.doc !== 'object' || b.doc === null) throw new HttpError(400, 'invalid', '"doc" must be an object');
          const base = num(b.baseRevision, 'baseRevision');
          return people.workerUpsert(id, b.doc, base === undefined ? {} : { baseRevision: base });
        }
        return notFound();
      }
      case 'policy': {
        if (get && !id) return people.policyShow();
        if (get && id === 'proposals') return people.policyProposals({ all: q.get('all') === '1' });
        if (get && id === 'history') return people.policyHistory();
        if (post && id === 'proposals' && c && d === 'approve') {
          const base = num(b.expectedBase, 'expectedBase');
          return people.policyApprove(c, {
            ...(base === undefined ? {} : { expectedBase: base }),
            ...(typeof b.expectedDigest === 'string' ? { expectedDigest: b.expectedDigest } : {}),
          });
        }
        if (post && id === 'proposals' && c && d === 'reject') return (people.policyReject(c), { id: c, state: 'rejected' });
        if (post && id === 'rollback') {
          const to = num(b.toRevision, 'toRevision');
          if (to === undefined) throw new HttpError(400, 'invalid', '"toRevision" is required');
          return people.policyRollback(to, str(b, 'reason', false) || 'rollback');
        }
        return notFound();
      }
      case 'campaigns': {
        if (get && !id) return people.campaignList();
        if (get && id && !c) return people.campaignShow(id);
        if (get && id && c === 'metrics') return people.campaignMetrics(id, qnum(q, 'offset'), qnum(q, 'limit'));
        return notFound();
      }
      case 'gpu': {
        if (get && !id) return people.gpuStatus();
        if (post && id === 'leases' && c && d === 'override') return people.gpuOverride(c, str(b, 'reason'));
        return notFound();
      }
      case 'stop': {
        if (!post) return notFound();
        return (this.opts.onStop?.() ?? Promise.resolve({ ok: true, failures: [] })) as unknown;
      }
      default:
        return notFound();
    }
  }
}

export { EngineError };
