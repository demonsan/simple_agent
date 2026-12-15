import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceBinding, WorkspaceMode } from "../core/model.js";
import { slugify } from "../core/ids.js";

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
}

export async function detectGitRepoRoot(dirPath: string): Promise<string | undefined> {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) return undefined;
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], resolved);
    const root = stdout.trim();
    return root ? path.resolve(root) : undefined;
  } catch {
    return undefined;
  }
}

export interface PrepareWorkspaceInput {
  agentId: string;
  taskSlug: string;
  sourcePath: string;
  mode: WorkspaceMode;
  baseRef?: string;
}

export interface WorktreeStatus {
  branch?: string;
  headCommit?: string;
  dirtyFiles: string[];
}

export interface DockerSimOptions {
  image: string;
  workspace: WorkspaceBinding;
  command: string;
  cpus?: number;
  memoryLimit?: string;
  extraMounts?: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  env?: Record<string, string>;
}

/**
 * Manages dynamic workspaces (no fixed repo) with strict git worktree isolation
 * and isolated build/tmp directories so parallel agent teams never clobber each other.
 */
export class WorktreeManager {
  private readonly worktreesRoot: string;
  private readonly buildsRoot: string;
  private readonly tmpRoot: string;

  constructor(stateDir: string) {
    this.worktreesRoot = path.join(stateDir, "worktrees");
    this.buildsRoot = path.join(stateDir, "builds");
    this.tmpRoot = path.join(stateDir, "tmp");
  }

  async prepare(input: PrepareWorkspaceInput): Promise<WorkspaceBinding> {
    const resolvedSource = path.resolve(input.sourcePath);
    if (!fs.existsSync(resolvedSource)) {
      throw new Error(`Workspace path does not exist: ${resolvedSource}`);
    }

    const buildDir = path.join(this.buildsRoot, input.agentId);
    const tmpDir = path.join(this.tmpRoot, input.agentId);
    fs.mkdirSync(buildDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const repoRoot = await detectGitRepoRoot(resolvedSource);

    if (input.mode === "shared_ro" || input.mode === "none" || !repoRoot) {
      return {
        sourcePath: resolvedSource,
        repoRoot,
        workingDir: resolvedSource,
        buildDir,
        tmpDir,
        isGitWorktree: false
      };
    }

    // Isolated git worktree
    const repoSlug = slugify(path.basename(repoRoot), 24);
    const shortSlug = slugify(input.taskSlug, 24);
    const branch = `sa/${input.agentId}-${shortSlug}`;
    const worktreePath = path.join(this.worktreesRoot, repoSlug, input.agentId);

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    const baseRef = input.baseRef ?? "HEAD";
    await runGit(["worktree", "add", "-b", branch, worktreePath, baseRef], repoRoot);

    // If caller pointed to a subdirectory inside the git repo, map the agent into the same subdir inside the worktree
    const relSubdir = path.relative(repoRoot, resolvedSource);
    const effectiveWorkingDir = relSubdir ? path.join(worktreePath, relSubdir) : worktreePath;

    return {
      sourcePath: resolvedSource,
      repoRoot,
      workingDir: effectiveWorkingDir,
      branch,
      buildDir,
      tmpDir,
      isGitWorktree: true
    };
  }

  async getStatus(workspace: WorkspaceBinding): Promise<WorktreeStatus> {
    if (!workspace.repoRoot || !fs.existsSync(workspace.workingDir)) {
      return { dirtyFiles: [] };
    }
    try {
      const [{ stdout: statusOut }, { stdout: headOut }, { stdout: branchOut }] = await Promise.all([
        runGit(["status", "--porcelain"], workspace.workingDir),
        runGit(["rev-parse", "--short", "HEAD"], workspace.workingDir),
        runGit(["rev-parse", "--abbrev-ref", "HEAD"], workspace.workingDir)
      ]);
      const dirtyFiles = statusOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return {
        branch: branchOut.trim(),
        headCommit: headOut.trim(),
        dirtyFiles
      };
    } catch {
      return { dirtyFiles: [] };
    }
  }

  async cleanup(workspace: WorkspaceBinding, options?: { removeBranch?: boolean; force?: boolean }): Promise<void> {
    if (workspace.isGitWorktree && workspace.repoRoot) {
      const worktreeRoot = await detectGitRepoRoot(workspace.workingDir);
      if (worktreeRoot && worktreeRoot !== workspace.repoRoot) {
        const args = ["worktree", "remove"];
        if (options?.force) args.push("--force");
        args.push(worktreeRoot);
        try {
          await runGit(args, workspace.repoRoot);
        } catch {
          // Best-effort prune if directory already vanished
          await runGit(["worktree", "prune"], workspace.repoRoot).catch(() => undefined);
        }
      }
      if (options?.removeBranch && workspace.branch) {
        await runGit(["branch", options.force ? "-D" : "-d", workspace.branch], workspace.repoRoot).catch(
          () => undefined
        );
      }
    }
    fs.rmSync(workspace.tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds a reproducible, worktree-isolated `docker run` argument list for CPU-based kernel simulation.
 * Strictly mounts only the agent's own worktree + buildDir + tmpDir so parallel simulations never collide.
 */
export function buildDockerSimArgs(opts: DockerSimOptions): string[] {
  const args: string[] = [
    "run",
    "--rm",
    "-v",
    `${opts.workspace.workingDir}:/workspace`,
    "-v",
    `${opts.workspace.buildDir}:/build`,
    "-v",
    `${opts.workspace.tmpDir}:/tmp/sim`,
    "-w",
    "/workspace",
    "-e",
    "BUILD_DIR=/build",
    "-e",
    "TMPDIR=/tmp/sim"
  ];

  if (opts.cpus && opts.cpus > 0) {
    args.push(`--cpus=${opts.cpus}`);
  }
  if (opts.memoryLimit) {
    args.push(`--memory=${opts.memoryLimit}`);
  }
  for (const m of opts.extraMounts ?? []) {
    const ro = m.readOnly ? ":ro" : "";
    args.push("-v", `${path.resolve(m.hostPath)}:${m.containerPath}${ro}`);
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    args.push("-e", `${k}=${v}`);
  }

  args.push(opts.image, "bash", "-lc", opts.command);
  return args;
}

export async function runDockerSim(
  opts: DockerSimOptions,
  timeoutMs = 10 * 60 * 1000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const args = buildDockerSimArgs(opts);
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? String(err),
      exitCode: typeof e.code === "number" ? e.code : 1
    };
  }
}
