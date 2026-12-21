import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeSlashCommand } from "../src/cli/commands.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import { MemoryGitSync, readMemorySyncConfig } from "../src/memory/git-sync.js";

const tempDirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "memory-git-sync-"));
  tempDirs.push(dir);
  const remote = path.join(dir, "backup.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  return { dir, remote, work: path.join(dir, "memory") };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 }).trimEnd();
}

function put(dir: string, file: string, contents: string) {
  const target = path.join(dir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("MemoryGitSync", () => {
  it("initializes a dedicated worktree even inside a parent repository", async () => {
    const { dir, work, remote } = fixture();
    git(dir, "init", "--quiet");
    const sync = new MemoryGitSync(work);
    expect(await sync.status()).toMatchObject({ ok: true, status: "skipped" });
    expect(existsSync(work)).toBe(false);
    expect(await sync.ensureRepo(remote, "snapshots")).toMatchObject({ ok: true, branch: "snapshots", remoteUrl: remote });
    expect(git(work, "rev-parse", "--show-toplevel")).toBe(work);
    expect(git(work, "symbolic-ref", "--short", "HEAD")).toBe("snapshots");
    expect(git(work, "remote", "get-url", "origin")).toBe(remote);
    expect(git(dir, "ls-files")).toBe("");
    expect(await sync.sync()).toMatchObject({ ok: true, status: "pushed", branch: "snapshots" });
    expect(git(remote, "ls-tree", "--name-only", "snapshots")).toBe(".gitignore");
  });

  it("pushes the first snapshot, makes no empty commits, then pushes edits and deletions", async () => {
    const { work, remote } = fixture();
    put(work, "instructions.md", "first\n");
    put(work, "knowledge/old.md", "old\n");
    const sync = new MemoryGitSync(work, { remoteUrl: remote });
    const first = await sync.sync("First backup");
    expect(first).toMatchObject({ ok: true, status: "pushed", branch: "main", commit: git(remote, "rev-parse", "main") });
    expect(git(work, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
    expect(git(remote, "show", "-s", "--format=%s", "main")).toBe("First backup");
    expect(await sync.sync()).toMatchObject({ ok: true, status: "up_to_date", commit: first.commit });
    put(work, "instructions.md", "second\n");
    rmSync(path.join(work, "knowledge/old.md"));
    expect(await sync.status()).toMatchObject({ status: "skipped", detail: expect.stringContaining("Uncommitted") });
    expect(await sync.sync()).toMatchObject({ status: "pushed", commit: git(remote, "rev-parse", "main") });
    expect(git(remote, "rev-list", "--count", "main")).toBe("2");
    expect(git(remote, "show", "main:instructions.md")).toBe("second");
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).toBe(".gitignore\ninstructions.md");
  });

  it("restores into a fresh worktree, fast-forwards it, and preserves dirty files", async () => {
    const { dir, work, remote } = fixture();
    const writer = new MemoryGitSync(work, { remoteUrl: remote });
    put(work, "knowledge/note.md", "first");
    expect((await writer.sync()).ok).toBe(true);
    const restore = path.join(dir, "restore");
    const reader = new MemoryGitSync(restore);
    expect((await reader.ensureRepo(remote)).ok).toBe(true);
    expect(await reader.pull()).toMatchObject({ ok: true, status: "up_to_date" });
    expect(readFileSync(path.join(restore, "knowledge/note.md"), "utf8")).toBe("first");
    put(work, "knowledge/note.md", "second");
    const next = await writer.sync();
    expect(await reader.pull()).toMatchObject({ ok: true, status: "up_to_date", commit: next.commit });
    expect(readFileSync(path.join(restore, "knowledge/note.md"), "utf8")).toBe("second");
    put(restore, "knowledge/note.md", "local unsaved");
    expect(await reader.pull()).toMatchObject({ ok: false, detail: expect.stringContaining("Local memory has changes") });
    expect(readFileSync(path.join(restore, "knowledge/note.md"), "utf8")).toBe("local unsaved");
  });

  it("rebases independent local edits over remote commits and aborts conflicting rebases", async () => {
    const { dir, work, remote } = fixture();
    const writer = new MemoryGitSync(work, { remoteUrl: remote });
    put(work, "shared.md", "first\n");
    expect((await writer.sync()).ok).toBe(true);
    const other = path.join(dir, "other");
    const reader = new MemoryGitSync(other, { remoteUrl: remote });
    expect((await reader.pull()).ok).toBe(true);
    put(work, "remote.md", "remote only\n");
    expect((await writer.sync()).ok).toBe(true);
    put(other, "local.md", "local only\n");
    expect(await reader.sync()).toMatchObject({ ok: true, status: "pushed" });
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).toContain("local.md\nremote.md");
    expect((await writer.pull()).ok).toBe(true);
    put(work, "shared.md", "remote change\n");
    const updated = await writer.sync();
    expect(updated.ok).toBe(true);
    put(other, "shared.md", "local change\n");
    const failed = await reader.sync();
    expect(failed).toMatchObject({ ok: false, status: "error", detail: expect.stringContaining("rebase failed") });
    expect(git(remote, "rev-parse", "main")).toBe(updated.commit);
    expect(git(other, "rev-parse", "HEAD")).toBe(failed.commit);
    expect(git(other, "status", "--porcelain")).toBe("");
    expect(readFileSync(path.join(other, "shared.md"), "utf8")).toBe("local change\n");
  });

  it("preserves existing remote history on initial sync", async () => {
    const { dir, work, remote } = fixture();
    const upstream = path.join(dir, "upstream");
    git(dir, "clone", "--quiet", remote, upstream);
    put(upstream, "README.md", "# Memory");
    git(upstream, "add", "README.md");
    git(upstream, "commit", "-qm", "Existing remote history");
    git(upstream, "push", "origin", "main");
    const initial = git(remote, "rev-parse", "main");
    put(work, "instructions.md", "memory");
    expect(await new MemoryGitSync(work, { remoteUrl: remote }).sync()).toMatchObject({ ok: true, status: "pushed" });
    expect(git(remote, "rev-parse", "main^")).toBe(initial);
    expect(git(remote, "show", "main:instructions.md")).toBe("memory");
  });

  it("preserves user ignore rules and never stages configured exclusions", async () => {
    const { work, remote } = fixture();
    put(work, ".gitignore", "draft.md\n");
    for (const file of ["debug.tmp", "run.lock", "private.key", "a.pem", ".env.local", "secrets/note", "draft.md", "knowledge/internal.md", "knowledge/share.md"]) {
      put(work, file, "fixture");
    }
    const sync = new MemoryGitSync(work, { remoteUrl: remote, excludePatterns: ["/knowledge/internal.md"] });
    expect((await sync.sync()).ok).toBe(true);
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).toBe(".gitignore\nknowledge/share.md");
    expect(readFileSync(path.join(work, ".gitignore"), "utf8")).toContain("draft.md\n# BEGIN");
    const unsafe = new MemoryGitSync(work, { remoteUrl: remote, excludePatterns: ["!*.key"] });
    expect(await unsafe.sync()).toMatchObject({ ok: false, detail: expect.stringContaining("non-negated") });
    put(work, "knowledge/.gitignore", "!internal.md\n");
    expect(await sync.sync()).toMatchObject({ ok: true, status: "pushed" });
    expect(git(remote, "ls-tree", "-r", "--name-only", "main")).toBe(".gitignore\nknowledge/.gitignore\nknowledge/share.md");
    expect(git(work, "ls-files", "knowledge/internal.md")).toBe("");
  });

  it("blocks excluded files in existing outbound history even after their deletion", async () => {
    const { work, remote } = fixture();
    const sync = new MemoryGitSync(work, { remoteUrl: remote });
    expect((await sync.ensureRepo(remote)).ok).toBe(true);
    put(work, "exposed.pem", "placeholder");
    git(work, "add", "-f", "exposed.pem");
    git(work, "commit", "-qm", "Fixture");
    git(work, "rm", "exposed.pem");
    git(work, "commit", "-qm", "Remove fixture");
    expect(await sync.sync()).toMatchObject({ ok: false, detail: expect.stringContaining("Outgoing history tracks an excluded path") });
    expect(git(remote, "for-each-ref", "refs/heads")).toBe("");
  });

  it("blocks a remote tip that tracks an excluded file and never checks it out", async () => {
    const { dir, work, remote } = fixture();
    const upstream = path.join(dir, "upstream");
    git(dir, "clone", "--quiet", remote, upstream);
    put(upstream, "exposed.pem", "placeholder");
    git(upstream, "add", "exposed.pem");
    git(upstream, "commit", "-qm", "Fixture");
    git(upstream, "push", "origin", "main");
    const sync = new MemoryGitSync(work, { remoteUrl: remote });
    expect(await sync.pull()).toMatchObject({ ok: false, detail: expect.stringContaining("Remote branch tracks an excluded path") });
    expect(existsSync(path.join(work, "exposed.pem"))).toBe(false);
  });

  it("rejects a linked worktree, a symlinked root or ignore file, and a mismatched origin", async () => {
    const { dir, work, remote } = fixture();
    const sync = new MemoryGitSync(work, { remoteUrl: remote });
    expect((await sync.sync()).ok).toBe(true);
    const linked = path.join(dir, "linked");
    git(work, "worktree", "add", "-qb", "linked", linked);
    expect(await new MemoryGitSync(linked).ensureRepo(remote, "linked")).toMatchObject({ ok: false, detail: expect.stringContaining("standalone") });
    const alias = path.join(dir, "alias");
    symlinkSync(work, alias, "dir");
    expect(await new MemoryGitSync(alias).ensureRepo(remote)).toMatchObject({ ok: false, detail: expect.stringContaining("symlinked") });
    const wrong = path.join(dir, "different.git");
    expect(await sync.ensureRepo(wrong)).toMatchObject({ ok: false, detail: expect.stringContaining("origin differs") });
    expect(git(work, "remote", "get-url", "origin")).toBe(remote);
    rmSync(path.join(work, ".gitignore"));
    const external = path.join(dir, "outside.txt");
    put(dir, "outside.txt", "keep");
    symlinkSync(external, path.join(work, ".gitignore"));
    expect(await sync.sync()).toMatchObject({ ok: false, detail: expect.stringContaining("regular file") });
    expect(readFileSync(external, "utf8")).toBe("keep");
  });

  it("returns an offline error without losing the local commit, then retries", async () => {
    const { dir, work } = fixture();
    const unavailable = path.join(dir, "offline.git");
    const sync = new MemoryGitSync(work, { remoteUrl: unavailable });
    put(work, "instructions.md", "keep offline edits");
    const failed = await sync.sync();
    expect(failed).toMatchObject({ ok: false, status: "error", commit: git(work, "rev-parse", "HEAD") });
    expect(await sync.status()).toMatchObject({ ok: false, detail: expect.stringContaining("Last operation: error") });
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", unavailable);
    expect(await sync.sync()).toMatchObject({ ok: true, status: "pushed", commit: failed.commit });
  });

  it("bounds an unresponsive transport", async () => {
    const { work } = fixture();
    const server = createServer((socket) => socket.resume());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP address");
      const sync = new MemoryGitSync(work, { remoteUrl: `https://127.0.0.1:${address.port}/backup.git` }, 800);
      expect(await sync.sync()).toMatchObject({ ok: false, status: "error", detail: "Git ls-remote timed out." });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("loads session config and exposes CLI commands with root-only manual sync", async () => {
    const { dir, remote } = fixture();
    expect(await readMemorySyncConfig(dir)).toBeUndefined();
    put(dir, "config.json", '{"memorySync":{"autoPush":"yes"}}');
    await expect(readMemorySyncConfig(dir)).rejects.toThrow("Invalid config.json");
    const settings = { remoteUrl: remote, autoPush: false, excludePatterns: ["private.md"] };
    put(dir, "config.json", JSON.stringify({ memorySync: settings, untouched: "key" }));
    expect(await readMemorySyncConfig(dir)).toEqual(settings);
    const adapter = { create: async () => { throw new Error("No adapter expected"); } };
    const orch = new SuperAgentOrchestrator({ stateDir: dir, memorySync: settings }, adapter);
    await orch.start();
    try {
      expect(orch.writeMemory(orch.rootAgentId, "knowledge", "new", "note").ok).toBe(true);
      expect((await executeSlashCommand(orch, "/memsync status")).output).toContain("not initialized");
      expect((await executeSlashCommand(orch, "/memory-sync invalid")).output).toContain("Usage:");
      expect(await orch.syncMemory("subagent", "sync")).toMatchObject({ ok: false, detail: "Memory sync is root-only." });
      expect((await executeSlashCommand(orch, "/memory-sync")).output).toContain("pushed");
      expect((await executeSlashCommand(orch, "/memsync pull")).output).toContain("up_to_date");
    } finally {
      await orch.stop();
    }
  });

  it("pushes the Dreamer audit log on successful Dreamer completion", async () => {
    const { dir, remote } = fixture();
    const orch = new SuperAgentOrchestrator({ stateDir: dir, memorySync: { remoteUrl: remote, autoPush: true } }, {
      create: async ({ node }) => ({
        agentId: node.id,
        isStreaming: () => false,
        prompt: async () => ({ assistantText: "ok" }),
        steer: async () => {}, followUp: async () => {}, abort: async () => {}, dispose: () => {}
      })
    });
    await orch.start();
    try {
      const dream = await orch.triggerDream(orch.rootAgentId);
      expect(dream.ok).toBe(true);
      expect(git(remote, "for-each-ref", "refs/heads")).toBe("");
      expect((await orch.report(dream.dreamerAgentId!, "ready", "Done")).ok).toBe(true);
      await vi.waitFor(() => expect(git(remote, "show", "main:dream_log.jsonl")).toContain(dream.dreamerAgentId), { timeout: 3_000 });
      await orch.syncMemory(orch.rootAgentId, "status");
    } finally {
      await orch.stop();
    }
  });

  it("pushes background snapshots after memory writes and deletions", async () => {
    const { dir, remote } = fixture();
    const orch = new SuperAgentOrchestrator({ stateDir: dir, memorySync: { remoteUrl: remote, autoPush: true } },
      { create: async () => { throw new Error("No adapter expected"); } });
    await orch.start();
    try {
      expect(orch.writeMemory(orch.rootAgentId, "knowledge", "first note", "note").ok).toBe(true);
      expect(orch.writeMemory(orch.rootAgentId, "knowledge", "second note", "other").ok).toBe(true);
      await vi.waitFor(() => {
        const paths = git(remote, "ls-tree", "-r", "--name-only", "main");
        expect(paths).toContain("knowledge/note.md");
        expect(paths).toContain("knowledge/other.md");
      }, { timeout: 3_000 });
      expect(orch.deleteMemory(orch.rootAgentId, "knowledge", "note")).toMatchObject({ ok: true, deleted: true });
      await vi.waitFor(() => expect(git(remote, "ls-tree", "-r", "--name-only", "main")).not.toContain("knowledge/note.md"), { timeout: 3_000 });
      await orch.syncMemory(orch.rootAgentId, "status");
    } finally {
      await orch.stop();
    }
  });
});
