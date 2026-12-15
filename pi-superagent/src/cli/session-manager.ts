import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_SESSION_ID = "default";
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const LEGACY_DB = "superagent.sqlite";

export type SessionSelection =
  | { mode: "auto" | "list" }
  | { mode: "open"; id: string }
  | { mode: "new" | "resume"; id?: string };

export interface SessionPaths {
  sessionId: string;
  stateDir: string;
  dbPath: string;
  lockPath: string;
  snapshotPath: string;
  metaPath: string;
}

interface LockOwner {
  pid: number;
  token: string;
  processStart?: string;
}

export interface SessionLease extends SessionPaths, LockOwner {}

interface SessionMetadata {
  sessionId: string;
  updatedAt: string;
  sessionFile?: string;
  rootTurns: number;
  lastPromptPreview?: string;
}

export interface SessionInfo extends SessionMetadata {
  status: "running" | "exited";
  pid?: number;
}

export class SessionBusyError extends Error {
  constructor(readonly sessionId: string, readonly pid: number) {
    super(`Session '${sessionId}' is already running (PID ${pid}).`);
  }
}

export function assertSessionId(id: string): void {
  if (!SESSION_ID.test(id)) {
    throw new Error(`Invalid session ID '${id}'. Use 1–64 letters, digits, hyphens or underscores, starting with a letter or digit.`);
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

function tryReadJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function writeSessionJson(file: string, data: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function isLivePid(pid: number | undefined): pid is number {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    if (errorCode(error) === "EPERM") return true;
    throw error;
  }
}

function linuxProcess(pid: number): { state: string; start: string } | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The process name is parenthesized and can itself contain spaces or parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], start: fields[19] };
  } catch {
    return undefined;
  }
}

// On Linux, a pre-upgrade CLI owns no session.lock. Recognize its open legacy DB
// through procfs without opening that DB, changing its files or signalling that process.
function findLegacyPid(dbPath: string): number | undefined {
  if (process.platform !== "linux" || !fs.existsSync(dbPath)) return undefined;
  const db = fs.realpathSync(dbPath);
  for (const entry of fs.readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) continue;
    const proc = `/proc/${pid}`;
    try {
      const argv = fs.readFileSync(`${proc}/cmdline`, "utf8").split("\0");
      if (!argv.some((arg) => arg.endsWith("/src/cli/index.ts"))) continue;
      for (const fd of fs.readdirSync(`${proc}/fd`)) {
        try {
          if (fs.readlinkSync(`${proc}/fd/${fd}`) === db && isLivePid(pid)) return pid;
        } catch { /* File descriptor closed while scanning. */ }
      }
    } catch { /* The process exited or belongs to another user. */ }
  }
  return undefined;
}

function rootHistory(sessionFile?: string): Pick<SessionMetadata, "rootTurns" | "lastPromptPreview"> {
  const history: Pick<SessionMetadata, "rootTurns" | "lastPromptPreview"> = { rootTurns: 0 };
  if (!sessionFile || !fs.existsSync(sessionFile)) return history;
  for (const line of fs.readFileSync(sessionFile, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      const message = entry?.type === "message" ? entry.message : undefined;
      if (message?.role !== "user") continue;
      history.rootTurns++;
      const content = typeof message.content === "string" ? message.content
        : Array.isArray(message.content) ? message.content
          .filter((block: { type?: string } | null) => block?.type === "text")
          .map((block: { text?: string }) => block.text ?? "").join(" ") : "";
      history.lastPromptPreview = content.replace(/[\s\x00-\x1f\x7f-\x9f]/g, " ").replace(/ +/g, " ").trim().slice(0, 80);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // An interrupted write can leave a partial final JSONL record.
    }
  }
  return history;
}

