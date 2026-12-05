// PiExecutor: the Router process, the pool of Worker processes and their limits (DESIGN.md §3.2, §4.2).
//  - maxActiveTurns (+1 human-priority slot): Workers that hold a turn slot; maxWarmWorkers: resident processes.
//  - a Worker holds its slot while a turn runs, while ANY prompt request to it is outstanding or has an unknown
//    outcome, and until a delayed follow-up has started (or its grace expired): a late prompt can never start a
//    turn on a slot somebody else took.
//  - a Worker with a running turn, live subagents (reported, in flight, or alive as child processes of the
//    Worker) or an unknown state is never evicted, and an eviction candidate is only stopped if nothing happened
//    on that very instance since its process snapshot (activity epoch + pin). An evicted Worker resumes from its
//    session file (`--session <file>`) on its next input.
//  - every Pi process is owned until it is verified gone: failed kills quarantine the process (never lost, never
//    re-selected in a loop) and unexpected exits reap their orphaned descendants.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTER_TOOL_NAMES } from '../server/tool-specs';
import { buildPiEnv, type PiLocation } from './pi-locator';
import { cachedTable, descendantsOf, isPiProcess, systemProcessTable, type ProcInfo, type ProcessTable } from './proc-table';
import { killProcessTree, RpcClient, RpcError, type ExitInfo, type RpcRecord } from './rpc-client';

export interface ExecutorLimits {
  maxActiveTurns: number;
  maxWarmWorkers: number;
  /** Cold start budget: Windows + pi-agent-suite via jiti takes 15-25 s. */
  coldStartTimeoutMs: number;
}

export type ExitReason = 'evicted' | 'stopped' | 'crashed' | 'exited';

export type ExecutorEvent =
  | { type: 'worker_turn_started'; ticketId: string; assignmentId: string }
  | { type: 'worker_settled'; ticketId: string; assignmentId: string; aborted: boolean }
  /** The text of a delivered input was found in the Worker's PERSISTED session (not merely announced as a message). */
  | { type: 'input_confirmed'; ticketId: string; assignmentId: string; inputId: string }
  | { type: 'worker_exit'; ticketId: string; assignmentId: string; reason: ExitReason; detail: string }
  | { type: 'ui_cancelled'; ticketId: string | null; method: string; title: string | null }
  | { type: 'stream'; ticketId: string | null; role: 'router' | 'worker'; event: RpcRecord };

export interface ExecutorOptions {
  location: PiLocation;
  stateDir: string;
  limits: () => ExecutorLimits;
  bridgeUrl: () => string;
  /** Per-child bearer token (derived from the per-boot secret, bound to role and ticket). */
  tokenFor: (role: 'router' | 'worker', ticketId?: string) => string;
  routerExtensionPath: string;
  workerExtensionPath: string;
  routerPromptFile: string;
  router: { model: string; thinking: string; sessionId: string };
  /** Seconds-scale grace before the process tree is killed (default 12 s). */
  graceMs?: number;
  /** Timeout of ordinary RPC commands after the handshake (default 30 s). */
  rpcTimeoutMs?: number;
  /**
   * After a prompt whose outcome is unknown (the RPC timed out) the Worker keeps its turn slot; if Pi neither
   * starts nor settles a run within this time, the Worker is stopped and only then is the slot released (20 s).
   */
  unknownPromptGraceMs?: number;
  /** After an acknowledged prompt on an idle Worker the slot is held until its run starts, at most this long (5 s). */
  startGraceMs?: number;
  /** How long an aborted Router turn gets to settle before the Router process is killed (10 s). */
  routerAbortGraceMs?: number;
  /** How long the session file is polled for a delivered user message before confirmation is left to the settle (3 s). */
  confirmWaitMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
  /** OS process table (default: the real one). Tests inject fakes; a failing table means "unknown". */
  processTable?: ProcessTable;
  /** Override of taskkill.exe (tests simulate a failing hard kill). */
  taskkillPath?: string;
  onEvent?: (e: ExecutorEvent) => void;
  now?: () => number;
}

export interface WorkerSpec {
  ticketId: string;
  assignmentId: string;
  cwd: string;
  sessionId: string;
  /** Existing Pi session file to resume from (evicted / restarted Worker). */
  resumeSessionFile: string | null;
  promptFile: string;
  skills: readonly string[];
  /** `provider/id`, applied by RPC `set_model` after the `get_state` handshake. */
  model?: string;
  thinking?: string;
}

/**
 * Called right before a Worker process is spawned (after the admission/eviction waits): throw to refuse. The daemon
 * re-checks the current policy and the assignment here, so nothing that changed during the wait is spawned.
 */
export type LaunchGuard = () => void | Promise<void>;

export class NoCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoCapacityError';
  }
}

export class RouterTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RouterTimeoutError';
  }
}

export class ShuttingDownError extends Error {
  constructor() {
    super('the executor is shutting down');
    this.name = 'ShuttingDownError';
  }
}

/**
 * One tracked prompt. `seen` is POSITIVE evidence only: it is set when Pi announced exactly this user message. Absence
 * from a list (a drained queue, a cleared array) is never evidence of anything. `pending` = its RPC has not been
 * answered (in flight, or timed out with an unknown outcome): such an entry survives the settle of an unrelated run.
 * A prompt that carries an input id is tagged with `[sa-input:<id>]`: that tag, not the text (the same message can be
 * sent twice), is what correlates it with Pi's `message_end` and with the session file.
 */
