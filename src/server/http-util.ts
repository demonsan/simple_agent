import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'too_large', `request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid', 'request body is not valid JSON');
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

/** Maps a domain error to an HTTP status and a stable code (`code` property of the error class, else `invalid`). */
export function describeError(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof HttpError) return { status: err.status, code: err.code, message: err.message };
  const e = err as { name?: string; code?: unknown; message?: string };
  const message = e?.message ?? String(err);
  if (e?.name === 'OriginError') return { status: 403, code: 'forbidden', message };
  if (e?.name === 'EngineError' || e?.name === 'ProfileError' || e?.name === 'PolicyError') {
    const code = typeof e.code === 'string' ? e.code : 'invalid';
    const status = code === 'not_found' ? 404 : code === 'forbidden' ? 403 : code === 'conflict' || code === 'not_pending' ? 409 : code === 'unsupported' ? 501 : 400;
    return { status, code, message };
  }
  const domain = ['TicketError', 'IntakeError', 'CampaignError', 'PrStackError', 'LeaseError', 'UnsupportedValueError'];
  if (e?.name && domain.includes(e.name)) return { status: 400, code: 'invalid', message };
  return { status: 500, code: 'internal', message: 'internal error' };
}
