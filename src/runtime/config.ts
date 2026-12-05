// Daemon configuration: `<stateDir>/config.json` (all keys optional) over built-in defaults.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const DEFAULT_PORT = 8799;
export const DEFAULT_ROUTER_MODEL = 'amd-claude-sonnet-5.5/claude-sonnet-5.5';

const ConfigSchema = z
  .object({
    /** CLI / web API port (loopback only). 0 = pick a free port. */
    port: z.number().int().min(0).max(65535).default(DEFAULT_PORT),
    /** Repo name (e.g. "ROCm/ATOM") -> path of its local clone, the source of per-ticket worktrees. */
    repos: z.record(z.string(), z.string()).default({}),
    /** Parent directory of ticket workspaces (default `<stateDir>/workspaces`). */
    workspaceRoot: z.string().optional(),
    /** Pi CLI entry point override (default: the managed install under ~/.pi/agent/install). */
    piCliPath: z.string().optional(),
    router: z
      .object({
        model: z.string().min(1).default(DEFAULT_ROUTER_MODEL),
        thinking: z.string().min(1).default('medium'),
      })
      .default({ model: DEFAULT_ROUTER_MODEL, thinking: 'medium' }),
    /** target -> slot -> GPU indices (the lease topology). */
    gpuTargets: z.record(z.string(), z.record(z.string(), z.array(z.number().int().min(0)).min(1))).default({}),
    /** An idle, evictable Worker is stopped after this long (its session file is kept for resume). */
    idleEvictMs: z.number().int().min(0).default(600_000),
    /** Extra browser origins allowed to call the API (pi-web-ui on another port). */
    allowedOrigins: z.array(z.string()).default([]),
    /** Grace before a stopping Pi child's process tree is killed. */
    stopGraceMs: z.number().int().min(0).default(12_000),
    /** Maintenance tick (lease expiry, idle eviction). */
    tickMs: z.number().int().min(50).default(5_000),
  })
  .strict();

export type DaemonConfig = z.infer<typeof ConfigSchema>;

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SA_STATE_DIR || join(homedir(), '.simple-agent');
}

export function parseConfig(raw: unknown): DaemonConfig {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid config: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

/**
 * Every path of the configuration (`repos` clones, `workspaceRoot`, `piCliPath`) is resolved ONCE against the state
 * directory, never against whatever the process's working directory happens to be. Absolute paths are unchanged.
 */
export function resolveConfigPaths(config: DaemonConfig, stateDir: string): DaemonConfig {
  const abs = (p: string): string => resolve(stateDir, p);
  return {
    ...config,
    repos: Object.fromEntries(Object.entries(config.repos).map(([k, v]) => [k, abs(v)])),
    ...(config.workspaceRoot !== undefined ? { workspaceRoot: abs(config.workspaceRoot) } : {}),
    ...(config.piCliPath !== undefined ? { piCliPath: abs(config.piCliPath) } : {}),
  };
}

export function loadConfig(stateDir: string): DaemonConfig {
  const file = join(stateDir, 'config.json');
  if (!existsSync(file)) return parseConfig({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  return parseConfig(raw);
}
