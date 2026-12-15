import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDockerSimArgs, WorktreeManager } from "../src/resources/worktree.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorktreeManager & Docker simulation isolation", () => {
  it("creates isolated git worktrees for parallel agents on any dynamic repo and cleans them up", async () => {
    const repoDir = makeTmpDir("pi-sa-repo-");
    const stateDir = makeTmpDir("pi-sa-state-");

    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, "kernels"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "kernels", "gemm.hip"), "// v1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const manager = new WorktreeManager(stateDir);
    const ws1 = await manager.prepare({
      agentId: "super-aaa1",
      taskSlug: "gemm-opt",
      sourcePath: path.join(repoDir, "kernels"),
      mode: "isolated_worktree"
    });
    const ws2 = await manager.prepare({
      agentId: "super-bbb2",
      taskSlug: "attn-opt",
      sourcePath: repoDir,
      mode: "isolated_worktree"
    });

    expect(ws1.isGitWorktree).toBe(true);
    expect(ws2.isGitWorktree).toBe(true);
    expect(ws1.workingDir).not.toBe(ws2.workingDir);
    expect(ws1.workingDir.endsWith("kernels")).toBe(true);
    expect(ws1.buildDir).not.toBe(ws2.buildDir);
    expect(ws1.branch).not.toBe(ws2.branch);

    // Modifying a file in ws1 does not touch ws2 or original repoDir
    fs.writeFileSync(path.join(ws1.workingDir, "gemm.hip"), "// v2 from ws1\n", "utf8");
    expect(fs.readFileSync(path.join(repoDir, "kernels", "gemm.hip"), "utf8")).toBe("// v1\n");
    expect(fs.readFileSync(path.join(ws2.workingDir, "kernels", "gemm.hip"), "utf8")).toBe("// v1\n");

    const status = await manager.getStatus(ws1);
    expect(status.dirtyFiles.length).toBe(1);

    const dockerArgs = buildDockerSimArgs({
      image: "my-cpu-sim:latest",
      workspace: ws1,
      command: "python3 run_sim.py",
      cpus: 8
    });
    expect(dockerArgs).toContain(`${ws1.workingDir}:/workspace`);
    expect(dockerArgs).toContain(`${ws1.buildDir}:/build`);
    expect(dockerArgs).toContain("--cpus=8");
    expect(dockerArgs).toContain("my-cpu-sim:latest");

    await manager.cleanup(ws1, { removeBranch: true, force: true });
    await manager.cleanup(ws2, { removeBranch: true, force: true });
    expect(fs.existsSync(ws1.workingDir)).toBe(false);
  });
});
