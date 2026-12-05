// Pi `--mode rpc` client (DESIGN.md §4.1, docs/rpc.md): strict LF-delimited JSONL over the child's stdio.
//  - frames are split on "\n" only (never `node:readline`, which also splits on U+2028/U+2029 inside strings);
//  - `stdin` errors (EPIPE/EOF races on Windows pipes) are absorbed and fail the pending requests instead of
//    crashing the daemon;
//  - blocking `extension_ui_request`s are answered `cancelled` so a headless Worker can never hang on a dialog;
//  - a run is over at `agent_settled`, not `agent_end`;
//  - stop = abort (if streaming) -> close stdin (Pi disposes subagents/MCP) -> after a grace period
//    `taskkill /F /T` (Windows) so no process tree is left behind.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface RpcSpawnSpec {
  nodePath: string;
  cliPath: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Pi's stderr (diagnostics) is appended here. */
  stderrLogPath?: string;
  /** Override of `%SystemRoot%\System32\taskkill.exe` (tests simulate a failing kill). */
  taskkillPath?: string;
}

export type RpcRecord = { type: string } & Record<string, unknown>;

export class RpcError extends Error {
  constructor(
    readonly code: 'timeout' | 'closed' | 'rejected' | 'spawn',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RpcError';
  }
}

/** Incremental LF framing: complete lines only, optional trailing `\r` removed, empty lines dropped. */
export class LfLineParser {
  private readonly decoder = new StringDecoder('utf8');
  private buf = '';

  push(chunk: Buffer | string): string[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const lines: string[] = [];
    for (let i = this.buf.indexOf('\n'); i !== -1; i = this.buf.indexOf('\n')) {
      let line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line !== '') lines.push(line);
    }
    return lines;
  }
}

const BLOCKING_UI = new Set(['select', 'confirm', 'input', 'editor']);

interface Pending {
  resolve: (r: RpcRecord) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  command: string;
}

export interface Settled {
  aborted: boolean;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when `stop()` was in progress: the exit was requested, not a crash. */
  requested: boolean;
}

export class RpcClient {
  private child: ChildProcess | null = null;
  private seq = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly settledWaiters = new Set<{ resolve: (s: Settled) => void; reject: (e: Error) => void }>();
  private readonly eventListeners = new Set<(e: RpcRecord) => void>();
  private readonly exitListeners = new Set<(i: ExitInfo) => void>();
  private readonly exitWaiters = new Set<() => void>();
  private stdinError: Error | null = null;
  private streaming = false;
  private stopping = false;
  private _exited: ExitInfo | null = null;
  private stderrTail = '';
  private log: WriteStream | null = null;
  /** Records that were not valid JSON (diagnostic counter). */
  badLines = 0;

  constructor(private readonly spec: RpcSpawnSpec) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get exited(): boolean {
    return this._exited !== null;
  }

  get exitInfo(): ExitInfo | null {
    return this._exited;
  }