interface Expected {
  /** The engine input this prompt delivers (null for a prompt that is not an input). */
  inputId: string | null;
  /** `[sa-input:<inputId>]` as it appears in the user message; null without an input id. */
  tag: string | null;
  /** The text as sent (tagged). */
  text: string;
  seen: boolean;
  pending: boolean;
  /** The RPC timed out without evidence: while any such entry exists the Worker's outcome is in doubt. */
  unknown: boolean;
}

interface WorkerProc {
  ticketId: string;
  assignmentId: string;
  client: RpcClient;
  starting: boolean;
  turnActive: boolean;
  startedAt: number;
  lastActivity: number;
  subagentsReported: number;
  subagentsInflight: Set<string>;
  sessionFile: string | null;
  stopReason: ExitReason | null;
  /** Delivered texts waiting to be seen (and then verified in the session file). */
  expecting: Expected[];
  /** A prompt was sent whose outcome is unknown (the RPC timed out). */
  unknownSince: number | null;
  unknownTimer: NodeJS.Timeout | null;
  /** Prompt RPCs sent and not yet answered: the Worker holds its slot for each of them. */
  outstanding: number;
  /** An acknowledged prompt on an idle Worker: its run is about to start (until `agent_start` or the grace expires). */
  pendingStart: boolean;
  pendingStartTimer: NodeJS.Timeout | null;
  /** Monotonic count of `agent_start` events on this instance, so a fast turn that settles before `prompt()` resolves does not re-arm `pendingStart`. */
  runStarts: number;
  /** Monotonic activity counter of THIS instance: any change since an eviction snapshot invalidates the candidate. */
  epoch: number;
  /** Chosen for stop: no new delivery is accepted. */
  pinned: boolean;
  /** Could not be stopped: never selected again, retried at shutdown, reported. */
  quarantined: boolean;
}

export interface WorkerStatus {
  ticketId: string;
  assignmentId: string;
  pid: number | undefined;
  starting: boolean;
  turnActive: boolean;
  quarantined: boolean;
  subagents: number;
  idleMs: number;
}

export interface ShutdownReport {
  /** Cleanup that did not verifiably happen (a process still alive, a kill that failed). Empty = everything is gone. */
  failures: string[];
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

/** Text of a Pi user message (`content` is a string or an array of text blocks). */
function messageText(message: { content?: unknown }): string {
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === 'object' && b && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('');
  return '';
}

/** The correlation tag of an input inside the user message Pi sees (plain text, harmless to the model). */
export const inputTag = (inputId: string): string => `[sa-input:${inputId}]`;
/** What is actually sent for an input: its text plus its correlation tag. */
export const tagInput = (text: string, inputId: string): string => `${text}\n\n${inputTag(inputId)}`;

/**
 * Is a user message carrying THIS input's correlation tag part of the session file? (Pi announces `message_end`
 * BEFORE it appends the message to the JSONL, so only the file proves it is durable; and the tag, not the text, makes
 * the proof specific to one input when the same text was sent twice.) Reads the tail of the file.
 */
export function sessionHasInputTag(file: string, inputId: string): boolean {
  let tail: string;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, 2 * 1024 * 1024);
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      tail = buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const want = inputTag(inputId);
  for (const line of tail.split('\n')) {
    if (!line.includes('"user"')) continue;
    try {
      const rec = JSON.parse(line) as { message?: { role?: string; content?: unknown } };
      if (rec.message?.role === 'user' && messageText(rec.message).includes(want)) return true;
    } catch {
      // a partially written first/last line
    }
  }
  return false;
}

/**
 * The environment of a Pi child: the daemon's own, minus every `SA_*` variable (the operator token, the state
 * dir and the people-API port must never reach a Worker or Router), plus this child's bridge identity.
 */
export function childEnv(base: NodeJS.ProcessEnv, installRoot: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!/^SA_/i.test(k)) clean[k] = v;
  return buildPiEnv(clean, installRoot, extra);
}

export class PiExecutor {
  private readonly workers = new Map<string, WorkerProc>();
  private router: RpcClient | null = null;
  private routerStarting: Promise<RpcClient> | null = null;
  private routerChain: Promise<unknown> = Promise.resolve();
  /** The Router could not be stopped: nothing new is started beside it. */
  private routerStuck = false;
  private closing = false;
  private readonly now: () => number;
  private lock: Promise<unknown> = Promise.resolve();
  private reconciling: Promise<string[]> | null = null;
  private readonly table: ReturnType<typeof cachedTable>;
  /** Orphan reaping after unexpected exits (awaited by shutdown) and what it could not clean. */
  private readonly reaps = new Set<Promise<unknown>>();
  private readonly cleanupFailures: string[] = [];

