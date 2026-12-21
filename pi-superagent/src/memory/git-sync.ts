import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface MemorySyncConfig {
  remoteUrl?: string;
  branch?: string;
  autoPush?: boolean;
  excludePatterns?: string[];
}

export type MemorySyncAction = "sync" | "pull" | "status";
export interface MemorySyncResult {
  ok: boolean;
  status: "pushed" | "up_to_date" | "skipped" | "error";
  commit?: string;
  remoteUrl: string;
  branch: string;
  detail?: string;
}

const DEFAULT_EXCLUDES = ["*.tmp", "*.lock", "*.key", "*.pem", ".env*", "secrets*"];
const IGNORE_START = "# BEGIN pi-superagent memory sync";
const IGNORE_END = "# END pi-superagent memory sync";
const MAX_OUTPUT = 4 * 1024 * 1024;

function nulPaths(buffer: Buffer): Buffer[] {
  const paths: Buffer[] = [];
  for (let start = 0, end = buffer.indexOf(0); end >= 0; start = end + 1, end = buffer.indexOf(0, start)) {
    paths.push(buffer.subarray(start, end + 1));
  }
  return paths;
}

async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Read config for the selected session only. Missing config leaves sync disabled. */
export async function readMemorySyncConfig(stateDir: string): Promise<MemorySyncConfig | undefined> {
  let raw: string;
  try {
    raw = await readFile(path.join(stateDir, "config.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read config.json.");
  }
  try {
    const config: unknown = JSON.parse(raw);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
    if (!("memorySync" in config)) return undefined;
    const sync = config.memorySync as MemorySyncConfig;
    if (!sync || typeof sync !== "object" || Array.isArray(sync) ||
        (sync.remoteUrl !== undefined && typeof sync.remoteUrl !== "string") ||
        (sync.branch !== undefined && typeof sync.branch !== "string") ||
        (sync.autoPush !== undefined && typeof sync.autoPush !== "boolean") ||
        (sync.excludePatterns !== undefined && (!Array.isArray(sync.excludePatterns) ||
          sync.excludePatterns.some((pattern) => typeof pattern !== "string")))) throw new Error();
    return sync;
  } catch {
    throw new Error("Invalid config.json or memorySync settings.");
  }
}

class SyncError extends Error {}

/** Owns a standalone repository. All operations on an instance are serialized. */
export class MemoryGitSync {
  private readonly memoryDir: string;
  private readonly gitDir: string;
  private readonly patterns: string[];
  private settings: { remoteUrl: string; branch: string };
  private tail: Promise<unknown> = Promise.resolve();
  private background?: Promise<void>;
  private dirty = false;
  private lastResult?: MemorySyncResult;

  constructor(memoryDir: string, config: MemorySyncConfig = {}, private readonly timeoutMs = 15_000) {
    this.memoryDir = path.resolve(memoryDir);
    this.gitDir = path.join(this.memoryDir, ".git");
    this.settings = { remoteUrl: config.remoteUrl ?? "", branch: config.branch ?? "main" };
    this.patterns = [...new Set([...DEFAULT_EXCLUDES, ...(config.excludePatterns ?? [])])];
  }

  ensureRepo(remoteUrl: string, branch = "main"): Promise<MemorySyncResult> {
    return this.enqueue(async () => {
      const previous = this.settings;
      this.settings = { remoteUrl, branch };
      try {
        await this.prepare();
        return this.result("up_to_date", "Memory repository is configured.", await this.head());
      } catch (error) {
        const failure = this.failure(error);
        this.settings = previous;
        return failure;
      }
    });
  }

  sync(message = "Update memory backup"): Promise<MemorySyncResult> {
    return this.enqueue(() => this.run("sync", message));
  }

  pull(): Promise<MemorySyncResult> {
    return this.enqueue(() => this.run("pull"));
  }

  status(): Promise<MemorySyncResult> {
    return this.enqueue(async () => {
      if (!this.settings.remoteUrl) return this.result("skipped", "No memory sync remote is configured.");
      const repo = await this.checkRoot();
      if (!repo) return this.result("skipped", "Memory repository is not initialized.");
      const pending = await this.changed();
      const last = this.lastResult;
      const summary = pending ? "Uncommitted memory changes." : "Memory worktree is clean.";
      return this.result(last?.ok === false ? "error" : pending ? "skipped" : "up_to_date",
        `${summary} ${last ? `Last operation: ${last.status}. ${last.detail ?? ""}` : "Remote status was not checked."}`.trim(), await this.head());
    });
  }

  /** Coalesce bursts and run again if a write lands during an in-flight sync. */
  scheduleSync(): void {
    if (!this.settings.remoteUrl) return;
    this.dirty = true;
    if (this.background) return;
    this.background = Promise.resolve().then(async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          await this.sync();
        }
      } finally {
        this.background = undefined;
      }
    });
  }

  private enqueue(operation: () => Promise<MemorySyncResult>): Promise<MemorySyncResult> {
    const task = this.tail.then(operation).catch((error: unknown) => this.failure(error));
    this.tail = task;
    return task;
  }

  private result(status: MemorySyncResult["status"], detail?: string, commit?: string): MemorySyncResult {
    // Never echo credentials in URL userinfo or query parameters into tool results or logs.
    const configured = this.settings.remoteUrl;
    const remoteUrl = configured.includes("://") ? configured.replace(/^(\w+:\/\/)(?:[^/@]*@)/, "$1").replace(/[?#].*$/, "") : configured;
    return { ok: status !== "error", status, remoteUrl, branch: this.settings.branch, commit, detail };
  }

  private failure(error: unknown, commit?: string): MemorySyncResult {
    return this.result("error", error instanceof SyncError ? error.message : "Memory repository operation failed.", commit);
  }

  private async run(action: "sync" | "pull", message?: string): Promise<MemorySyncResult> {
    if (!this.settings.remoteUrl) return this.result("skipped", "No memory sync remote is configured.");
    let commit: string | undefined;
    try {
      await this.prepare(action === "sync");
      commit = await this.head();
      await this.checkIndex();
      const ref = `refs/heads/${this.settings.branch}`;
      const ignorePath = path.join(this.memoryDir, ".gitignore");
      let generatedIgnore: string | undefined;
      if (action === "sync") {
        if (commit) await this.checkTree(commit, "Local commit");
        await this.stageChanges();
        await this.checkIndex();
        if ((await this.git(["diff", "--cached", "--quiet", "--exit-code"], [0, 1])).code === 1) {
          await this.git(["commit", "-m", message!]);
          commit = await this.head();
        }
      } else if (await this.changed()) {
        // An untouched, locally generated ignore file is safe to replace on an unborn branch.
        if (!commit && (await statIfPresent(ignorePath))?.isFile()) {
          const contents = await readFile(ignorePath, "utf8");
          if (contents === this.ignoreBlock().join("\n") + "\n") generatedIgnore = contents;
        }
        if (!generatedIgnore || await this.changed([".", ":(exclude).gitignore"])) {
          throw new SyncError("Local memory has changes. Sync or set them aside before pulling.");
        }
      }

      const exists = (await this.git(["ls-remote", "--exit-code", "--refs", "origin", ref], [0, 2])).code === 0;
      let remoteHead: string | undefined;
      if (exists) {
        await this.git(["fetch", "--no-tags", "origin", ref]);
        remoteHead = (await this.git(["rev-parse", "--verify", "FETCH_HEAD"])).stdout.trim();
        await this.checkTree(remoteHead, "Remote branch");
        if (commit !== remoteHead) {
          if (action === "pull") {
            if (generatedIgnore) await rm(ignorePath);
            try {
              await this.git(["merge", "--ff-only", "--no-overwrite-ignore", remoteHead]);
            } catch (error) {
              if (generatedIgnore && !await statIfPresent(ignorePath)) {
                await writeFile(ignorePath, generatedIgnore, { mode: 0o600, flag: "wx" });
              }
              throw error;
            }
          } else {
            const related = (await this.git(["merge-base", "HEAD", remoteHead], [0, 1])).code === 0;
            try {
              await this.git(related ? ["rebase", remoteHead] : ["rebase", "--root", "--onto", remoteHead]);
            } catch (error) {
              if (await this.rebaseInProgress()) await this.git(["rebase", "--abort"]);
              throw error;
            }
          }
          commit = await this.head();
        }
        if (action === "pull") {
          await this.writeIgnore();
          return this.lastResult = this.result("up_to_date", "Local memory includes the remote branch.", commit);
        }
        if (commit === remoteHead) return this.lastResult = this.result("up_to_date", "No commits to push.", commit);
      } else if (action === "pull") {
        return this.lastResult = this.result("skipped", "Remote branch does not exist.", commit);
      }
      await this.checkIndex();
      const outgoing = (await this.git(["rev-list", "HEAD", ...(remoteHead ? ["--not", remoteHead] : [])])).stdout.trim();
      for (const revision of outgoing.split("\n").filter(Boolean)) await this.checkTree(revision, "Outgoing history");
      await this.git(["push", "--set-upstream", "--no-force", "origin", `${ref}:${ref}`]);
      return this.lastResult = this.result("pushed", "Memory backup pushed.", commit);
    } catch (error) {
      return this.lastResult = this.failure(error, commit);
    }
  }

  private async checkRoot(): Promise<boolean> {
    const root = await statIfPresent(this.memoryDir);
    if (!root) return false;
    if (!root.isDirectory() || await realpath(this.memoryDir) !== this.memoryDir) {
      throw new SyncError("Memory sync requires a real directory without symlinked path components.");
    }
    const gitDir = await statIfPresent(this.gitDir);
    if (!gitDir) {
      if (await statIfPresent(path.join(this.memoryDir, "HEAD")) && await statIfPresent(path.join(this.memoryDir, "objects"))) {
        throw new SyncError("Memory sync cannot use a bare repository as its worktree.");
      }
      return false;
    }
    if (!gitDir.isDirectory() || await statIfPresent(path.join(this.gitDir, "commondir"))) {
      throw new SyncError("Memory sync requires a standalone .git directory.");
    }
    for (const name of ["HEAD", "config", "index", "objects", "refs", "info", "objects/info/alternates"]) {
      if ((await statIfPresent(path.join(this.gitDir, name)))?.isSymbolicLink()) {
        throw new SyncError("Memory repository metadata must not be symlinked.");
      }
    }
    return true;
  }

  private async prepare(updateIgnore = true): Promise<void> {
    const { remoteUrl, branch } = this.settings;
    if (!remoteUrl.trim() || remoteUrl.startsWith("-") || /[\x00-\x1f\x7f]/.test(remoteUrl) ||
        (!/^(https|ssh|file):\/\//.test(remoteUrl) && /::|:\/\//.test(remoteUrl))) {
      throw new SyncError("Configure an SSH, HTTPS or local Git remote.");
    }
    if (!branch || branch.startsWith("-") || (await this.git(["check-ref-format", `refs/heads/${branch}`], [0, 1], false)).code !== 0) {
      throw new SyncError("Invalid memory sync branch.");
    }
    if (this.patterns.some((pattern) => !pattern.trim() || /^[!#]/.test(pattern) || /[\x00-\x1f\x7f]/.test(pattern))) {
      throw new SyncError("Memory exclusions must be single, non-negated Git ignore patterns.");
    }
    if (!await this.checkRoot()) {
      await mkdir(this.memoryDir, { recursive: true, mode: 0o700 });
      await this.checkRoot();
      await this.git(["init", "--template=", "--initial-branch", branch]);
      await this.checkRoot();
    }
    if ((await this.git(["rev-parse", "--is-inside-work-tree"])).stdout.trim() !== "true" ||
        (await this.git(["symbolic-ref", "HEAD"])).stdout.trim() !== `refs/heads/${branch}`) {
      throw new SyncError("Memory repository must be checked out on the configured branch.");
    }
    if (await this.rebaseInProgress() || await statIfPresent(path.join(this.gitDir, "MERGE_HEAD")) ||
        await statIfPresent(path.join(this.gitDir, "CHERRY_PICK_HEAD")) || await statIfPresent(path.join(this.gitDir, "sequencer"))) {
      throw new SyncError("Complete or abort the in-progress Git operation before syncing memory.");
    }
    const remotes = (await this.git(["remote"])).stdout.split(/\r?\n/);
    if (!remotes.includes("origin")) await this.git(["remote", "add", "--", "origin", remoteUrl]);
    for (const flags of [["--all"], ["--push", "--all"]]) {
      const urls = (await this.git(["remote", "get-url", ...flags, "origin"])).stdout.trimEnd();
      if (urls !== remoteUrl) throw new SyncError("Repository origin differs from the configured memory remote.");
    }
    if (updateIgnore) await this.writeIgnore();
  }

  private ignoreBlock(): string[] {
    return [IGNORE_START, ...this.patterns, IGNORE_END];
  }

  private async writeIgnore(): Promise<void> {
    const ignorePath = path.join(this.memoryDir, ".gitignore");
    const stat = await statIfPresent(ignorePath);
    if (stat && (!stat.isFile() || stat.nlink > 1)) throw new SyncError("Memory .gitignore must be a regular file.");
    const previous = stat ? await readFile(ignorePath, "utf8") : "";
    const lines = previous.split(/\r?\n/);
    const start = lines.indexOf(IGNORE_START);
    const end = lines.indexOf(IGNORE_END);
    if ((start !== -1 || end !== -1) && (start < 0 || end <= start ||
        lines.lastIndexOf(IGNORE_START) !== start || lines.lastIndexOf(IGNORE_END) !== end)) {
      throw new SyncError("Memory .gitignore has an invalid managed block.");
    }
    if (start >= 0) lines.splice(start, end - start + 1);
    if (lines.at(-1) === "") lines.pop();
    const next = [...lines, ...this.ignoreBlock(), ""].join("\n");
    if (next !== previous) await writeFile(ignorePath, next, { mode: 0o600 });
  }

  private excludeArgs(): string[] {
    return this.patterns.map((pattern) => `--exclude=${pattern}`);
  }

  private async stageChanges(): Promise<void> {
    // Apply mandatory exclusions separately so a nested .gitignore cannot override them.
    const ignored = await this.git(["ls-files", "-z", "--others", "--ignored", ...this.excludeArgs()]);
    const blocked = new Set(nulPaths(ignored.raw).map((file) => file.toString("base64")));
    const candidates = await this.git(["ls-files", "-z", "--others", "--exclude-standard"]);
    const allowed = nulPaths(candidates.raw).filter((file) => !blocked.has(file.toString("base64")));
    await this.git(["add", "--update", "--", "."]);
    if (allowed.length) {
      await this.git(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], [0], true, undefined, Buffer.concat(allowed));
    }
    await this.git(["add", "--force", "--", ".gitignore"]);
  }

  private async checkIndex(): Promise<void> {
    const excluded = await this.git(["ls-files", "-z", "--cached", "--ignored", ...this.excludeArgs()]);
    if (excluded.stdout) throw new SyncError("An excluded path is tracked or staged. Review the index and history before syncing.");
    await this.checkModes(await this.git(["ls-files", "--stage", "-z"]));
  }

  private async checkTree(commit: string, source: string): Promise<void> {
    await this.checkModes(await this.git(["ls-tree", "-r", "-z", commit]));
    // Use a disposable index beside the real one so rejected paths never reach the worktree.
    const index = `${this.gitDir}/memory-sync-index-${process.pid}-${crypto.randomUUID()}`;
    try {
      await this.git(["read-tree", commit], [0], true, index);
      const excluded = await this.git(["ls-files", "-z", "--cached", "--ignored", ...this.excludeArgs()], [0], true, index);
      if (excluded.stdout) throw new SyncError(`${source} tracks an excluded path. Review the repository before syncing.`);
    } finally {
      await rm(index, { force: true });
      await rm(`${index}.lock`, { force: true });
    }
  }

  private async checkModes({ stdout }: { stdout: string }): Promise<void> {
    if (stdout.split("\0").some((entry) => /^(120000|160000) /.test(entry))) {
      throw new SyncError("Memory sync does not include symlinks or nested repositories.");
    }
  }

  private async changed(paths: string[] = []): Promise<boolean> {
    return !!(await this.git(["status", "--porcelain=v1", "--untracked-files=all", "--", ...paths])).stdout;
  }

  private async head(): Promise<string | undefined> {
    return (await this.git(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1])).stdout.trim() || undefined;
  }

  private async rebaseInProgress(): Promise<boolean> {
    return !!(await statIfPresent(path.join(this.gitDir, "rebase-merge")) ||
      await statIfPresent(path.join(this.gitDir, "rebase-apply")));
  }

  private git(args: string[], accepted = [0], inRepo = true, index?: string, input?: Buffer): Promise<{ stdout: string; raw: Buffer; code: number }> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_NO_REPLACE_OBJECTS: "1",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
      GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true"
    });
    if (index) env.GIT_INDEX_FILE = index;
    const grouped = process.platform !== "win32";
    const argv = ["--no-optional-locks", ...(input ? ["--literal-pathspecs"] : []), "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "commit.gpgSign=false", "-c", "push.gpgSign=false", "-c", "gc.auto=0", "-c", "protocol.allow=never",
      "-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false",
      "-c", "protocol.file.allow=always", "-c", "protocol.ssh.allow=always", "-c", "protocol.https.allow=always",
      "-c", "user.name=Memory Backup", "-c", "user.email=memory-backup@localhost",
      ...(inRepo ? [`--git-dir=${this.gitDir}`, `--work-tree=${this.memoryDir}`] : []), ...args];
    return new Promise((resolve, reject) => {
      const child = spawn("git", argv, { cwd: inRepo ? this.memoryDir : undefined, env, detached: grouped, stdio: [input ? "pipe" : "ignore", "pipe", "ignore"] });
      if (input) {
        child.stdin?.on("error", () => { /* Git's exit status reports a failed read. */ });
        child.stdin?.end(input);
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      const command = args[0];
      let failure: SyncError | undefined;
      const stop = (detail: string) => {
        failure ??= new SyncError(detail);
        try {
          if (child.pid && grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch { /* The Git process already exited. */ }
      };
      const timer = setTimeout(() => stop(`Git ${command} timed out.`), this.timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) stop(`Git ${command} exceeded the output limit.`);
        else chunks.push(chunk);
      });
      child.once("error", () => { failure ??= new SyncError("Could not run Git."); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code !== null && accepted.includes(code)) {
          const raw = Buffer.concat(chunks);
          resolve({ stdout: raw.toString("utf8"), raw, code });
        } else reject(new SyncError(`Git ${command} failed${code === null ? "." : ` with exit code ${code}.`}`));
      });
    });
  }
}