  get isStreaming(): boolean {
    return this.streaming;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  onEvent(fn: (e: RpcRecord) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onExit(fn: (i: ExitInfo) => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  start(): void {
    if (this.child) throw new Error('RpcClient already started');
    if (this.spec.stderrLogPath) {
      mkdirSync(dirname(this.spec.stderrLogPath), { recursive: true });
      this.log = createWriteStream(this.spec.stderrLogPath, { flags: 'a' });
      this.log.on('error', () => undefined);
    }
    const child = spawn(this.spec.nodePath, [this.spec.cliPath, ...this.spec.args], {
      cwd: this.spec.cwd,
      env: this.spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    // Attach before anything can write: Windows pipes raise EPIPE/EOF races asynchronously.
    child.stdin!.on('error', (err) => {
      this.stdinError = err;
      this.failPending(new RpcError('closed', `stdin of pid ${child.pid} failed: ${err.message}`, { cause: err }));
    });
    const parser = new LfLineParser();
    child.stdout!.on('data', (chunk: Buffer) => {
      for (const line of parser.push(chunk)) this.handleLine(line);
    });
    child.stdout!.on('error', () => undefined);
    child.stderr!.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-4000);
      this.log?.write(chunk);
    });
    child.stderr!.on('error', () => undefined);
    child.on('error', (err) => {
      // spawn failure (ENOENT, EACCES): there will be no `close`
      if (!this._exited) this.finish({ code: -1, signal: null, requested: this.stopping }, new RpcError('spawn', err.message, { cause: err }));
    });
    child.on('close', (code, signal) => {
      if (!this._exited) this.finish({ code, signal, requested: this.stopping });
    });
  }

  private finish(info: ExitInfo, reason?: Error): void {
    this._exited = info;
    this.streaming = false;
    const err = reason ?? new RpcError('closed', `Pi process exited (code ${info.code ?? 'null'}, signal ${info.signal ?? 'none'})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`);
    this.failPending(err);
    for (const w of this.settledWaiters) w.reject(err);
    this.settledWaiters.clear();
    this.log?.end();
    for (const fn of this.exitListeners) {
      try {
        fn(info);
      } catch {
        // a listener must not break teardown
      }
    }
    for (const w of this.exitWaiters) w();
    this.exitWaiters.clear();
  }

  private failPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(line: string): void {
    let rec: RpcRecord;
    try {
      const v = JSON.parse(line) as unknown;
      if (typeof v !== 'object' || v === null || typeof (v as { type?: unknown }).type !== 'string') throw new Error('not a record');
      rec = v as RpcRecord;
    } catch {
      this.badLines++;
      return;
    }
    if (rec.type === 'response') {
      const id = typeof rec.id === 'string' ? rec.id : undefined;
      const p = id ? this.pending.get(id) : undefined;
      if (id && p) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        if (rec.success === false) p.reject(new RpcError('rejected', `${p.command}: ${String(rec.error ?? 'rejected')}`));
        else p.resolve(rec);
      }
      return;
    }
    if (rec.type === 'agent_start') this.streaming = true;
    if (rec.type === 'agent_settled') {
      this.streaming = false;
      const settled: Settled = { aborted: rec.aborted === true };
      for (const w of this.settledWaiters) w.resolve(settled);
      this.settledWaiters.clear();
    }
    if (rec.type === 'extension_ui_request' && typeof rec.method === 'string' && BLOCKING_UI.has(rec.method)) {
      // Nobody is there to answer: cancel, and tell listeners so the Worker can be pointed at sa_report(human_action).
      void this.send({ type: 'extension_ui_response', id: rec.id, cancelled: true }).catch(() => undefined);
      this.emit({ type: 'sa_ui_cancelled', method: rec.method, title: typeof rec.title === 'string' ? rec.title : null, id: rec.id, options: rec.options ?? null });
      return;
    }
    this.emit(rec);
  }

  private emit(rec: RpcRecord): void {
    for (const fn of this.eventListeners) {
      try {
        fn(rec);
      } catch {
        // listeners must not break the protocol loop
      }
    }
  }

  /** Writes one JSONL record. Rejects (never throws asynchronously) when the pipe is gone. */
  send(obj: Record<string, unknown>): Promise<void> {
    const child = this.child;
    if (!child || this._exited) return Promise.reject(new RpcError('closed', 'Pi process is not running'));
    const stdin = child.stdin!;
    if (this.stdinError || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new RpcError('closed', `Pi stdin is closed${this.stdinError ? `: ${this.stdinError.message}` : ''}`, this.stdinError ? { cause: this.stdinError } : undefined));
    }
    const line = `${JSON.stringify(obj)}\n`;
    return new Promise((resolve, reject) => {
      try {
        stdin.write(line, (err) => (err ? reject(new RpcError('closed', `write failed: ${err.message}`, { cause: err })) : resolve()));
      } catch (err) {
        reject(new RpcError('closed', `write failed: ${(err as Error).message}`, { cause: err }));
      }
    });
  }

