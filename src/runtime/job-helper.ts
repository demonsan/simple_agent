// Windows Job Object containment for git subprocesses (DESIGN.md §8.3 M2, process ownership).
//
// A git command can leave processes behind (a hook, a filter, a credential helper that daemonized), and on Windows a
// process table walk cannot find a grandchild once BOTH git and the intermediate process have exited. A Job Object can:
// membership is inherited by every descendant, and (without BREAKAWAY) nothing can leave it. `sa-job.exe` is a tiny
// helper that runs a command inside a fresh job with KILL_ON_JOB_CLOSE, waits for the command to exit, terminates the
// job and does not return until the job is provably EMPTY. If the helper itself is killed, the kernel kills the job.
//
// The helper is compiled on demand from the C# source below with the compiler that ships with Windows
// (`%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`) into a content-hashed file in the temp directory
// (atomic temp-file + rename, safe for parallel workers). No binary is committed and no dependency is added.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the helper prints on stderr when the job could not be emptied (it then exits with `JOB_LEAK_EXIT`). */
export const JOB_LEAK_MARKER = 'SA-JOB-LEAK';
export const JOB_LEAK_EXIT = 125;

export const JOB_HELPER_SOURCE = String.raw`using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// sa-job <exe> [args...]: runs the command inside a Job Object (KILL_ON_JOB_CLOSE, no breakaway), forwards its
// standard handles, and on its exit terminates the job and waits until no process of the job is left.
static class SaJob
{
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectBasicProcessIdList = 3;
    const int JobObjectExtendedLimitInformation = 9;
    const uint CREATE_SUSPENDED = 0x4;
    const uint INFINITE = 0xFFFFFFFF;
    const int STARTF_USESTDHANDLES = 0x100;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint len);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, uint len, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);

    static int Fail(string what)
    {
        Console.Error.WriteLine("sa-job: " + what + " failed (win32 error " + Marshal.GetLastWin32Error() + ")");
        return 71;
    }

    static string Quote(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
        StringBuilder sb = new StringBuilder("\"");
        int bs = 0;
        foreach (char c in a)
        {
            if (c == '\\') bs++;
            else if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
            else { sb.Append('\\', bs); bs = 0; sb.Append(c); }
        }
        sb.Append('\\', bs * 2);
        sb.Append('"');
        return sb.ToString();
    }

    // NumberOfAssignedProcesses of the job (the first DWORD of JOBOBJECT_BASIC_PROCESS_ID_LIST), -1 when unreadable.
    static int Count(IntPtr job)
    {
        IntPtr buf = Marshal.AllocHGlobal(4096);
        try
        {
            // ERROR_MORE_DATA still fills the counters, which is all that is read
            QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, 4096, IntPtr.Zero);
            return Marshal.ReadInt32(buf, 0);
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    static int Main(string[] args)
    {
        if (args.Length < 1) { Console.Error.WriteLine("usage: sa-job <exe> [args...]"); return 64; }
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return Fail("CreateJobObject");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; // and NO breakaway flag of any kind
        int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr p = Marshal.AllocHGlobal(len);
        Marshal.StructureToPtr(limits, p, false);
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, p, (uint)len)) return Fail("SetInformationJobObject");

        StringBuilder cmd = new StringBuilder();
        for (int i = 0; i < args.Length; i++) { if (i > 0) cmd.Append(' '); cmd.Append(Quote(args[i])); }
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
        PROCESS_INFORMATION pi;
        if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED, IntPtr.Zero, null, ref si, out pi))
            return Fail("CreateProcess " + args[0]);
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            int rc = Fail("AssignProcessToJobObject");
            TerminateProcess(pi.hProcess, 1);
            return rc;
        }
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        WaitForSingleObject(pi.hProcess, INFINITE);
        uint code;
        if (!GetExitCodeProcess(pi.hProcess, out code)) code = 1;

        // the command is done: nothing that it started may outlive it, however many generations down (and even when
        // the command and its intermediate processes exited earlier: membership is by job, not by parent link)
        TerminateJobObject(job, 1);
        int left = -1;
        long deadline = Environment.TickCount + 15000;
        while (Environment.TickCount < deadline)
        {
            left = Count(job);
            if (left == 0) break;
            Thread.Sleep(20);
        }
        if (left != 0)
        {
            Console.Error.WriteLine("SA-JOB-LEAK " + left);
            return 125;
        }
        return unchecked((int)code);
    }
}
`;

export interface JobHelperOptions {
  /** Directory of the compiled helpers (default: `<tmp>/simple-agent-job`). */
  cacheDir?: string;
  /** The C# compiler (default: the .NET Framework 4 one that ships with Windows). */
  cscPath?: string;
  /** Upper bound of the compilation (default 120 s). */
  compileTimeoutMs?: number;
}

export const defaultCscPath = (): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

const cache = new Map<string, Promise<string>>();

/**
 * The path of the compiled helper, compiling it first when no file with this source's hash exists. Concurrent callers
 * (several vitest workers, several daemons) each compile to their own temp name and rename; whoever is first wins and
 * the rest discard theirs. Rejects when the helper cannot be built (no compiler, a read-only temp dir, ...).
 */
export function ensureJobHelper(opts: JobHelperOptions = {}): Promise<string> {
  const dir = opts.cacheDir ?? join(tmpdir(), 'simple-agent-job');
  const csc = opts.cscPath ?? defaultCscPath();
  const hash = createHash('sha256').update(JOB_HELPER_SOURCE).digest('hex').slice(0, 16);
  const final = join(dir, `sa-job-${hash}.exe`);
  const key = `${final}|${csc}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = build(dir, csc, final, hash, opts.compileTimeoutMs ?? 120_000);
    cache.set(key, pending);
    pending.catch(() => cache.delete(key)); // a failure is not remembered: the next call tries again
  }
  return pending;
}

async function build(dir: string, csc: string, final: string, hash: string, timeoutMs: number): Promise<string> {
  if (process.platform !== 'win32') throw new Error('the Job Object helper is Windows-only');
  if (existsSync(final)) return final;
  if (!existsSync(csc)) throw new Error(`the C# compiler was not found at ${csc}`);
  mkdirSync(dir, { recursive: true });
  const tag = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const source = join(dir, `sa-job-${hash}.${tag}.cs`);
  const temp = join(dir, `sa-job-${hash}.${tag}.tmp.exe`);
  writeFileSync(source, JOB_HELPER_SOURCE, 'utf8');
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${temp}`, source], { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) reject(new Error(`compiling the Job Object helper failed: ${(stdout + stderr || err.message).trim().slice(0, 500)}`));
        else resolve();
      });
    });
    try {
      renameSync(temp, final); // atomic; the file appears complete or not at all
    } catch (err) {
      if (!existsSync(final)) throw err; // somebody else renamed first (and may be running it): theirs is identical
    }
    return final;
  } finally {
    rmSync(source, { force: true });
    rmSync(temp, { force: true });
  }
}
