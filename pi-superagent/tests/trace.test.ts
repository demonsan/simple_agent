import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SuperAgentAutocompleteProvider } from "../src/cli/autocomplete.js";
import { executeSlashCommand } from "../src/cli/commands.js";
import {
  formatErrorLines,
  formatThinkingLines,
  formatToolEntryLines
} from "../src/cli/tui.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import type {
  AgentSessionAdapter,
  AgentToolActivityEvent,
  AgentTraceEvent,
  CreateAdapterContext,
  SessionAdapterFactory,
  SessionRunResult
} from "../src/runtime/session-adapter.js";
import {
  extractToolResultPreview,
  formatToolArgsSummary,
  replayTraceFromSessionFile
} from "../src/runtime/trace.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

class TraceEmittingAdapter implements AgentSessionAdapter {
  readonly agentId: string;
  readonly sessionFile?: string;
  private streaming = false;

  constructor(private readonly ctx: CreateAdapterContext) {
    this.agentId = ctx.node.id;
    this.sessionFile = ctx.node.sessionFile;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  async prompt(text: string): Promise<SessionRunResult> {
    this.streaming = true;
    try {
      const id = this.agentId;
      const callId = `call_${id}_1`;

      this.ctx.onTextDelta?.(id, "Inspecting ");
      this.ctx.onTextDelta?.(id, "workspace...");

      this.ctx.onToolActivity?.({
        agentId: id,
        toolCallId: callId,
        toolName: "bash",
        phase: "start",
        args: { command: `echo "${text.slice(0, 20)}"` },
        argsSummary: formatToolArgsSummary("bash", { command: `echo "${text.slice(0, 20)}"` }),
        timestamp: new Date().toISOString()
      });

      this.ctx.onToolActivity?.({
        agentId: id,
        toolCallId: callId,
        toolName: "bash",
        phase: "update",
        partialOutput: "running step 1...",
        timestamp: new Date().toISOString()
      });

      this.ctx.onToolActivity?.({
        agentId: id,
        toolCallId: callId,
        toolName: "bash",
        phase: "update",
        partialOutput: "running step 2...",
        timestamp: new Date().toISOString()
      });

      this.ctx.onToolActivity?.({
        agentId: id,
        toolCallId: callId,
        toolName: "bash",
        phase: "end",
        isError: false,
        durationMs: 125,
        outputPreview: "step 1\nstep 2\ndone",
        timestamp: new Date().toISOString()
      });

      const finalText = `Completed task for ${id}`;
      this.ctx.onAssistantMessageEnd?.(id, finalText);
      return { assistantText: finalText };
    } finally {
      this.streaming = false;
    }
  }

  async steer(text: string): Promise<void> {
    await this.prompt(text);
  }

  async followUp(text: string): Promise<void> {
    await this.prompt(text);
  }

  async abort(): Promise<void> {
    this.streaming = false;
  }

  dispose(): void {}
}

class TraceEmittingAdapterFactory implements SessionAdapterFactory {
  async create(ctx: CreateAdapterContext): Promise<AgentSessionAdapter> {
    return new TraceEmittingAdapter(ctx);
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Execution trace helpers", () => {
  it("formats concise tool argument summaries across builtin and sa_* tools", () => {
    expect(formatToolArgsSummary("bash", { command: "ls -la /tmp\n" })).toBe("ls -la /tmp");
    expect(formatToolArgsSummary("read", { path: "src/cli/tui.ts", offset: 10, limit: 50 })).toBe(
      "src/cli/tui.ts:10+50"
    );
    expect(
      formatToolArgsSummary("edit", {
        path: "src/cli/tui.ts",
        edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }]
      })
    ).toBe("src/cli/tui.ts (2 edits)");
    expect(formatToolArgsSummary("write", { path: "foo.ts", content: "hello" })).toBe(
      "foo.ts (5 chars)"
    );
    expect(formatToolArgsSummary("grep", { pattern: "tool_execution", path: "src", glob: "*.ts" })).toBe(
      "/tool_execution/ in src (*.ts)"
    );
    expect(
      formatToolArgsSummary("sa_spawn_agent", { name: "Kernel Team", task: "Optimize GEMM" })
    ).toBe("Kernel Team: Optimize GEMM");
  });