  /** Sends a command and resolves with its response record (`data` inside). Rejects on `success:false`, timeout or exit. */
  request(command: Record<string, unknown> & { type: string }, timeoutMs: number): Promise<RpcRecord> {
    const id = `sa-${++this.seq}`;
    return new Promise<RpcRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError('timeout', `${command.type}: no response within ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer, command: command.type });
      this.send({ ...command, id }).catch((err: Error) => {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  /**
   * Starts a run. `settled` resolves at `agent_settled` (the real end: retries, compaction and queued messages
   * included) and is `null` when Pi handled the message without a run (`disposition: "handled"`).
   */
  async prompt(
    message: string,
    opts: { streamingBehavior?: 'steer' | 'followUp'; timeoutMs?: number } = {},
  ): Promise<{ disposition: string; settled: Promise<Settled> | null }> {
    let waiter!: { resolve: (s: Settled) => void; reject: (e: Error) => void };
    const settled = new Promise<Settled>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    settled.catch(() => undefined); // the caller may never await it (e.g. a queued follow-up)
    this.settledWaiters.add(waiter);
    try {
      const res = await this.request(
        { type: 'prompt', message, ...(opts.streamingBehavior ? { streamingBehavior: opts.streamingBehavior } : {}) },
        opts.timeoutMs ?? 30_000,
      );
      const disposition = String((res.data as { disposition?: unknown } | undefined)?.disposition ?? 'started');
      if (disposition === 'handled') {
        this.settledWaiters.delete(waiter);
        return { disposition, settled: null };
      }
      return { disposition, settled };
    } catch (err) {
      this.settledWaiters.delete(waiter);
      throw err;
    }
  }

  private waitExit(ms: number): Promise<boolean> {
    if (this._exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters.delete(done);
        resolve(false);
      }, ms);
      timer.unref();
      const done = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.add(done);
    });
  }

  /**
   * abort (if streaming) -> stdin.end() -> grace -> process-tree kill. Reports what really happened: `exited` is
   * only true once the process is verifiably gone; a failed kill is returned, never swallowed.
   */
  async stop(graceMs = 12_000): Promise<StopOutcome> {
    if (!this.child) return { exited: true, forced: false };
    if (this._exited) return { exited: true, forced: false };
    this.stopping = true;
    if (this.streaming) await this.send({ id: 'abort', type: 'abort' }).catch(() => undefined);
    try {
      this.child.stdin!.end();
    } catch {
      // already closed
    }
    if (await this.waitExit(graceMs)) return { exited: true, forced: false };
    const kill = await this.killTree();
    const exited = await this.waitExit(10_000);
    return { exited, forced: true, ...(kill.ok ? {} : { error: kill.error ?? 'kill failed' }) };
  }

  /** Hard stop of the whole process tree (Pi subagents are grandchildren). */
  killTree(): Promise<KillResult> {
    const pid = this.child?.pid;
    if (!pid || this._exited) return Promise.resolve({ ok: true });
    return killProcessTree(pid, this.spec.taskkillPath);
  }
}

export interface StopOutcome {
  exited: boolean;
  /** The graceful path did not work and the process tree was killed. */
  forced: boolean;
  error?: string;
}

export interface KillResult {
  ok: boolean;
  error?: string;
}

/** `taskkill /F /T` on Windows (exit 128 = the process is already gone), SIGKILL elsewhere. Errors are reported. */
export function killProcessTree(pid: number, taskkillPath?: string): Promise<KillResult> {
  if (process.platform === 'win32') {
    const taskkill = taskkillPath ?? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
    return new Promise((resolve) => {
      execFile(taskkill, ['/F', '/T', '/PID', String(pid)], { windowsHide: true }, (err, _stdout, stderr) => {
        if (!err) return resolve({ ok: true });
        const code = (err as { code?: number | string }).code;
        if (code === 128) return resolve({ ok: true }); // no such process
        // taskkill also fails with "could not be terminated ... no running instance" when the process exited by itself
        // an instant earlier: what matters is whether it is gone
        try {
          process.kill(pid, 0);
        } catch {
          return resolve({ ok: true });
        }
        resolve({ ok: false, error: `taskkill ${pid}: ${(stderr || err.message).trim()}` });
      });
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
    return Promise.resolve({ ok: true });
  } catch (err) {
    return Promise.resolve((err as { code?: string }).code === 'ESRCH' ? { ok: true } : { ok: false, error: String(err) });
  }
}
