import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager as PiSessionManager } from "@earendil-works/pi-coding-agent";
import { SuperAgentAutocompleteProvider } from "../src/cli/autocomplete.js";
import { executeSlashCommand } from "../src/cli/commands.js";
import { restoreSessionSnapshot, saveReloadSnapshot, type TuiReloadSnapshot } from "../src/cli/reload-state.js";
import { SessionBusyError, SessionManager, formatSessions } from "../src/cli/session-manager.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import { SuperAgentStore } from "../src/store/sqlite.js";

const repo = path.resolve(import.meta.dirname, "..");
const fixture = path.join(repo, "tests", "fixtures", "session-cli.ts");
const children = new Set<ChildProcessWithoutNullStreams>();
const tmpDirs: string[] = [];
const waitTimeout = { timeout: 12_000, interval: 25 };

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sa-multi-"));
  tmpDirs.push(dir);
  return dir;
}

function launch(base: string, args: string[], executable = process.execPath) {
  const child = spawn(executable, args, {
    cwd: repo,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(base, "pi-config") },
    stdio: ["pipe", "pipe", "pipe"]
  });
  children.add(child);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stdin.on("error", () => undefined);
  const done = new Promise<number | null>((resolveResult, reject) => {
    child.once("error", reject);
    child.once("close", (code) => { children.delete(child); resolveResult(code); });
  });
  const text = () => stripVTControlCharacters(output);
  return {
    child, done, text,
    write: (line: string, eol = "\n") => child.stdin.write(`${line}${eol}`),
    wait: async (expected: string | RegExp) => {
      await vi.waitFor(() => {
        if (typeof expected === "string") expect(text()).toContain(expected);
        else expect(text()).toMatch(expected);
      }, waitTimeout);
      return text();
    }
  };
}

function cli(base: string, ...args: string[]) {
  return launch(base, ["--import", "tsx", fixture, "--state-dir", base, "--plain", ...args]);
}

function queryDb<T>(file: string, sql: string): T[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
}

function readSnapshot(manager: SessionManager, id: string): TuiReloadSnapshot {
  return JSON.parse(fs.readFileSync(manager.paths(id).snapshotPath, "utf8")) as TuiReloadSnapshot;
}

function rootFile(manager: SessionManager, id: string): string {
  const [row] = queryDb<{ data: string }>(manager.paths(id).dbPath, "SELECT data FROM agents WHERE id = 'root'");
  return (JSON.parse(row.data) as { sessionFile: string }).sessionFile;
}

async function closeSession(session: ReturnType<typeof cli>, via = "\n") {
  session.write("/exit", via);
  expect(await session.done).toBe(0);
}

const scriptAvailable = process.platform === "linux" && spawnSync("script", ["--version"]).status === 0;

