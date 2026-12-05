// Is there a daemon for THIS state directory? `start` and `stop` must not mistake an unrelated listener (another
// service, another state directory's daemon) for it: an authenticated GET /api/health has to answer, and the
// state directory it reports has to be the requested one.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_PORT } from '../runtime/config';
import { ApiClient, ApiError, readOperatorToken } from './client';

export interface Health {
  ok: boolean;
  pid: number;
  port: number;
  startedAt: number;
  stateDir: string | null;
  needsAttentionCount: number;
}

export type Probe =
  | { kind: 'running'; port: number; health: Health }
  | { kind: 'foreign'; port: number; detail: string }
  | { kind: 'down' };

const usablePort = (p: number | undefined): number | undefined => (p !== undefined && p > 0 ? p : undefined);

const pidAlive = (pid: unknown): boolean => {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const sameDir = (a: string, b: string): boolean => {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
};

/**
 * The port to look at. An explicit `--port N` wins; otherwise the metadata a RUNNING daemon of this state directory
 * wrote (`daemon.json`, ignored when its process is gone: a crashed daemon leaves it behind); otherwise the
 * configured/default port: but never for `--port 0` or a configured `"port": 0`, whose meaning is "any free port",
 * not "the default one".
 */
export function probePort(stateDir: string, port: number | undefined): number | undefined {
  const explicit = usablePort(port);
  if (explicit !== undefined) return explicit;
  try {
    const info = JSON.parse(readFileSync(join(stateDir, 'daemon.json'), 'utf8')) as { port?: number; pid?: number };
    if (typeof info.port === 'number' && pidAlive(info.pid)) return info.port;
  } catch {
    // no running daemon of this state directory
  }
  if (port === 0) return undefined;
  try {
    const cfg = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8').replace(/^\uFEFF/, '')) as { port?: number };
    if (typeof cfg.port === 'number' && cfg.port > 0) return cfg.port;
    if (cfg.port === 0) return undefined; // configured "any free port": the same as `--port 0`, never the default port
  } catch {
    // no config
  }
  return DEFAULT_PORT;
}

export async function probe(stateDir: string, port: number | undefined): Promise<Probe> {
  const target = probePort(stateDir, port);
  if (target === undefined) return { kind: 'down' };
  const client = new ApiClient(target, () => readOperatorToken(stateDir));
  try {
    const health = await client.get<Health>('health');
    if (health.stateDir && sameDir(health.stateDir, stateDir)) return { kind: 'running', port: target, health };
    return {
      kind: 'foreign',
      port: target,
      detail: `port ${target} is served by a simple-agent daemon for another state directory (${health.stateDir ?? 'unknown'}), not ${resolve(stateDir)}`,
    };
  } catch (err) {
    if (err instanceof ApiError) {
      return {
        kind: 'foreign',
        port: target,
        detail: `port ${target} answers HTTP ${err.status} (${err.message}): another service, or a daemon of another state directory (this one's operator token is not accepted)`,
      };
    }
    return { kind: 'down' }; // nothing (HTTP) is listening there
  }
}