export class SessionManager {
  readonly baseDir: string;
  readonly instancesDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
    this.instancesDir = path.join(this.baseDir, "instances");
  }

  paths(id: string): SessionPaths {
    assertSessionId(id);
    const isDefault = id === DEFAULT_SESSION_ID;
    const stateDir = isDefault ? this.baseDir : path.join(this.instancesDir, id);
    return {
      sessionId: id,
      stateDir,
      dbPath: path.join(stateDir, isDefault ? LEGACY_DB : "state.db"),
      lockPath: path.join(stateDir, "session.lock"),
      snapshotPath: path.join(stateDir, "reload-state.json"),
      metaPath: path.join(stateDir, "meta.json")
    };
  }

  exists(id: string): boolean {
    const { stateDir, dbPath, metaPath, lockPath, snapshotPath } = this.paths(id);
    if (id === DEFAULT_SESSION_ID) {
      return [dbPath, metaPath, lockPath, snapshotPath, path.join(stateDir, "sessions", "root")].some((p) => fs.existsSync(p));
    }
    this.checkInstancesDir();
    const entry = fs.lstatSync(stateDir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error(`Session '${id}' does not have an independent directory.`);
    return Boolean(entry);
  }

  private checkInstancesDir(): void {
    const entry = fs.lstatSync(this.instancesDir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error("The instances directory must be a real directory.");
  }

  private runningPid(paths: SessionPaths): number | undefined {
    const owner = tryReadJson<LockOwner | number>(paths.lockPath);
    const pid = typeof owner === "number" ? owner : owner?.pid;
    if (isLivePid(pid)) {
      const info = linuxProcess(pid);
      const start = typeof owner === "object" ? owner?.processStart : undefined;
      if (info?.state !== "Z" && (!start || !info || start === info.start)) return pid;
    }
    return paths.sessionId === DEFAULT_SESSION_ID ? findLegacyPid(paths.dbPath) : undefined;
  }

  // Serialize check/reclaim/release. A filesystem compare followed by unlink is
  // not atomic and can delete a new owner's lock under concurrent stale recovery.
  // SQLite releases this short transaction automatically if its process dies.
  private withGuard<T>(paths: SessionPaths, action: () => T): T {
    const db = new DatabaseSync(path.join(paths.stateDir, ".lock-guard.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
      const result = action();
      db.exec("COMMIT;");
      return result;
    } finally {
      db.close();
    }
  }

  acquire(id: string, mode: "open" | "new" | "resume" = "open", token?: string): SessionLease {
    const paths = this.paths(id);
    const existing = this.exists(id);
    if (mode === "resume" && !existing) throw new Error(`Session '${id}' does not exist. Use --list-sessions to see available sessions.`);
    if (mode === "new" && id === DEFAULT_SESSION_ID) throw new Error("'default' is reserved for the legacy session.");
    fs.mkdirSync(id === DEFAULT_SESSION_ID ? this.baseDir : this.instancesDir, { mode: 0o700, recursive: true });
    if (id !== DEFAULT_SESSION_ID) {
      try {
        fs.mkdirSync(paths.stateDir, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        if (mode === "new") throw new Error(`Session '${id}' already exists. Choose a fresh name or use --resume ${id}.`);
        this.exists(id);
      }
    }
    return this.withGuard(paths, () => {
      if (token !== undefined) {
        const owner = tryReadJson<LockOwner>(paths.lockPath);
        if (owner?.pid !== process.pid || owner.token !== token) throw new Error(`Invalid reload handoff for session '${id}'.`);
        return { ...paths, ...owner };
      }
      const pid = this.runningPid(paths);
      if (pid !== undefined) throw new SessionBusyError(id, pid);
      const owner: LockOwner = { pid: process.pid, token: randomUUID(), processStart: linuxProcess(process.pid)?.start };
      writeSessionJson(paths.lockPath, owner);
      return { ...paths, ...owner };
    });
  }

  release(lease: SessionLease): void {
    this.withGuard(lease, () => {
      const owner = tryReadJson<LockOwner>(lease.lockPath);
      if (owner?.pid === lease.pid && owner.token === lease.token) fs.rmSync(lease.lockPath, { force: true });
    });
  }

  select(selection: SessionSelection, token?: string): SessionLease | undefined {
    const fresh = () => `sess-${Date.now()}-${randomBytes(5).toString("hex")}`;
    switch (selection.mode) {
      case "auto":
        try {
          return this.acquire(DEFAULT_SESSION_ID);
        } catch (error) {
          if (!(error instanceof SessionBusyError)) throw error;
          return this.acquire(fresh(), "new");
        }
      case "list": return undefined;
      case "new": return this.acquire(selection.id ?? fresh(), "new");
      case "open": return this.acquire(selection.id);
      case "resume": {
        const id = selection.id ?? this.list().find((session) => session.status === "exited")?.sessionId;
        return id === undefined ? undefined : this.acquire(id, "resume", token);
      }
    }
  }

  saveMetadata(paths: SessionPaths, sessionFile?: string): void {
    const previous = tryReadJson<SessionMetadata>(paths.metaPath);
    const file = sessionFile ?? previous?.sessionFile;
    const metadata: SessionMetadata = {
      sessionId: paths.sessionId,
      updatedAt: new Date().toISOString(),
      sessionFile: file,
      ...rootHistory(file)
    };
    writeSessionJson(paths.metaPath, metadata);
  }

  list(): SessionInfo[] {
    const ids = this.exists(DEFAULT_SESSION_ID) ? [DEFAULT_SESSION_ID] : [];
    this.checkInstancesDir();
    if (fs.existsSync(this.instancesDir)) {
      ids.push(...fs.readdirSync(this.instancesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name) && entry.name !== DEFAULT_SESSION_ID)
        .map((entry) => entry.name));
    }
    return ids.map((id): SessionInfo => {
      const paths = this.paths(id);
      const pid = this.runningPid(paths);
      let meta = tryReadJson<SessionMetadata>(paths.metaPath);
      if (typeof meta?.updatedAt !== "string" || typeof meta.rootTurns !== "number") {
        const dir = path.join(paths.stateDir, "sessions", "root");
        const rootFiles = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
          .map((entry) => {
            const file = path.join(dir, entry.name);
            return { file, mtime: fs.statSync(file).mtimeMs };
          }).sort((a, b) => b.mtime - a.mtime) : [];
        const latest = rootFiles[0];
        const updated = latest?.mtime ?? fs.statSync(fs.existsSync(paths.dbPath) ? paths.dbPath : paths.stateDir).mtimeMs;
        meta = { sessionId: id, updatedAt: new Date(updated).toISOString(), sessionFile: latest?.file, ...rootHistory(latest?.file) };
      }
      return { ...meta, sessionId: id, status: pid === undefined ? "exited" : "running", pid };
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.sessionId.localeCompare(b.sessionId));
  }
}

export function formatSessions(sessions: SessionInfo[], current?: string): string {
  if (!sessions.length) return "No sessions found.";
  const rows = [["SESSION ID", "STATUS", "PID", "UPDATED (UTC)", "ROOT TURNS", "LAST PROMPT"]];
  for (const session of sessions) {
    rows.push([
      `${session.sessionId}${session.sessionId === current ? " *" : ""}`,
      session.status,
      session.pid?.toString() ?? "-",
      session.updatedAt,
      String(session.rootTurns),
      session.lastPromptPreview || "-"
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => i === row.length - 1 ? cell : cell.padEnd(widths[i])).join("  ")).join("\n");
}