afterEach(async () => {
  const pending = [...children].map((child) => new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.kill("SIGKILL"); // Only processes launched by this test file.
  }));
  await Promise.all(pending);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("session manager", () => {
  it("validates IDs, prevents symlink aliases, and reserves default for the legacy layout", () => {
    const base = temp();
    const manager = new SessionManager(base);
    expect(manager.paths("default").dbPath).toBe(path.join(base, "superagent.sqlite"));
    expect(manager.paths("team-123").dbPath).toBe(path.join(base, "instances", "team-123", "state.db"));
    expect(manager.list()).toEqual([]);
    for (const invalid of ["", "../team", ".", "a/b", "a b", "-a", "a".repeat(65)]) {
      expect(() => manager.acquire(invalid)).toThrow(/Invalid session ID/);
    }
    expect(() => manager.acquire("default", "new")).toThrow(/reserved/);
    expect(() => manager.acquire("missing", "resume")).toThrow(/does not exist/);
    fs.mkdirSync(manager.instancesDir);
    fs.symlinkSync(base, path.join(manager.instancesDir, "alias"), "dir");
    expect(() => manager.acquire("alias")).toThrow(/independent directory/);
  });

  it("guards active ownership and reclaims dead locks without deleting a successor's lock", () => {
    const manager = new SessionManager(temp());
    const lease = manager.acquire("work", "new");
    expect(() => manager.acquire("work")).toThrow(SessionBusyError);
    expect(() => manager.acquire("work", "new")).toThrow(/already exists/);
    expect(() => manager.acquire("work", "resume", "invalid")).toThrow(/Invalid reload handoff/);
    expect(manager.acquire("work", "resume", lease.token)).toEqual(lease);
    if (process.platform === "linux") {
      fs.writeFileSync(lease.lockPath, JSON.stringify({ pid: process.pid, token: lease.token, processStart: "reused" }));
      expect(manager.list()[0]).toMatchObject({ status: "exited" });
    }
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.status).toBe(0);
    fs.writeFileSync(lease.lockPath, JSON.stringify({ pid: dead.pid, token: lease.token }));
    expect(manager.list()[0]).toMatchObject({ sessionId: "work", status: "exited" });
    const replacement = manager.acquire("work", "resume");
    manager.release(lease);
    expect(fs.existsSync(lease.lockPath)).toBe(true);
    expect(manager.list()[0]).toMatchObject({ sessionId: "work", status: "running", pid: process.pid });
    manager.release(replacement);
    expect(fs.existsSync(lease.lockPath)).toBe(false);
  });

  it("reports history metadata and only completes exited session IDs", async () => {
    const manager = new SessionManager(temp());
    const active = manager.acquire("default");
    const named = manager.acquire("next", "new");
    manager.saveMetadata(named);
    manager.release(named);
    const orch = new SuperAgentOrchestrator({ stateDir: active.stateDir }, { create: async () => { throw new Error("No agent expected"); } });
    try {
      await orch.start();
      const sessions = { manager, sessionId: active.sessionId };
      const commands = { sessions };
      expect((await executeSlashCommand(orch, "/sessions", commands)).output).toMatch(/default \*\s+running/);
      expect((await executeSlashCommand(orch, "/resume next", commands)).action).toEqual({ type: "resume", sessionId: "next" });
      expect((await executeSlashCommand(orch, "/resume default", commands)).output).toContain("already current");
      expect((await executeSlashCommand(orch, "/resume absent", commands)).output).toContain("does not exist");
      const autocomplete = new SuperAgentAutocompleteProvider(orch, active.stateDir, undefined, undefined, sessions);
      const opts = { signal: new AbortController().signal };
      expect((await autocomplete.getSuggestions(["/resume n"], 0, 9, opts))?.items.map((item) => item.value)).toEqual(["next"]);
      expect((await autocomplete.getSuggestions(["/resume d"], 0, 9, opts))?.items ?? []).toEqual([]);
    } finally {
      await orch.stop();
      manager.release(active);
    }
  });

  it("shares file blueprints as read-only inputs and keeps overrides, policies, and memory local", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const shared = path.join(base, "shared-assets");
    fs.mkdirSync(shared);
    const source = "---\nid: example\n---\nOriginal shared prompt\n";
    const blueprint = path.join(shared, "example.md");
    fs.writeFileSync(blueprint, source);
    const factory = { create: async () => { throw new Error("No agent expected"); } };
    const setup = (id: string) => {
      const lease = manager.acquire(id);
      const orch = new SuperAgentOrchestrator({ stateDir: lease.stateDir, dbPath: lease.dbPath,
        blueprintsDir: shared, writableBlueprintsDir: path.join(lease.stateDir, "blueprint-overrides") }, factory);
      return { orch, lease };
    };
    const a = setup("alpha");
    const b = setup("beta");
    try {
      await a.orch.start();
      await b.orch.start();
      expect(a.orch.registry.get("example")?.systemPrompt).toBe("Original shared prompt");
      a.orch.registry.register({ id: "example", systemPrompt: "Alpha override", persistToDisk: true });
      await a.orch.updatePolicy("root", "alpha only");
      a.orch.memory.writeKnowledge("alpha-observation", "alpha knowledge");
      a.orch.registry.reloadFromDir();
      b.orch.registry.reloadFromDir();
      expect(fs.readFileSync(blueprint, "utf8")).toBe(source);
      expect(a.orch.registry.get("example")?.systemPrompt).toBe("Alpha override");
      expect(b.orch.registry.get("example")?.systemPrompt).toBe("Original shared prompt");
      expect(b.orch.store.getLatestPolicy().instructions).toBe("");
      expect(b.orch.memory.readInstructions()).not.toContain("alpha only");
      expect(b.orch.memory.listKnowledgeTopics()).toEqual([]);
    } finally {
      await Promise.all([a.orch.stop(), b.orch.stop()]);
      manager.release(a.lease);
      manager.release(b.lease);
    }
  });

  it("migrates legacy default scrollback and reads it again without consuming it", () => {
    const manager = new SessionManager(temp());
    const lease = manager.acquire("default");
    const store = new SuperAgentStore(lease.dbPath);
    const snapshot: TuiReloadSnapshot = {
      version: 1, savedAt: "2026-01-01T00:00:00.000Z", activeWindow: "root", toolsExpanded: true,
      inputHistory: ["old input"], unreadCounts: {}, windows: { root: [{ kind: "user", target: "root", text: "old input" }] }
    };
    try {
      saveReloadSnapshot(store, snapshot);
      expect(restoreSessionSnapshot(store, lease.snapshotPath)).toEqual(snapshot);
      expect(restoreSessionSnapshot(store, lease.snapshotPath)).toEqual(snapshot);
      expect(store.getKv("tuiReloadSnapshot")).toBeUndefined();
    } finally {
      store.close();
      manager.release(lease);
    }
  });
});

