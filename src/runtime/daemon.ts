// Composition root of the daemon (DESIGN.md §2, §8.2): state-dir lock + SQLite, engine, effects Passes loop,
// PiExecutor (Router + Workers), the internal tool bridge, the CLI/web API, maintenance tick and restart recovery.
//
// Trust model (DESIGN.md §7.4): Workers run as the SAME Windows user. The people API (policy approval, profile
// changes, ticket control) needs an operator token that only the daemon and the operator's CLI/web panel know:
// it lives in `<stateDir>/operator.token` and is never put into a Worker's or the Router's environment, prompt
// or tool output, and the people-API port is not advertised to them. This stops accidents and ordinary prompt
// injection; it does not stop a Worker that deliberately reads that file (OS-level isolation is out of scope).
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../engine';
import { ApiServer, type StopResult } from '../server/api';
import { Bridge } from '../server/bridge';
import { EffectQueue, Passes } from '../store/effects';
import { Store } from '../store/sqlite';
import { defaultStateDir, loadConfig, resolveConfigPaths, type DaemonConfig } from './config';
import { createHandlers } from './dispatch';
import { PiExecutor, type ExecutorEvent, type ExecutorOptions } from './pi-executor';
import { locatePi } from './pi-locator';
import { WorktreeManager, type WorktreeConfig } from './worktree';

export const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export interface DaemonOptions {
  stateDir?: string;
  config?: DaemonConfig;
  /** Overrides `config.port` (0 = free port). */
  port?: number;
  log?: (message: string) => void;
  /** Test hooks. */
  executor?: Partial<Pick<ExecutorOptions, 'processTable' | 'taskkillPath' | 'unknownPromptGraceMs' | 'rpcTimeoutMs'>>;
  worktreeGit?: Pick<WorktreeConfig, 'git' | 'gitArgsPrefix' | 'gitTimeoutMs' | 'processTable' | 'taskkillPath'>;
}

export interface DaemonInfo {
  pid: number;
  port: number;
  startedAt: number;
  stateDir: string;
}

export const daemonInfoPath = (stateDir: string): string => join(stateDir, 'daemon.json');
export const operatorTokenPath = (stateDir: string): string => join(stateDir, 'operator.token');

export function readDaemonInfo(stateDir: string): DaemonInfo | null {
  try {
    return JSON.parse(readFileSync(daemonInfoPath(stateDir), 'utf8')) as DaemonInfo;
  } catch {
    return null;
  }
}

export class Daemon {
  private closing = false;

  private constructor(
    readonly stateDir: string,
    readonly config: DaemonConfig,
    readonly store: Store,
    readonly engine: Engine,
    readonly queue: EffectQueue,
    readonly passes: Passes,
    readonly executor: PiExecutor,
    readonly bridge: Bridge,
    readonly api: ApiServer,
    readonly worktrees: WorktreeManager,
    /** The operator token (also in `operator.token`). */
    readonly operatorToken: string,
    private readonly timer: NodeJS.Timeout,
    private readonly log: (m: string) => void,
    private readonly stopSignal: { promise: Promise<void>; resolve: () => void },
    private readonly handlersIdle: () => Promise<void>,
  ) {}

  /** Resolves once a stop (CLI `stop` or `stop()`) has been requested and completed. */
  get stopped(): Promise<void> {
    return this.stopSignal.promise;
  }

  get port(): number {
    return this.api.port;
  }

  get isClosing(): boolean {
    return this.closing;
  }