  it("extracts truncated previews from Pi AgentToolResult payloads", () => {
    const result = {
      content: [
        { type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6" }
      ],
      details: {}
    };
    const preview = extractToolResultPreview(result, 3, 200);
    expect(preview).toContain("line 1");
    expect(preview).toContain("line 3");
    expect(preview).toContain("(+3 more lines)");
    expect(preview).not.toContain("line 6");
  });

  it("replays prompts, assistant messages, and tool executions from Pi session JSONL", () => {
    const dir = makeTmpDir("pi-sa-jsonl-");
    const sessionFile = path.join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: dir }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01Z",
        message: { role: "user", content: "Run tests and fix failures" }
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "I will run vitest now." },
            { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "npm test" } }
          ]
        }
      }),
      JSON.stringify({
        type: "message",
        id: "m3",
        parentId: "m2",
        timestamp: "2026-01-01T00:00:03Z",
        message: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: "14 passed (14)" }]
        }
      })
    ];
    fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");

    const trace = replayTraceFromSessionFile("super-abc", sessionFile);
    expect(trace.map((e) => e.kind)).toEqual(["prompt", "assistant_text", "tool_start", "tool_end"]);
    expect(trace[2].kind === "tool_start" && trace[2].toolName).toBe("bash");
    expect(trace[2].kind === "tool_start" && trace[2].argsSummary).toBe("npm test");
    expect(trace[3].kind === "tool_end" && trace[3].outputPreview).toContain("14 passed");
  });
});

describe("Orchestrator per-agent execution trace propagation & buffering", () => {
  it("propagates text deltas, tool start/update/end, and buffers traces per agent (including non-root SuperAgents)", async () => {
    const stateDir = makeTmpDir("pi-sa-trace-orch-");
    const deltas: Array<{ agentId: string; delta: string }> = [];
    const toolEvents: AgentToolActivityEvent[] = [];
    const assistantMessages: Array<{ agentId: string; text: string }> = [];
    const traceEvents: AgentTraceEvent[] = [];

    const orch = new SuperAgentOrchestrator(
      {
        stateDir,
        timerPollIntervalMs: 60000,
        onAgentTextDelta: (agentId, delta) => deltas.push({ agentId, delta }),
        onAgentAssistantMessage: (agentId, text) => assistantMessages.push({ agentId, text }),
        onAgentToolActivity: (ev) => toolEvents.push(ev),
        onAgentTraceEvent: (ev) => traceEvents.push(ev)
      },
      new TraceEmittingAdapterFactory()
    );

    await orch.start();
    try {
      const spawnRes = await orch.spawnAgent("root", {
        name: "Runtime Worker",
        task: "Check git status and edit tui.ts",
        systemPrompt: "Worker agent",
        lifecycle: "ticket",
        capabilities: { tools: ["read", "bash", "edit", "write"] }
      });
      expect(spawnRes.ok).toBe(true);
      const childId = spawnRes.agent!.id;

      await orch.waitForIdle();

      // Callbacks fired for the spawned non-root SuperAgent
      expect(deltas.some((d) => d.agentId === childId && d.delta.includes("Inspecting"))).toBe(true);
      expect(assistantMessages.some((m) => m.agentId === childId)).toBe(true);
      expect(toolEvents.filter((e) => e.agentId === childId).map((e) => e.phase)).toEqual([
        "start",
        "update",
        "update",
        "end"
      ]);
      expect(traceEvents.some((e) => e.agentId === childId && e.kind === "tool_end")).toBe(true);

      // Per-agent trace buffer coalesces consecutive tool_update events for the same toolCallId
      const childTrace = orch.getAgentTrace(childId);
      expect(childTrace.map((e) => e.kind)).toEqual([
        "prompt",
        "tool_start",
        "tool_update",
        "tool_end",
        "assistant_text"
      ]);
      const updateEv = childTrace.find((e) => e.kind === "tool_update");
      expect(updateEv?.kind === "tool_update" && updateEv.partialOutput).toBe("running step 2...");
      const endEv = childTrace.find((e) => e.kind === "tool_end");
      expect(endEv?.kind === "tool_end" && endEv.durationMs).toBe(125);
      expect(endEv?.kind === "tool_end" && endEv.outputPreview).toContain("step 2");

      // Root trace remains isolated from child trace
      expect(orch.getAgentTrace("root")).toHaveLength(0);
    } finally {
      await orch.stop();
    }
  });

  it("replays trace from sessionFile on disk when in-memory buffer is empty", async () => {
    const stateDir = makeTmpDir("pi-sa-trace-replay-");
    const sessionFile = path.join(stateDir, "agent-replay.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "c9", name: "edit", arguments: { path: "src/a.ts" } }]
          }
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: "2026-01-01T00:00:02Z",
          message: {
            role: "toolResult",
            toolCallId: "c9",
            toolName: "edit",
            isError: false,
            content: [{ type: "text", text: "Replaced 1 block" }]
          }
        })
      ].join("\n"),
      "utf8"
    );

    const orch = new SuperAgentOrchestrator(
      { stateDir, timerPollIntervalMs: 60000 },
      new TraceEmittingAdapterFactory()
    );
    await orch.start();
    try {
      const root = orch.store.getAgent("root")!;
      root.sessionFile = sessionFile;
      orch.store.saveAgent(root);

      const replayed = orch.getAgentTrace("root");
      expect(replayed.map((e) => e.kind)).toEqual(["tool_start", "tool_end"]);
      expect(replayed[0].kind === "tool_start" && replayed[0].argsSummary).toBe("src/a.ts");
      expect(replayed[1].kind === "tool_end" && replayed[1].outputPreview).toContain("Replaced 1 block");
    } finally {
      await orch.stop();
    }
  });
});