describe("multi-process CLI sessions", () => {
  it("starts a second terminal on a fresh session with its own SQLite mail route and root", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const defaultTerm = cli(base);
    await defaultTerm.wait("[session:default] started");
    const secondTerm = cli(base);
    const secondBanner = await secondTerm.wait(/\[session:sess-[0-9]+-[0-9a-f]+\] started/);
    const secondId = secondBanner.match(/\[session:(sess-[0-9]+-[0-9a-f]+)\]/)![1];
    expect(defaultTerm.child.pid).not.toBe(secondTerm.child.pid);

    defaultTerm.write("default private message");
    secondTerm.write("@root independent private message");
    await Promise.all([
      defaultTerm.wait("echo:default private message (previous=0)"),
      secondTerm.wait("echo:independent private message (previous=0)")
    ]);
    const table = cli(base, "-l");
    expect(await table.done).toBe(0);
    expect(table.text()).toMatch(/default\s+running\s+\d+.+1\s+default private message/);
    expect(table.text()).toMatch(new RegExp(`${secondId}\\s+running\\s+\\d+.+1\\s+independent private message`));
    const refusal = cli(base, "-s", "default");
    expect(await refusal.done).toBe(1);
    expect(refusal.text()).toContain(`already running (PID ${defaultTerm.child.pid})`);
    const refusalResume = cli(base, "--resume", secondId);
    expect(await refusalResume.done).toBe(1);
    expect(refusalResume.text()).toContain(`already running (PID ${secondTerm.child.pid})`);

    for (const [id, own, other] of [
      ["default", "default private message", "independent private message"],
      [secondId, "independent private message", "default private message"]
    ]) {
      const paths = manager.paths(id);
      const inbox = queryDb<{ status: string; data: string }>(paths.dbPath, "SELECT status, data FROM inbox");
      const outbox = queryDb<{ data: string }>(paths.dbPath, "SELECT data FROM outbox");
      expect(inbox).toHaveLength(1);
      expect(inbox[0].status).toBe("done");
      expect(inbox[0].data).toContain(own);
      expect(outbox).toHaveLength(1);
      expect(outbox[0].data).toContain(own);
      expect(outbox[0].data).not.toContain(other);
      expect(rootFile(manager, id)).toContain(path.join(paths.stateDir, "sessions", "root") + path.sep);
      expect(readSnapshot(manager, id).windows.root).toEqual(expect.arrayContaining([expect.objectContaining({ text: own })]));
    }
    expect(defaultTerm.text()).not.toContain("independent private message");
    expect(secondTerm.text()).not.toContain("default private message");
    defaultTerm.write("/sessions");
    await defaultTerm.wait(/default \*\s+running/);
    await Promise.all([closeSession(defaultTerm), closeSession(secondTerm)]);
    expect(formatSessions(manager.list())).toMatch(/default\s+exited/);
  }, 45_000);

  it("handles stale-lock races between two launchers and recovers after a hard crash", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const first = cli(base, "--new", "crash");
    await first.wait("[session:crash] started");
    first.child.kill("SIGKILL");
    expect(await first.done).toBeNull();
    expect(fs.existsSync(manager.paths("crash").lockPath)).toBe(true);
    expect(manager.list()[0]).toMatchObject({ status: "exited" });

    const a = cli(base, "--resume", "crash");
    const b = cli(base, "--session", "crash");
    await vi.waitFor(() => {
      expect([a, b].filter((term) => term.text().includes("[session:crash] started"))).toHaveLength(1);
      expect([a, b].filter((term) => term.text().includes("is already running"))).toHaveLength(1);
    }, waitTimeout);
    const winner = a.text().includes("started") ? a : b;
    const loser = winner === a ? b : a;
    expect(await loser.done).toBe(1);
    expect(loser.text()).toContain(`PID ${winner.child.pid}`);
    await closeSession(winner);
    expect(fs.existsSync(manager.paths("crash").lockPath)).toBe(false);
  }, 40_000);

  it.skipIf(process.platform !== "linux")("detects a legacy default process that opened SQLite without writing a PID lock", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const old = launch(base, ["--input-type=module", "-e", `import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('CREATE TABLE marker (id INTEGER);');
      console.log('legacy ready'); process.stdin.resume();`, manager.paths("default").dbPath, path.join(repo, "src", "cli", "index.ts")]);
    await old.wait("legacy ready");
    expect(manager.list()).toMatchObject([{ sessionId: "default", status: "running", pid: old.child.pid }]);
    const fresh = cli(base);
    await fresh.wait(/\[session:sess-[0-9]+-[0-9a-f]+\] started/);
    expect(fs.existsSync(manager.paths("default").lockPath)).toBe(false);
    await closeSession(fresh);
    old.child.stdin.end();
    expect(await old.done).toBe(0);
  }, 30_000);

  it("reloads and switches while preserving the Pi branch, transcript, and original session ID", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const def = cli(base);
    await def.wait("[session:default] started");
    def.write("default history one");
    await def.wait("echo:default history one (previous=0)");
    await closeSession(def);
    const defaultFile = rootFile(manager, "default");
    const originalDefault = readSnapshot(manager, "default").windows;

    const term = cli(base, "--new", "focus");
    await term.wait("[session:focus] started");
    const pid = term.child.pid;
    term.write("focus history one");
    await term.wait("echo:focus history one (previous=0)");
    term.write("/reload");
    await term.wait("↻ Restored [session:focus]");
    expect(manager.list().find((session) => session.sessionId === "focus")?.pid).toBe(pid);
    term.write("focus after reload");
    await term.wait("echo:focus after reload (previous=1)");
    term.write("/resume default");
    await term.wait("↻ Restored [session:default]");
    expect(manager.list().find((session) => session.sessionId === "default")?.pid).toBe(pid);
    expect(manager.list().find((session) => session.sessionId === "focus")?.status).toBe("exited");
    expect(readSnapshot(manager, "default").windows).toEqual(originalDefault);
    term.write("default after switch");
    await term.wait("echo:default after switch (previous=1)");
    await closeSession(term);
    expect(rootFile(manager, "default")).toBe(defaultFile);
    const originalFocus = readSnapshot(manager, "focus").windows;

    const resumed = cli(base, "-r", "focus");
    await resumed.wait("↻ Restored [session:focus]");
    expect(readSnapshot(manager, "focus").windows).toEqual(originalFocus);
    resumed.write("focus after explicit resume");
    await resumed.wait("echo:focus after explicit resume (previous=2)");
    await closeSession(resumed);
    const recent = cli(base, "--resume");
    await recent.wait("↻ Restored [session:focus]");
    await closeSession(recent);

    const opened = cli(base, "--session", "default");
    await opened.wait("↻ Restored [session:default]");
    opened.write("default after named open");
    await opened.wait("echo:default after named open (previous=2)");
    await closeSession(opened);
    const sessions = manager.list();
    expect(sessions.map((row) => [row.sessionId, row.rootTurns])).toEqual([["default", 3], ["focus", 3]]);
    const branch = PiSessionManager.open(defaultFile).buildSessionContext().messages;
    expect(branch.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(JSON.stringify(branch)).not.toContain("focus history");
  }, 60_000);

  it("retains a generated --new session across /reload through the installed launcher", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const terminal = launch(base, ["--state-dir", base, "--plain", "--new"], path.join(repo, "bin", "pi-superagent"));
    const started = await terminal.wait(/\[session:(sess-[0-9]+-[0-9a-f]+)\] started/);
    const id = started.match(/\[session:(sess-[0-9]+-[0-9a-f]+)\]/)![1];
    const originalPid = manager.list()[0].pid;
    terminal.write("/reload");
    await terminal.wait(`↻ Restored [session:${id}]`);
    expect(manager.list()).toMatchObject([{ sessionId: id, status: "running", pid: originalPid }]);
    await closeSession(terminal);
    expect(manager.list()).toMatchObject([{ sessionId: id, status: "exited" }]);
  }, 35_000);

  it.skipIf(!scriptAvailable)("renders the active TUI header and restores separate scrollback after /resume", async () => {
    const base = temp();
    const manager = new SessionManager(base);
    const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
    const shell = `stty rows 32 cols 125; exec ${[process.execPath, "--import", "tsx", fixture, "--state-dir", base, "--new", "tui"].map(quote).join(" ")}`;
    const saved = cli(base, "--new", "saved");
    await saved.wait("[session:saved] started");
    saved.write("saved-scroll-marker");
    await saved.wait("echo:saved-scroll-marker (previous=0)");
    await closeSession(saved);
    const tui = launch(base, ["-qefc", shell, "/dev/null"], "script");
    await tui.wait("[session:tui]");
    tui.write("tui-original-marker", "\r");
    await tui.wait("echo:tui-original-marker (previous=0)");
    tui.write("/resume saved", "\r");
    await tui.wait("[session:saved]");
    const restored = await tui.wait("echo:saved-scroll-marker (previous=0)");
    expect(restored.slice(restored.lastIndexOf("[session:saved]") - 1)).not.toContain("tui-original-marker");
    expect(readSnapshot(manager, "tui").inputHistory).toContain("tui-original-marker");
    await closeSession(tui, "\r");
  }, 45_000);
});
