// A snapshot of the OS process table, used to see a Worker's descendants: Pi subagents run as child processes
// of the Worker and keep running after the (non-blocking) `subagent_start` tool call has returned, so tool-call
// bookkeeping alone cannot tell whether a Worker is idle. The table is the ground truth.
import { execFile } from 'node:child_process';

export interface ProcInfo {
  pid: number;
  ppid: number;
  commandLine: string;
  /** Creation time (ms epoch) where the OS table has it (Windows): lets a caller tell a real child from a reused parent pid. */
  startedAt?: number;
}

export type ProcessTable = () => Promise<ProcInfo[]>;

const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/** The real process table. Rejects when it cannot be read: the caller must treat that as "unknown". */
export const systemProcessTable: ProcessTable = async () => {
  if (process.platform === 'win32') {
    const script =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,' +
      "@{n='Created';e={ if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null } }} | ConvertTo-Json -Compress";
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const parsed = JSON.parse(out.replace(/^\uFEFF/, '')) as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ ProcessId: number; ParentProcessId: number; CommandLine: string | null; Created?: number | null }>;
    return rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, commandLine: r.CommandLine ?? '', ...(typeof r.Created === 'number' ? { startedAt: r.Created } : {}) }));
  }
  const out = await run('ps', ['-eo', 'pid=,ppid=,args=']);
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), commandLine: m[3]! }));
};

/** Every process below `rootPid` (children, grandchildren, ...), by parent links. A dead parent's orphans are not reachable. */
export function descendantsOf(rootPid: number, table: readonly ProcInfo[]): ProcInfo[] {
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of table) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p]);
  const out: ProcInfo[] = [];
  const seen = new Set<number>([rootPid]);
  const walk = (pid: number): void => {
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      walk(child.pid);
    }
  };
  walk(rootPid);
  return out;
}

/** A Pi process below a Worker: a subagent (`--subagent`) or any pi-coding-agent CLI. Other children (MCP servers, shells) are not. */
export const isPiProcess = (p: ProcInfo): boolean => /(^|\s|["'])--subagent(\s|=|$)|pi-coding-agent[\\/].*cli\.js/i.test(p.commandLine);

export interface CachedTable extends ProcessTable {
  /**
   * A read that STARTED at or after `since` (ms epoch): a query already in flight or cached from that moment on is
   * shared (a shutdown stopping many children reads the table once, not once per child), an older one is not.
   */
  since(since: number): Promise<ProcInfo[]>;
  /** A read that starts now. */
  fresh: ProcessTable;
}

/** Caches the table briefly, so one eviction round does not spawn the table query once per candidate. */
export function cachedTable(table: ProcessTable, ttlMs: number): CachedTable {
  let at = 0;
  let value: Promise<ProcInfo[]> | null = null;
  const start = (): Promise<ProcInfo[]> => {
    at = Date.now();
    const p = table();
    value = p;
    p.catch(() => {
      if (value === p) value = null;
    });
    return p;
  };
  const fn = (() => (value && Date.now() - at <= ttlMs ? value : start())) as CachedTable;
  fn.since = (since) => (value && at >= since ? value : start());
  fn.fresh = () => start();
  return fn;
}
