// HTTP client for the daemon's loopback JSON API.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_PORT } from '../runtime/config';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class DaemonNotRunning extends Error {
  constructor(message = 'the daemon is not running (start it with: simple-agent start)') {
    super(message);
    this.name = 'DaemonNotRunning';
  }
}

/** Port from `--port`, else `<stateDir>/daemon.json`, else `config.json`, else the default. */
export function discoverPort(stateDir: string, override?: number): number {
  if (override !== undefined) return override;
  try {
    const info = JSON.parse(readFileSync(join(stateDir, 'daemon.json'), 'utf8')) as { port?: number };
    if (typeof info.port === 'number') return info.port;
  } catch {
    // not running, or never started
  }
  try {
    const cfg = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8').replace(/^\uFEFF/, '')) as { port?: number };
    if (typeof cfg.port === 'number' && cfg.port > 0) return cfg.port;
    // a configured 0 means "any free port": there is no port to guess (and the default one may be somebody else's)
    if (cfg.port === 0) throw new DaemonNotRunning();
  } catch (err) {
    if (err instanceof DaemonNotRunning) throw err;
    // no config
  }
  return DEFAULT_PORT;
}

/** The operator token the daemon wrote into the state directory (read fresh: a restarted daemon has a new one). */
export function readOperatorToken(stateDir: string): string {
  try {
    return readFileSync(join(stateDir, 'operator.token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export class ApiClient {
  /** `token` is read for every request. */
  constructor(
    readonly port: number,
    private readonly token: () => string = () => '',
  ) {}

  async request<T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${this.port}/api/${path}`, {
        method,
        headers: { 'x-sa-request': '1', 'content-type': 'application/json', authorization: `Bearer ${this.token()}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || (err as Error).name === 'TypeError') throw new DaemonNotRunning();
      throw err;
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; error?: { message?: string } } | null;
    if (!json || json.ok !== true) throw new ApiError(res.status, json?.error?.message ?? `HTTP ${res.status}`);
    return json.result as T;
  }

  get<T = unknown>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  post<T = unknown>(path: string, body: unknown = {}, timeoutMs?: number): Promise<T> {
    return this.request<T>('POST', path, body, timeoutMs);
  }
}