  static async start(opts: DaemonOptions = {}): Promise<Daemon> {
    // normalized ONCE: a relative state dir would be read differently by children with another working directory
    const stateDir = resolve(opts.stateDir ?? defaultStateDir());
    const config = resolveConfigPaths(opts.config ?? loadConfig(stateDir), stateDir);
    const log = opts.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
    mkdirSync(join(stateDir, 'logs'), { recursive: true });
    const location = locatePi(config.piCliPath ? { piCliPath: config.piCliPath } : {}); // fail early: no Pi, no daemon

    const store = Store.open(stateDir); // takes the state-dir lock
    const started: Array<() => Promise<unknown> | void> = [() => store.close()];
    const unwind = async (): Promise<void> => {
      for (const fn of started.reverse()) await Promise.resolve(fn()).catch(() => undefined);
    };
    let daemon: Daemon | null = null;
    try {
      let passes!: Passes;
      const queue = new EffectQueue(store, { onEnqueued: () => passes?.wake() });
      const engine = new Engine({
        store,
        queue,
        repos: Object.keys(config.repos),
        gpuTopology: config.gpuTargets,
      });

      const bridge = new Bridge({
        engine,
        onSubagents: (ticketId, n) => executor.setSubagents(ticketId, n),
        onInternalError: (err, ctx) => log(`internal error (${ctx}): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
      });
      await bridge.listen();
      started.push(() => bridge.close());

      const promptsDir = join(PROJECT_ROOT, 'prompts');
      mkdirSync(join(stateDir, 'prompts'), { recursive: true });
      const routerPromptFile = join(stateDir, 'prompts', 'router-composed.md');
      writeFileSync(routerPromptFile, readFileSync(join(promptsDir, 'router.md'), 'utf8'));

      const executor: PiExecutor = new PiExecutor({
        location,
        stateDir,
        limits: () => {
          const l = engine.system.policy.limits;
          return { maxActiveTurns: l.maxActiveTurns, maxWarmWorkers: l.maxWarmWorkers, coldStartTimeoutMs: l.workerColdStartTimeoutMs };
        },
        bridgeUrl: () => bridge.url,
        tokenFor: (role, ticketId) => bridge.tokenFor(role, ticketId),
        routerExtensionPath: join(PROJECT_ROOT, 'extensions', 'router-ext.ts'),
        workerExtensionPath: join(PROJECT_ROOT, 'extensions', 'worker-ext.ts'),
        routerPromptFile,
        router: { model: config.router.model, thinking: config.router.thinking, sessionId: engine.system.routerSessionId() },
        graceMs: config.stopGraceMs,
        onEvent: (e) => onExecutorEvent(e),
        ...opts.executor,
      });
      started.push(async () => void (await executor.shutdown()));

      // Executor events reach the engine fenced by assignment: a late event of a replaced process changes nothing.
      const onExecutorEvent = (e: ExecutorEvent): void => {
        try {
          if (e.type === 'worker_turn_started') engine.system.turnStarted(e.ticketId, e.assignmentId);
          else if (e.type === 'worker_settled') engine.system.turnSettled(e.ticketId, e.assignmentId, e.aborted);
          else if (e.type === 'input_confirmed') engine.system.inputsConfirmed(e.ticketId, e.assignmentId, [e.inputId]);
          else if (e.type === 'worker_exit') {
            log(`worker of ${e.ticketId} exited (${e.reason}): ${e.detail}`);
            engine.system.workerExited(e.ticketId, e.assignmentId, e.reason);
          } else if (e.type === 'ui_cancelled' && e.ticketId) {
            engine.system.notifyWorker(
              e.ticketId,
              `A dialog (${e.method}${e.title ? ` "${e.title}"` : ''}) was cancelled automatically because nobody can answer it. If you need a person to decide, call sa_report with human_action instead.`,
            );
          }
          if (e.type !== 'stream') passes.wake();
        } catch (err) {
          log(`executor event ${e.type} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      const worktrees = new WorktreeManager({
        repos: config.repos,
        workspaceRoot: config.workspaceRoot ?? join(stateDir, 'workspaces'),
        ...(opts.executor?.processTable ? { processTable: opts.executor.processTable } : {}),
        ...(opts.executor?.taskkillPath ? { taskkillPath: opts.executor.taskkillPath } : {}),
        ...opts.worktreeGit,
      });
      const dispatch = createHandlers({
        engine,
        executor,
        worktrees,
        stateDir,
        promptsDir,
        log,
        wake: () => passes.wake(),
        isClosing: () => daemon?.closing ?? false,
      });
      passes = new Passes(queue, dispatch.handlers, { intervalMs: 2000, onError: (err) => log(`passes error: ${String(err)}`) });

      const startedAt = Date.now();
      const stopSignal = (() => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => (resolve = r));
        return { promise, resolve };
      })();
      // the operator token: written before the API listens, readable by the operator only (best effort on Windows)
      const operatorToken = randomBytes(32).toString('hex');
      writeFileSync(operatorTokenPath(stateDir), operatorToken, { mode: 0o600 });
      started.push(() => rmSync(operatorTokenPath(stateDir), { force: true }));
      const api = new ApiServer({
        engine,
        executor,
        stateDir,
        operatorToken,
        port: opts.port ?? config.port,
        allowedOrigins: config.allowedOrigins,
        startedAt,
        onStop: () => daemon!.quiesce(),
        afterStop: () => void daemon!.stop(),
        onInternalError: (err, ctx) => log(`internal error (${ctx}): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
      });
      await api.listen();
      started.push(() => api.close());

      // Interrupted work from the previous run: restart with a recovery note, then let the effects flow.
      const recovered = engine.system.recoverOnStart();
      if (recovered.restarted.length) log(`recovered interrupted tickets: ${recovered.restarted.join(', ')}`);

      const timer = setInterval(() => {
        if (daemon?.closing) return;
        try {
          engine.system.sweepLeases();
          // too many resident Workers (the limit was lowered, or Workers became idle) go first, whatever their idle time
          void executor.reconcile().then(
            (ids) => ids.length && log(`evicted workers above maxWarmWorkers: ${ids.join(', ')}`),
            (err: unknown) => log(`worker reconcile failed: ${String(err)}`),
          );
          void executor.evictIdle(config.idleEvictMs).then(
            (ids) => ids.length && log(`evicted idle workers: ${ids.join(', ')}`),
            (err: unknown) => log(`idle eviction failed: ${String(err)}`),
          );
        } catch (err) {
          log(`maintenance failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, config.tickMs);
      timer.unref();

      daemon = new Daemon(stateDir, config, store, engine, queue, passes, executor, bridge, api, worktrees, operatorToken, timer, log, stopSignal, dispatch.idle);
      writeFileSync(daemonInfoPath(stateDir), JSON.stringify({ pid: process.pid, port: api.port, startedAt, stateDir } satisfies DaemonInfo));
      passes.start();
      passes.wake();
      log(`simple-agent daemon ready on http://127.0.0.1:${api.port}/ (state ${stateDir})`);
      return daemon;
    } catch (err) {
      await unwind();
      throw err;
    }
  }

  private quiescing: Promise<StopResult> | null = null;
  private stopping: Promise<StopResult> | null = null;

  /**
   * Everything except closing the API: no new work, no state written by background handlers, every git and Pi
   * child stopped and VERIFIED gone (descendants reaped), store closed. The result says what could not be
   * cleaned; the CLI reports "stopped" only when it is clean.
   */
  quiesce(): Promise<StopResult> {
    this.quiescing ??= (async () => {
      this.log('stopping');
      this.closing = true;
      clearInterval(this.timer);
      await this.passes.stop();
      this.executor.beginShutdown(); // in-flight launches are refused from here on, and no executor event reaches the engine:
      // running tickets stay "interrupted" for the next start's recovery
      const cap = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());
      await Promise.race([this.handlersIdle(), cap(3_000)]);
      const gitReport = await this.worktrees.abort(); // git processes in flight are cancelled and verified
      const report = await this.executor.shutdown();
      await Promise.race([this.handlersIdle(), cap(10_000)]); // handlers fail fast once their processes are gone
      await this.bridge.close();
      const failures = [...report.failures, ...gitReport.failures];
      if (this.worktrees.inFlight > 0) failures.push(`${this.worktrees.inFlight} git process(es) still running`);
      this.store.close();
      for (const f of failures) this.log(`shutdown cleanup incomplete: ${f}`);
      return { ok: failures.length === 0, failures };
    })();
    return this.quiescing;
  }

  /** Graceful shutdown: `quiesce`, then close the API and remove the daemon's files. */
  stop(): Promise<StopResult> {
    this.stopping ??= (async () => {
      const result = await this.quiesce();
      await this.api.close();
      for (const f of [daemonInfoPath(this.stateDir), operatorTokenPath(this.stateDir)]) {
        try {
          rmSync(f, { force: true });
        } catch {
          // informational files
        }
      }
      this.stopSignal.resolve();
      return result;
    })();
    return this.stopping;
  }
}