  constructor(private readonly opts: ExecutorOptions) {
    this.now = opts.now ?? Date.now;
    this.table = cachedTable(opts.processTable ?? systemProcessTable, 1_500);
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  private emit(e: ExecutorEvent): void {
    if (this.closing) return;
    try {
      this.opts.onEvent?.(e);
    } catch {
      // the engine side must not break process supervision
    }
  }

  private env(role: 'router' | 'worker', ticketId?: string): NodeJS.ProcessEnv {
    return childEnv(this.opts.baseEnv ?? process.env, this.opts.location.installRoot, {
      SA_INTERNAL_URL: this.opts.bridgeUrl(),
      SA_INTERNAL_TOKEN: this.opts.tokenFor(role, ticketId),
      SA_ROLE: role,
      ...(ticketId ? { SA_TICKET_ID: ticketId } : {}),
    });
  }

  private newClient(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, logName: string): RpcClient {
    return new RpcClient({
      nodePath: this.opts.location.nodePath,
      cliPath: this.opts.location.cliPath,
      args,
      cwd,
      env,
      stderrLogPath: join(this.opts.stateDir, 'logs', logName),
      ...(this.opts.taskkillPath ? { taskkillPath: this.opts.taskkillPath } : {}),
    });
  }

  // ------------------------------------------------------------------ process cleanup

  /** Descendants of `pid` now, or `null` when the process table cannot be read (unknown). */
  private async descendants(pid: number): Promise<ProcInfo[] | null> {
    try {
      return descendantsOf(pid, await this.table());
    } catch {
      return null;
    }
  }

  /**
   * After the root `pid` exited: kill and verify every descendant that outlived it. A process that exits leaves its
   * descendants behind (Windows does not reparent them: they keep the dead parent's pid), so ONE table read after the
   * exit finds every orphan that is still alive.
   */
  private async reapOrphans(label: string, pid: number): Promise<string[]> {
    const failures: string[] = [];
    const exitedAt = Date.now();
    let orphans: ProcInfo[];
    try {
      orphans = descendantsOf(pid, await this.table.since(exitedAt));
    } catch {
      failures.push(`${label}: could not verify that the child processes of ${pid} are gone (process table unreadable)`);
      return failures;
    }
    if (orphans.length === 0) return failures;
    const known = new Set(orphans.map((o) => o.pid));
    for (const top of orphans.filter((o) => !known.has(o.ppid))) {
      const k = await killProcessTree(top.pid, this.opts.taskkillPath); // /T: its whole subtree
      if (!k.ok) failures.push(`${label}: orphaned child ${top.pid} was not killed (${k.error})`);
    }
    try {
      const again = await this.table.since(Date.now());
      for (const o of orphans) {
        if (again.some((t) => t.pid === o.pid && t.commandLine === o.commandLine)) failures.push(`${label}: orphaned child ${o.pid} is still running`);
      }
    } catch {
      failures.push(`${label}: could not verify that the orphaned children of ${pid} are gone`);
    }
    return failures;
  }

  /** An unexpected exit still has to reap what the dead process left running (tracked until it is done). */
  private reapInBackground(label: string, pid: number | undefined): void {
    if (pid === undefined) return;
    const p: Promise<unknown> = this.reapOrphans(label, pid)
      .then((f) => void this.cleanupFailures.push(...f))
      .catch((err: unknown) => void this.cleanupFailures.push(`${label}: reaping failed (${String(err)})`))
      .finally(() => void this.reaps.delete(p));
    this.reaps.add(p);
  }

  /**
   * Stops one child and everything below it, and reports what did not go away: the root (graceful, then tree kill)
   * and any descendant that outlived it (a Worker that exits leaves its subagents orphaned).
   */
  private async stopChild(label: string, client: RpcClient): Promise<string[]> {
    const failures: string[] = [];
    const pid = client.pid;
    const out = await client.stop(this.opts.graceMs);
    if (!out.exited) failures.push(`${label}: process ${pid} is still running${out.error ? ` (${out.error})` : ''}`);
    if (out.error && out.exited) failures.push(`${label}: ${out.error}`);
    if (pid !== undefined) failures.push(...(await this.reapOrphans(label, pid)));
    return failures;
  }

  // ------------------------------------------------------------------ Router

  routerArgs(): string[] {
    const r = this.opts.router;
    return [
      '--mode', 'rpc',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files',
      // an allowlist of exactly the Router's sa_* tools: `--no-tools` also disables extension tools and cannot be undone by setActiveTools
      '--tools', ROUTER_TOOL_NAMES.join(','),
      '-e', this.opts.routerExtensionPath,
      '--session-dir', join(this.opts.stateDir, 'sessions', 'router'),
      '--session-id', r.sessionId,
      '--model', r.model,
      '--thinking', r.thinking,
      '--system-prompt', this.opts.routerPromptFile,
    ];
  }

  /** The child is registered (`this.router`) the moment it is spawned, so a shutdown during its cold start finds it. */
  private async ensureRouter(): Promise<RpcClient> {
    if (this.closing) throw new ShuttingDownError();
    if (this.routerStuck) throw new Error('the previous Router process could not be stopped; refusing to start another beside it');
    if (this.router && !this.router.exited && !this.routerStarting) return this.router;
    if (this.routerStarting) return this.routerStarting;
    const start = (async () => {
      const client = this.newClient(this.routerArgs(), this.opts.stateDir, this.env('router'), 'router.stderr.log');
      client.onEvent((event) => this.emit({ type: 'stream', ticketId: null, role: 'router', event }));
      client.onEvent((e) => {
        if (e.type === 'sa_ui_cancelled') this.emit({ type: 'ui_cancelled', ticketId: null, method: String(e.method), title: (e.title as string | null) ?? null });
      });
      client.onExit((info) => {
        if (!info.requested) this.reapInBackground('router', client.pid); // an unexpected exit leaves its descendants behind
      });
      this.router = client;
      client.start();
      try {
        await client.request({ type: 'get_state' }, this.opts.limits().coldStartTimeoutMs);
      } catch (err) {
        const failures = await this.stopChild('router', client).catch(() => ['router: cleanup failed']);
        if (client.exited) {
          if (this.router === client) this.router = null;
        } else this.routerStuck = true; // still alive: ownership is kept, nothing starts beside it
        this.cleanupFailures.push(...failures);
        throw this.closing ? new ShuttingDownError() : err;
      }
      if (this.closing) throw new ShuttingDownError();
      return client;
    })();
    this.routerStarting = start;
    try {
      return await start;
    } finally {
      this.routerStarting = null;
    }
  }

  /**
   * One Router turn on an already serialized Router: resolves at `agent_settled`. A prompt that is not acknowledged
   * in time has an UNKNOWN outcome (Pi may start it later), and a turn that survives its abort could still call tools
   * later: in both cases only a dead process is a dead turn, so the Router is reaped (verified) before the lock is
   * given back.
   */
  private async routerTurn(text: string, timeoutMs: number): Promise<void> {
    const client = await this.ensureRouter();
    if (this.closing) throw new ShuttingDownError();
    let settled: Promise<{ aborted: boolean }> | null;
    try {
      ({ settled } = await client.prompt(text, { timeoutMs: this.opts.rpcTimeoutMs ?? 30_000 }));
    } catch (err) {
      if (err instanceof RpcError && err.code === 'timeout') {
        await this.stopRouter(); // the old turn may still start: reap before anything else can be evaluated
        throw new RouterTimeoutError('the Router did not acknowledge the prompt in time (its process was stopped)');
      }
      throw err;
    }
    if (!settled) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref();
    });
    try {
      const result = await Promise.race([settled, timeout]);
      if (result === 'timeout') {
        await client.send({ type: 'abort' }).catch(() => undefined);
        const ended = await Promise.race([settled.then(() => true, () => true), wait(this.opts.routerAbortGraceMs ?? 10_000).then(() => false)]);
        if (!ended) await this.stopRouter();
        throw new RouterTimeoutError(`the Router did not settle within ${timeoutMs} ms`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Holds the (single, shared) Router session for the whole of `fn`: strictly serialized, so an evaluation is
   * started, prompted, nudged and completed without another one interleaving. Rejected once shutdown began.
   */
  withRouter<T>(fn: (prompt: (text: string, timeoutMs: number) => Promise<void>) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.closing) throw new ShuttingDownError();
      return fn((text, timeoutMs) => this.routerTurn(text, timeoutMs));
    };
    const next = this.routerChain.then(run, run);
    this.routerChain = next.catch(() => undefined);
    return next;
  }

  /** One Router turn (serialized with every other). */
  routerPrompt(text: string, timeoutMs: number): Promise<void> {
    return this.withRouter((prompt) => prompt(text, timeoutMs));
  }

  /** Ownership of the Router process is kept until its exit is verified. */
  async stopRouter(): Promise<string[]> {
    const r = this.router;
    if (!r) return [];
    const failures = await this.stopChild('router', r);
    if (r.exited) {
      if (this.router === r) this.router = null;
    } else {
      this.routerStuck = true;
      failures.push(`router: process ${r.pid} is kept as owned (not stopped)`);
    }
    return failures;
  }

  get routerPid(): number | undefined {
    return this.router && !this.router.exited ? this.router.pid : undefined;
  }

  get routerRunning(): boolean {
    return this.router !== null && !this.router.exited;
  }

  // ------------------------------------------------------------------ Workers

  workerArgs(spec: WorkerSpec): string[] {
    const args = ['--mode', 'rpc', '--agent', 'SuperAgent', '-e', this.opts.workerExtensionPath, '--approve'];
    if (spec.resumeSessionFile) args.push('--session', spec.resumeSessionFile);
    else args.push('--session-dir', join(this.opts.stateDir, 'sessions', 'workers', spec.ticketId), '--session-id', spec.sessionId);
    args.push('--append-system-prompt', spec.promptFile);
    for (const s of spec.skills) args.push('--skill', s);
    return args;
  }

  hasWorker(ticketId: string): boolean {
    const w = this.workers.get(ticketId);
    return !!w && !w.client.exited;
  }

  workerAssignment(ticketId: string): string | null {
    return this.workers.get(ticketId)?.assignmentId ?? null;
  }

  status(): WorkerStatus[] {
    const now = this.now();
    return [...this.workers.values()].map((w) => ({
      ticketId: w.ticketId,
      assignmentId: w.assignmentId,
      pid: w.client.pid,
      starting: w.starting,
      turnActive: w.turnActive,
      quarantined: w.quarantined,
      subagents: Math.max(w.subagentsReported, w.subagentsInflight.size),
      idleMs: now - w.lastActivity,
    }));
  }

  /** A Worker holds its turn slot while a turn runs, a prompt request is outstanding/unknown, or a run is about to start. */
  private holdsSlot(w: WorkerProc): boolean {
    return w.turnActive || w.outstanding > 0 || w.unknownSince !== null || w.pendingStart;
  }

  get activeTurns(): number {
    return [...this.workers.values()].filter((w) => this.holdsSlot(w)).length;
  }

  /** What can be decided without looking at the OS: nothing is running or about to run on this instance. */
  private idleNow(w: WorkerProc): boolean {
    return (
      !w.starting && !this.holdsSlot(w) && !w.pinned && !w.quarantined && !w.client.exited && w.subagentsReported === 0 && w.subagentsInflight.size === 0
    );
  }

  /**
   * Evictable = nothing is running and nothing can still be running: no turn, no prompt in flight, no subagent tool
   * call, and NO Pi process below the Worker (a `subagent_start` call returns at once while its child keeps working).
   * If the process table cannot be read the answer is "no": an unknown child state is never evictable.
   */
  private async evictable(w: WorkerProc): Promise<boolean> {
    if (!this.idleNow(w)) return false;
    const pid = w.client.pid;
    if (!pid) return false;
    const below = await this.descendants(pid);
    if (below === null) return false;
    return !below.some(isPiProcess);
  }

  /**
   * Revalidate and pin in one synchronous step, immediately before stopping: if ANYTHING happened on this instance
   * since the snapshot behind the decision (a delivery, a turn, a tool call), the candidate is dropped; once pinned it
   * accepts no new delivery, so the stop cannot race a turn that starts in the gap.
   */
  private tryPin(w: WorkerProc, epoch: number): boolean {
    if (w.epoch !== epoch || !this.idleNow(w)) return false;
    w.pinned = true;
    return true;
  }

  /** One fresh read of the process table per eviction round (candidates of the round share it). */
  private async refreshTable(): Promise<void> {
    await this.table.fresh().catch(() => undefined); // unreadable: every candidate then sees it as unknown
  }

  /** The longest-idle evictable Worker, already pinned, or undefined. */
  private async pickVictim(): Promise<WorkerProc | undefined> {
    const epochs = this.epochs(); // BEFORE the snapshot: anything that happens while it is taken must be noticed
    await this.refreshTable();
    const idle = [...this.workers.values()].filter((w) => !w.quarantined).sort((a, b) => a.lastActivity - b.lastActivity);
    for (const w of idle) {
      const epoch = epochs.get(w);
      if (epoch !== undefined && (await this.evictable(w)) && this.tryPin(w, epoch)) return w;
    }
    return undefined;
  }

  /** The activity epoch of every Worker instance right now. */
  private epochs(): Map<WorkerProc, number> {
    return new Map([...this.workers.values()].map((w) => [w, w.epoch]));
  }

  /**
   * Starts (or reuses) the Worker for a ticket. Enforces `maxWarmWorkers`: the longest-idle evictable Worker is
   * stopped gracefully; when none is evictable `NoCapacityError` is thrown (retry later). `guard` runs right before the
   * process is spawned, after every wait.
   */
  async startWorker(spec: WorkerSpec, opts: { guard?: LaunchGuard } = {}): Promise<{ sessionFile: string | null }> {
    // Capacity check + registration are one critical section (concurrent launches must not both take the last slot);
    // the slow handshake happens outside it.
    const reserved = await this.exclusive(async () => {
      if (this.closing) throw new ShuttingDownError();
      const existing = this.workers.get(spec.ticketId);
      if (existing && !existing.client.exited) {
        if (existing.assignmentId === spec.assignmentId) return { existing };
        existing.pinned = true;
        const f = await this.stopWorker(spec.ticketId, 'stopped'); // a replaced assignment (retry) never shares a process
        if (f.length) throw new NoCapacityError(`the replaced Worker of ${spec.ticketId} could not be stopped: ${f.join('; ')}`);
      }
      for (;;) {
        // the cap is read LIVE on every pass (it can be lowered while an eviction or the guard is being awaited)
        while (this.workers.size >= this.opts.limits().maxWarmWorkers) {
          const victim = await this.pickVictim();
          if (!victim) throw new NoCapacityError(`all ${this.workers.size} warm Worker slots are busy (active turn, live subagents or an unstoppable process)`);
          const failures = await this.stopWorker(victim.ticketId, 'evicted');
          // a failed eviction does not loop: the process is quarantined (kept, reported, never selected again) and admission fails cleanly
          if (failures.length || this.workers.get(victim.ticketId) === victim) {
            victim.quarantined = true;
            throw new NoCapacityError(`could not evict the Worker of ${victim.ticketId}: ${failures.join('; ') || 'it is still running'}`);
          }
        }
        if (this.closing) throw new ShuttingDownError();
        await opts.guard?.(); // the last word before a process exists: policy and assignment as they are NOW
        if (this.closing) throw new ShuttingDownError();
        if (this.workers.size < this.opts.limits().maxWarmWorkers) break; // still under the cap as it is right before the spawn
      }
      const client = this.newClient(this.workerArgs(spec), spec.cwd, this.env('worker', spec.ticketId), `worker-${spec.ticketId}.stderr.log`);
      const w: WorkerProc = {
        ticketId: spec.ticketId,
        assignmentId: spec.assignmentId,
        client,
        starting: true,
        turnActive: false,
        startedAt: this.now(),
        lastActivity: this.now(),
        subagentsReported: 0,
        subagentsInflight: new Set(),
        sessionFile: null,
        stopReason: null,
        expecting: [],
        unknownSince: null,
        unknownTimer: null,
        outstanding: 0,
        pendingStart: false,
        pendingStartTimer: null,
        runStarts: 0,
        epoch: 0,
        pinned: false,
        quarantined: false,
      };
      this.workers.set(spec.ticketId, w); // registered before the process exists, so a shutdown can never miss it
      client.onEvent((e) => this.onWorkerEvent(w, e));
      client.onExit((info) => this.onWorkerExit(w, info));
      client.start();
      return { w };
    });
    if ('existing' in reserved) return { sessionFile: reserved.existing!.sessionFile };
    const w = reserved.w!;
    const client = w.client;
    const limits = this.opts.limits();
    try {
      const state = await client.request({ type: 'get_state' }, limits.coldStartTimeoutMs);
      const data = (state.data ?? {}) as { sessionFile?: string | null };
      w.sessionFile = data.sessionFile ?? null;
      const timeout = this.opts.rpcTimeoutMs ?? 30_000;
      if (spec.model) {
        const slash = spec.model.indexOf('/');
        if (slash <= 0) throw new Error(`profile model "${spec.model}" must be "provider/id"`);
        await client.request({ type: 'set_model', provider: spec.model.slice(0, slash), modelId: spec.model.slice(slash + 1) }, timeout);
      }
      if (spec.thinking) await client.request({ type: 'set_thinking_level', level: spec.thinking }, timeout);
    } catch (err) {
      w.stopReason = 'stopped';
      const failures = await this.stopChild(`worker ${spec.ticketId}`, client).catch((e: unknown) => [`worker ${spec.ticketId}: cleanup failed (${String(e)})`]);
      // ownership stays until the exit is verified: a failed start whose process could not be killed is quarantined, not forgotten
      if (this.workers.get(spec.ticketId) === w) {
        if (client.exited) this.workers.delete(spec.ticketId);
        else {
          w.starting = false;
          w.quarantined = true;
        }
      }
      if (failures.length) this.cleanupFailures.push(...failures);
      if (this.closing) throw new ShuttingDownError();
      // the original error keeps its type (callers look at `code`); a failed cleanup is added to its message
      if (failures.length && err instanceof Error) err.message = `${err.message}; cleanup: ${failures.join('; ')}`;
      throw err;
    }
    if (this.closing) {
      await this.stopWorker(spec.ticketId, 'stopped');
      throw new ShuttingDownError();
    }
    w.starting = false;
    w.lastActivity = this.now();
    return { sessionFile: w.sessionFile };
  }

  /** Forgets every unknown outcome (the process is gone: nothing it was sent can still run). */
  private clearUnknown(w: WorkerProc): void {
    for (const x of w.expecting) x.unknown = false;
    this.syncUnknown(w);
  }

  /** `unknownSince` / its timer follow the set of prompts whose outcome is unknown: the Worker is in doubt while any exists. */
  private syncUnknown(w: WorkerProc): void {
    if (w.expecting.some((x) => x.unknown)) {
      if (w.unknownSince === null) w.unknownSince = this.now();
      return;
    }
    w.unknownSince = null;
    if (w.unknownTimer) clearTimeout(w.unknownTimer);
    w.unknownTimer = null;
  }

  /** Pi promised something (a run start, an unknown prompt) and stayed silent: abort and stop it, verified; the slot is released by the exit. */
  private stopSilentWorker(w: WorkerProc): void {
    w.pinned = true;
    void w.client.send({ type: 'abort' }).catch(() => undefined);
    void this.stopWorker(w.ticketId, 'stopped').catch(() => undefined);
  }

  private clearPendingStart(w: WorkerProc): void {
    w.pendingStart = false;
    if (w.pendingStartTimer) clearTimeout(w.pendingStartTimer);
    w.pendingStartTimer = null;
  }

  /** The user message of a delivered input was announced: confirm it only once it is in the session file. */
  private confirmWhenPersisted(w: WorkerProc, entry: Expected): void {
    const deadline = Date.now() + (this.opts.confirmWaitMs ?? 3_000);
    const check = (): void => {
      if (w.client.exited || this.closing) return;
      if (entry.inputId !== null && w.sessionFile && sessionHasInputTag(w.sessionFile, entry.inputId)) {
        this.emit({ type: 'input_confirmed', ticketId: w.ticketId, assignmentId: w.assignmentId, inputId: entry.inputId });
      } else if (Date.now() < deadline) setTimeout(check, 100).unref();
      // not found in time: the input stays accepted; a COMPLETED run's settle confirms it, otherwise it is replayed
    };
    check();
  }

  private onWorkerEvent(w: WorkerProc, e: RpcRecord): void {
    w.lastActivity = this.now();
    if (e.type === 'agent_start' || e.type === 'agent_settled' || e.type === 'tool_execution_start' || e.type === 'tool_execution_end') w.epoch++;
    if (e.type === 'agent_start') {
      w.runStarts++;
      w.turnActive = true; // an unknown prompt is NOT resolved by a run starting: only its own tagged message_end (or an exit) does
      this.clearPendingStart(w);
      this.emit({ type: 'worker_turn_started', ticketId: w.ticketId, assignmentId: w.assignmentId });
    } else if (e.type === 'agent_settled') {
      w.turnActive = false;
      // the queue is drained: what was answered and not announced by now is settled by the engine's rules; a prompt whose
      // answer is still outstanding (or lost) is NOT drained by an unrelated run's settle and stays tracked
      w.expecting = w.expecting.filter((x) => x.pending);
      // A prompt with an UNKNOWN outcome may still start a run after this one settled: it keeps the slot (it is only
      // released when Pi proves what happened, or the silent Worker is stopped); a prompt still in flight keeps it too
      if (w.unknownSince !== null) this.armUnknownTimer(w);
      this.emit({ type: 'worker_settled', ticketId: w.ticketId, assignmentId: w.assignmentId, aborted: e.aborted === true });
      if (this.workers.size > this.opts.limits().maxWarmWorkers) void this.reconcile().catch(() => undefined);
    } else if (e.type === 'message_end' && (e.message as { role?: string } | undefined)?.role === 'user') {
      const text = messageText(e.message as { content?: unknown });
      // by correlation tag (several inputs may carry the very same text); a prompt without an input id has only its text
      const at = w.expecting.findIndex((x) => (x.tag !== null ? text.includes(x.tag) : x.text.trim() === text.trim()));
      if (at !== -1) {
        const [hit] = w.expecting.splice(at, 1);
        hit!.seen = true;
        hit!.pending = false;
        hit!.unknown = false; // positive evidence about THIS prompt: its own outcome is known
        if (hit!.tag !== null) this.confirmWhenPersisted(w, hit!);
        this.syncUnknown(w);
      } // any other user message is no evidence about an unknown prompt
    } else if (e.type === 'tool_execution_start' && typeof e.toolName === 'string' && e.toolName.startsWith('subagent_')) {
      w.subagentsInflight.add(String(e.toolCallId));
    } else if (e.type === 'tool_execution_end') {
      w.subagentsInflight.delete(String(e.toolCallId));
    } else if (e.type === 'sa_ui_cancelled') {
      this.emit({ type: 'ui_cancelled', ticketId: w.ticketId, method: String(e.method), title: (e.title as string | null) ?? null });
    }
    this.emit({ type: 'stream', ticketId: w.ticketId, role: 'worker', event: e });
  }

  private onWorkerExit(w: WorkerProc, info: ExitInfo): void {
    if (this.workers.get(w.ticketId) === w) this.workers.delete(w.ticketId);
    w.turnActive = false;
    w.outstanding = 0;
    this.clearUnknown(w);
    this.clearPendingStart(w);
    // the process is gone, but whatever it left running is still ours to clean up (stopChild does it for requested stops)
    if (w.stopReason === null && !info.requested) this.reapInBackground(`worker ${w.ticketId}`, w.client.pid);
    // A Worker that never finished starting is the launch handler's to report (bounded attempts, then `failed`):
    // an exit event would make the engine relaunch it, and a permanently failing start would loop forever.
    if (w.starting) return;
    const reason: ExitReason = w.stopReason ?? (info.requested ? 'stopped' : info.code === 0 ? 'exited' : 'crashed');
    this.emit({
      type: 'worker_exit',
      ticketId: w.ticketId,
      assignmentId: w.assignmentId,
      reason,
      detail: `code ${info.code ?? 'null'} signal ${info.signal ?? 'none'}${w.client.stderr ? `; stderr: ${w.client.stderr.trim().slice(-200)}` : ''}`,
    });
  }

  /** The reporting channel of worker-ext: number of `subagent_*` tool executions in flight. */
  setSubagents(ticketId: string, active: number): void {
    const w = this.workers.get(ticketId);
    if (w) {
      w.subagentsReported = Math.max(0, Math.trunc(active));
      w.lastActivity = this.now();
      w.epoch++;
    }
  }

  /**
   * Hands a message to a running Worker. The Worker's turn slot is held for as long as ANY prompt request to it is
   * outstanding (a follow-up that Pi is still preparing can start a new turn after the current one settled), and
   * a slot is needed (`maxActiveTurns`, +1 for human messages) unless the Worker already holds one: `'no_slot'`
   * means retry later.
   *  - `accepted`: Pi acknowledged it. That is an in-memory queue entry, not yet part of the session: the caller
   *    must keep it replayable until `input_confirmed` / a completed `worker_settled`.
   *  - `handled`: Pi consumed it without a run.
   *  - `unknown`: the RPC timed out and nothing proves what Pi did with it. It keeps the slot and stays tracked; the
   *    caller must not treat it as taken (only its own text in the session file confirms it, else it is replayed).
   * A prompt whose RPC timed out has an UNKNOWN outcome: it keeps the slot; on an idle
   * Worker, if Pi neither starts nor settles a run in time, the Worker is stopped and only its exit releases the slot.
   */
  async deliver(
    ticketId: string,
    text: string,
    opts: { steer?: boolean; human?: boolean; inputId?: string } = {},
  ): Promise<'accepted' | 'handled' | 'unknown' | 'no_slot'> {
    const w = this.workers.get(ticketId);
    if (!w || w.starting || w.client.exited) throw new RpcError('closed', `no running Worker for ticket ${ticketId}`);
    if (w.pinned || w.quarantined) throw new RpcError('closed', `the Worker of ticket ${ticketId} is being stopped`);
    // while a prompt of this Worker has an unknown outcome it may still start a run at any moment: nothing new is sent
    // (no intervening turn can race it); it is resolved by its own tagged message_end, the grace-timer stop, or an exit
    if (w.unknownSince !== null) return 'no_slot';
    const timeoutMs = this.opts.rpcTimeoutMs ?? 30_000;
    w.lastActivity = this.now();
    w.epoch++; // any eviction snapshot taken before this delivery is out of date
    const holds = this.holdsSlot(w);
    if (!holds) {
      const limit = this.opts.limits().maxActiveTurns + (opts.human ? 1 : 0);
      if (this.activeTurns >= limit) return 'no_slot';
    }
    const running = w.turnActive;
    const wasIdle = !holds; // nothing else could account for a run that starts now
    const startsBefore = w.runStarts;
    const sent = opts.inputId ? tagInput(text, opts.inputId) : text;
    const entry: Expected = { inputId: opts.inputId ?? null, tag: opts.inputId ? inputTag(opts.inputId) : null, text: sent, seen: false, pending: true, unknown: false };
    w.expecting.push(entry); // before the send: the user message may be announced before the answer arrives
    w.outstanding++;
    try {
      const { disposition } = await w.client.prompt(sent, {
        timeoutMs,
        // whenever a run is going on OR about to start (its `agent_start` may still be in the pipe), the message is queued
        // behind it instead of being rejected as "already processing"; an idle Pi simply starts it
        ...(running || holds ? { streamingBehavior: opts.steer ? ('steer' as const) : ('followUp' as const) } : {}),
      });
      w.outstanding--;
      entry.pending = false;
      if (disposition === 'handled') {
        w.expecting = w.expecting.filter((x) => x !== entry);
        return 'handled';
      }
      // acknowledged: on an idle Worker whose own run already started (and settled) before this continuation, do not re-arm;
      // otherwise keep the slot until `agent_start` arrives or the grace expires
      const startedItsOwn = wasIdle && w.runStarts > startsBefore;
      if (!w.turnActive && !w.pendingStart && !startedItsOwn) {
        w.pendingStart = true;
        // Pi acknowledged a start that has not shown up yet. Time does NOT release the slot: a late agent_start would run
        // beside whoever took it. Silence past the grace stops the Worker (verified); only agent_start or its exit release it.
        w.pendingStartTimer = setTimeout(() => {
          w.pendingStartTimer = null;
          if (w.pendingStart && !w.client.exited) this.stopSilentWorker(w);
        }, this.opts.startGraceMs ?? 5_000);
        w.pendingStartTimer.unref();
      }
      return 'accepted';
    } catch (err) {
      w.outstanding = Math.max(0, w.outstanding - 1);
      if (err instanceof RpcError && err.code === 'timeout') {
        // The answer is late, but Pi may already have shown what it did: a run started since we sent on a Worker that
        // had nothing else going on, or exactly this message was announced. Only a prompt with NO such evidence has an
        // unknown outcome, and then it is reported as such (never as `accepted`) so that no unrelated settle confirms it.
        const proven = (wasIdle && (w.turnActive || w.runStarts > startsBefore)) || entry.seen;
        if (proven) {
          entry.pending = false;
          return 'accepted';
        }
        entry.unknown = true; // tracked PER PROMPT: only this prompt's own evidence (or an exit) clears it
        this.syncUnknown(w);
        if (!w.turnActive) this.armUnknownTimer(w); // while a run is going on, the doubt is armed at its settle (a long run is not "silence"); if it already settled, now
        return 'unknown';
      }
      w.expecting = w.expecting.filter((x) => x !== entry);
      throw err;
    }
  }

  /** Pi neither starts nor settles anything for this long after an unknown outcome: the Worker is stopped (verified). */
  private armUnknownTimer(w: WorkerProc): void {
    if (w.unknownTimer) return;
    w.unknownTimer = setTimeout(() => {
      w.unknownTimer = null;
      if (w.unknownSince !== null && !w.client.exited && !w.turnActive) {
        // (a run in progress is not silence: the settle that ends it arms the timer again)
        // Pi did not start or settle anything: abort and verify exit before the slot is given back
        this.stopSilentWorker(w);
      }
    }, this.opts.unknownPromptGraceMs ?? 20_000);
    w.unknownTimer.unref();
  }

  /** Stops a Worker and verifies it. A process that could not be stopped is quarantined and reported, never forgotten. */
  async stopWorker(ticketId: string, reason: ExitReason = 'stopped'): Promise<string[]> {
    const w = this.workers.get(ticketId);
    if (!w) return [];
    w.stopReason = reason;
    w.pinned = true;
    const failures = await this.stopChild(`worker ${ticketId}`, w.client);
    if (w.client.exited) {
      if (this.workers.get(ticketId) === w) this.workers.delete(ticketId);
    } else w.quarantined = true;
    return failures;
  }

  /** Gracefully evicts evictable Workers idle for at least `idleMs`. Returns the evicted ticket ids. */
  async evictIdle(idleMs: number): Promise<string[]> {
    const victims: WorkerProc[] = [];
    const epochs = this.epochs(); // before the snapshot, see pickVictim
    await this.refreshTable();
    const now = this.now();
    for (const [w, epoch] of epochs) {
      if (this.workers.get(w.ticketId) !== w || w.quarantined || now - w.lastActivity < idleMs) continue;
      if ((await this.evictable(w)) && this.tryPin(w, epoch)) victims.push(w);
    }
    const results = await Promise.all(victims.map(async (w) => ({ w, failures: await this.stopWorker(w.ticketId, 'evicted') })));
    for (const r of results) if (r.failures.length) this.cleanupFailures.push(...r.failures);
    return results.filter((r) => r.failures.length === 0 && r.w.client.exited).map((r) => r.w.ticketId);
  }

  /**
   * More resident Workers than `maxWarmWorkers` (the limit was lowered, or Workers became idle): evict the
   * longest-idle evictable ones, regardless of how long they have been idle, until the limit holds again. Single-flight
   * so overlapping ticks never double-evict below the limit. A failed eviction ends the round (the process is
   * quarantined), it never repeats.
   */
  reconcile(): Promise<string[]> {
    if (this.reconciling) return this.reconciling;
    const run = (async (): Promise<string[]> => {
      const evicted: string[] = [];
      const activeResident = (): number => [...this.workers.values()].filter((w) => !w.pinned).length;
      while (!this.closing && activeResident() > this.opts.limits().maxWarmWorkers) {
        const victim = await this.pickVictim();
        if (!victim) break;
        const failures = await this.stopWorker(victim.ticketId, 'evicted');
        if (failures.length || this.workers.get(victim.ticketId) === victim) {
          this.cleanupFailures.push(...failures);
          break;
        }
        evicted.push(victim.ticketId);
      }
      return evicted;
    })().finally(() => {
      if (this.reconciling === run) this.reconciling = null;
    });
    this.reconciling = run;
    return run;
  }

  /** Starts the shutdown: no new Worker or Router turn is started and no more events are reported. */
  beginShutdown(): void {
    this.closing = true;
  }

  /**
   * Daemon shutdown. Every owned child (including one still in its cold start, a quarantined one, and the Router) is
   * stopped and its descendants reaped; the report lists whatever could not be verified gone.
   */
  async shutdown(): Promise<ShutdownReport> {
    this.closing = true;
    await this.lock.catch(() => undefined); // a launch that already reserved a slot is stopped below, never leaked
    const results = await Promise.all([this.stopRouter(), ...[...this.workers.keys()].map((id) => this.stopWorker(id, 'stopped'))]);
    await Promise.allSettled([...this.reaps]);
    const failures = [...results.flat(), ...this.cleanupFailures];
    this.cleanupFailures.length = 0;
    return { failures: [...new Set(failures)] };
  }
}

export { killProcessTree };