describe("Focus switching, /switch & /focus autocomplete, and tool box formatting", () => {
  it("supports /focus and /switch commands with global/all/agent_id targets and autocomplete", async () => {
    const stateDir = makeTmpDir("pi-sa-focus-");
    const orch = new SuperAgentOrchestrator(
      { stateDir, timerPollIntervalMs: 60000 },
      new TraceEmittingAdapterFactory()
    );
    await orch.start();
    try {
      const spawnRes = await orch.spawnAgent("root", {
        name: "UI Team",
        task: "Fix TUI",
        systemPrompt: "UI lead"
      });
      const childId = spawnRes.agent!.id;
      await orch.waitForIdle();

      expect(await executeSlashCommand(orch, `/focus ${childId}`)).toEqual({
        action: { type: "focus", target: childId }
      });
      expect(await executeSlashCommand(orch, "/focus all")).toEqual({
        action: { type: "focus", target: "global" }
      });
      expect(await executeSlashCommand(orch, `/switch ${childId}`)).toEqual({
        action: { type: "focus", target: childId }
      });
      expect(await executeSlashCommand(orch, "/switch all")).toEqual({
        action: { type: "focus", target: "global" }
      });
      expect(await executeSlashCommand(orch, "/switch")).toEqual({
        action: "open_panel"
      });

      const provider = new SuperAgentAutocompleteProvider(orch, stateDir);
      const signal = new AbortController().signal;

      const focusSuggestions = await provider.getSuggestions(["/focus "], 0, 7, { signal });
      expect(focusSuggestions?.items.map((i) => i.value)).toEqual(
        expect.arrayContaining(["global", "all", "root", childId])
      );

      const switchSuggestions = await provider.getSuggestions(["/switch "], 0, 8, { signal });
      expect(switchSuggestions?.items.map((i) => i.value)).toEqual(
        expect.arrayContaining(["global", "all", "root", childId])
      );
    } finally {
      await orch.stop();
    }
  });

  it("formats Pi-style tool execution boxes for running, done, and error states", () => {
    const running = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c1",
        toolName: "bash",
        argsSummary: "ls -la",
        status: "running",
        partialOutput: "total 48"
      },
      100
    ).join("\n");
    expect(running).toContain("▶");
    expect(running).toContain("bash");
    expect(running).toContain("ls -la");
    expect(running).toContain("(running)");
    expect(running).toContain("total 48");

    const done = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c1",
        toolName: "edit",
        argsSummary: "src/cli/tui.ts (2 edits)",
        status: "done",
        durationMs: 42,
        outputPreview: "Successfully replaced 2 blocks"
      },
      100,
      { showAgentPrefix: true }
    ).join("\n");
    expect(done).toContain("✓");
    expect(done).toContain("[super-1]");
    expect(done).toContain("42ms");
    expect(done).toContain("src/cli/tui.ts (2 edits)");
    expect(done).toContain("Successfully replaced 2 blocks");

    const errored = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c2",
        toolName: "bash",
        argsSummary: "npm test",
        status: "error",
        durationMs: 1500,
        outputPreview: "FAIL tests/trace.test.ts"
      },
      100
    ).join("\n");
    expect(errored).toContain("✗");
    expect(errored).toContain("1.5s");
    expect(errored).toContain("FAIL tests/trace.test.ts");
  });

  it("renders bash multi-line commands and stdout/stderr with compact vs Ctrl+O expanded modes", () => {
    const multiCmd = "cd /repo\necho 'building...'\nnpm run build\nnpm test";
    const outLines = Array.from({ length: 20 }, (_, i) => `output line ${i + 1}`).join("\n");

    const compact = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-bash",
        toolName: "bash",
        args: { command: multiCmd, timeout: 30 },
        argsSummary: "cd /repo echo 'building...'",
        status: "done",
        durationMs: 420,
        outputPreview: outLines
      },
      100,
      { expanded: false }
    ).join("\n");

    expect(compact).toContain("$");
    expect(compact).toContain("cd /repo");
    expect(compact).toContain("npm run build");
    expect(compact).toContain("npm test");
    expect(compact).toContain("timeout 30s");
    expect(compact).toContain("earlier lines, Ctrl+O to expand");
    expect(compact).toContain("output line 20");
    expect(compact).not.toContain("output line 1\n");

    const expanded = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-bash",
        toolName: "bash",
        args: { command: multiCmd },
        argsSummary: "cd /repo",
        status: "done",
        durationMs: 420,
        outputPreview: outLines
      },
      100,
      { expanded: true }
    ).join("\n");

    expect(expanded).toContain("output line 1");
    expect(expanded).toContain("output line 20");
    expect(expanded).not.toContain("Ctrl+O to expand");
  });

  it("renders colored edit diffs from args.edits and details.diff", () => {
    const fromArgs = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-edit-1",
        toolName: "edit",
        args: {
          path: "src/cli/tui.ts",
          edits: [{ oldText: "const limit = 4;", newText: "const limit = 40;" }]
        },
        argsSummary: "src/cli/tui.ts (1 edit)",
        status: "done",
        durationMs: 18
      },
      100
    ).join("\n");

    expect(fromArgs).toContain("src/cli/tui.ts");
    expect(fromArgs).toContain("\x1b[31m- const limit = 4;\x1b[0m");
    expect(fromArgs).toContain("\x1b[32m+ const limit = 40;\x1b[0m");

    const fromDetails = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-edit-2",
        toolName: "edit",
        args: { path: "src/runtime/trace.ts" },
        argsSummary: "src/runtime/trace.ts",
        status: "done",
        durationMs: 25,
        details: {
          diff: " 10 context line\n-11 old line\n+11 new line"
        }
      },
      100
    ).join("\n");

    expect(fromDetails).toContain("\x1b[31m-11 old line\x1b[0m");
    expect(fromDetails).toContain("\x1b[32m+11 new line\x1b[0m");
  });

  it("renders write, read (compact vs expanded), codemode, thinking, and error blocks", () => {
    const writeOut = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-write",
        toolName: "write",
        args: { path: "hello.ts", content: "export const a = 1;\nexport const b = 2;" },
        argsSummary: "hello.ts",
        status: "done"
      },
      100
    ).join("\n");
    expect(writeOut).toContain("hello.ts");
    expect(writeOut).toContain("2 lines");
    expect(writeOut).toContain("export const a = 1;");

    const readCompact = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-read",
        toolName: "read",
        args: { path: "src/a.ts", offset: 10, limit: 20 },
        argsSummary: "src/a.ts:10+20",
        status: "done",
        outputPreview: "line A\nline B"
      },
      100,
      { expanded: false }
    ).join("\n");
    expect(readCompact).toContain("src/a.ts");
    expect(readCompact).toContain(":10-29");
    expect(readCompact).toContain("2 lines read");

    const readExpanded = formatToolEntryLines(
      {
        kind: "tool",
        agentId: "super-1",
        toolCallId: "c-read",
        toolName: "read",
        args: { path: "src/a.ts", offset: 10, limit: 20 },
        argsSummary: "src/a.ts:10+20",
        status: "done",
        outputPreview: "line A\nline B"
      },
      100,
      { expanded: true }
    ).join("\n");
    expect(readExpanded).toContain("line A");
    expect(readExpanded).toContain("line B");

    const thinkCompact = formatThinkingLines("step 1\nstep 2\nstep 3\nstep 4", 100, {
      expanded: false
    }).join("\n");
    expect(thinkCompact).toContain("thinking");
    expect(thinkCompact).toContain("step 1");
    expect(thinkCompact).toContain("+2 more lines");

    const thinkExpanded = formatThinkingLines("step 1\nstep 2\nstep 3\nstep 4", 100, {
      expanded: true
    }).join("\n");
    expect(thinkExpanded).toContain("step 4");

    const errBlock = formatErrorLines("API rate limit exceeded", 100).join("\n");
    expect(errBlock).toContain("Error");
    expect(errBlock).toContain("API rate limit exceeded");
  });

  it("hydrates full tool args, edit details.diff, thinking, and stopReason errors from session JSONL", () => {
    const dir = makeTmpDir("pi-sa-jsonl-rich-");
    const sessionFile = path.join(dir, "rich-session.jsonl");
    const lines = [
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me inspect and patch tui.ts carefully." },
            {
              type: "toolCall",
              id: "call_edit",
              name: "edit",
              arguments: {
                path: "src/cli/tui.ts",
                edits: [{ oldText: "foo", newText: "bar" }]
              }
            }
          ]
        }
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "toolResult",
          toolCallId: "call_edit",
          toolName: "edit",
          isError: false,
          content: [{ type: "text", text: "Replaced 1 block" }],
          details: { diff: "-1 foo\n+1 bar", firstChangedLine: 1 }
        }
      }),
      JSON.stringify({
        type: "message",
        id: "m3",
        parentId: "m2",
        timestamp: "2026-01-01T00:00:03Z",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "Provider 502 Bad Gateway"
        }
      })
    ];
    fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");

    const trace = replayTraceFromSessionFile("super-rich", sessionFile);
    expect(trace.map((e) => e.kind)).toEqual(["thinking", "tool_start", "tool_end", "error"]);
    expect(trace[0].kind === "thinking" && trace[0].text).toContain("patch tui.ts");
    expect(trace[1].kind === "tool_start" && (trace[1].args as { path: string }).path).toBe("src/cli/tui.ts");
    expect(trace[2].kind === "tool_end" && (trace[2].details as { diff: string }).diff).toBe("-1 foo\n+1 bar");
    expect(trace[3].kind === "error" && trace[3].message).toBe("Provider 502 Bad Gateway");
  });
});
