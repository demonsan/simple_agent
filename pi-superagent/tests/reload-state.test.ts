import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
  buildReloadSnapshot,
  consumeReloadSnapshot,
  deserializeTranscriptEntry,
  MAX_RELOAD_ENTRIES_PER_WINDOW,
  RELOAD_SNAPSHOT_KV_KEY,
  saveReloadSnapshot,
  serializeTranscriptEntry,
  type TranscriptEntry
} from "../src/cli/reload-state.js";
import { SuperAgentStore } from "../src/store/sqlite.js";

const TEST_MD_THEME: MarkdownTheme = {
  heading: (t) => t,
  link: (t) => t,
  linkUrl: (t) => t,
  code: (t) => t,
  codeBlock: (t) => t,
  codeBlockBorder: (t) => t,
  quote: (t) => t,
  quoteBorder: (t) => t,
  hr: (t) => t,
  listBullet: (t) => t,
  bold: (t) => t,
  italic: (t) => t,
  strikethrough: (t) => t,
  underline: (t) => t
};

describe("TUI reload state serialization and snapshot lifecycle", () => {
  it("strips Markdown instances on serialize and recreates them on deserialize", () => {
    const entries: TranscriptEntry[] = [
      { kind: "user", target: "root", text: "Run tests" },
      { kind: "prompt", agentId: "sub-1", source: "parent", text: "Check build" },
      { kind: "thinking", agentId: "root", text: "Let me inspect" },
      {
        kind: "assistant",
        agentId: "root",
        text: "**All tests passed**",
        markdown: new Markdown("**All tests passed**", 0, 0, TEST_MD_THEME)
      },
      { kind: "error", agentId: "sub-1", message: "Timeout" },
      {
        kind: "outbox",
        level: "ready",
        title: "Done",
        agentId: "sub-1",
        body: "Finished task",
        markdown: new Markdown("Finished task", 0, 0, TEST_MD_THEME)
      },
      {
        kind: "tool",
        agentId: "sub-1",
        toolCallId: "tc-1",
        toolName: "bash",
        args: { command: "npm test" },
        argsSummary: "npm test",
        status: "done",
        durationMs: 1200,
        outputPreview: "ok"
      },
      { kind: "command", command: "/status", output: "Model: amd/gemini-4-neon" },
      { kind: "system", text: "pi-superagent ready" }
    ];

    const serialized = entries.map(serializeTranscriptEntry);
    // Verify JSON roundtrip succeeds cleanly and no `markdown` field remains
    const json = JSON.stringify(serialized);
    const parsed = JSON.parse(json) as typeof serialized;
    for (const item of parsed) {
      expect("markdown" in item).toBe(false);
    }

    const restored = parsed.map((e) => deserializeTranscriptEntry(e, TEST_MD_THEME));
    expect(restored).toHaveLength(entries.length);

    const assistant = restored[3];
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.text).toBe("**All tests passed**");
      expect(assistant.markdown).toBeInstanceOf(Markdown);
      expect(assistant.markdown.render(80).join("\n")).toContain("All tests passed");
    }

    const outbox = restored[5];
    expect(outbox.kind).toBe("outbox");
    if (outbox.kind === "outbox") {
      expect(outbox.body).toBe("Finished task");
      expect(outbox.markdown).toBeInstanceOf(Markdown);
    }

    const tool = restored[6];
    expect(tool.kind).toBe("tool");
    if (tool.kind === "tool") {
      expect(tool.toolCallId).toBe("tc-1");
      expect(tool.status).toBe("done");
      expect(tool.durationMs).toBe(1200);
    }
  });

  it("caps each window at 200 entries and filters zero unread counts", () => {
    const many: TranscriptEntry[] = [];
    for (let i = 0; i < 250; i++) {
      many.push({ kind: "system", text: `line-${i}` });
    }
    const windowEntries = new Map<string, TranscriptEntry[]>([
      ["global", many],
      ["sub-1", [{ kind: "user", target: "sub-1", text: "hi" }]]
    ]);
    const unreadCounts = new Map<string, number>([
      ["global", 0],
      ["sub-1", 3]
    ]);

    const snapshot = buildReloadSnapshot({
      activeWindow: "sub-1",
      toolsExpanded: true,
      unreadCounts,
      windowEntries
    });

    expect(snapshot.version).toBe(1);
    expect(snapshot.activeWindow).toBe("sub-1");
    expect(snapshot.toolsExpanded).toBe(true);
    expect(snapshot.unreadCounts).toEqual({ "sub-1": 3 });
    expect(snapshot.windows.global).toHaveLength(MAX_RELOAD_ENTRIES_PER_WINDOW);
    expect(snapshot.windows.global[0]).toEqual({ kind: "system", text: "line-50" });
    expect(snapshot.windows.global[199]).toEqual({ kind: "system", text: "line-249" });
    expect(snapshot.windows["sub-1"]).toHaveLength(1);
  });

  it("saves and consumes snapshot once via SuperAgentStore KV (one-shot restore)", () => {
    const store = new SuperAgentStore(":memory:");
    const snapshot = buildReloadSnapshot({
      activeWindow: "root",
      toolsExpanded: false,
      unreadCounts: new Map([["sub-2", 2]]),
      windowEntries: new Map([
        ["global", [{ kind: "system", text: "hello" }]],
        ["root", [{ kind: "user", target: "root", text: "status?" }]]
      ])
    });

    saveReloadSnapshot(store, snapshot);
    expect(store.getKv(RELOAD_SNAPSHOT_KV_KEY)).toBeDefined();

    // First consume returns the snapshot and deletes it from KV
    const first = consumeReloadSnapshot(store);
    expect(first).toBeDefined();
    expect(first!.activeWindow).toBe("root");
    expect(first!.windows.root).toHaveLength(1);
    expect(first!.unreadCounts).toEqual({ "sub-2": 2 });

    // Second consume returns undefined (so /exit + fresh start starts clean)
    const second = consumeReloadSnapshot(store);
    expect(second).toBeUndefined();
    expect(store.getKv(RELOAD_SNAPSHOT_KV_KEY)).toBeUndefined();

    // Corrupt snapshot is safely ignored and deleted
    store.setKv(RELOAD_SNAPSHOT_KV_KEY, { version: 999, bad: true });
    expect(consumeReloadSnapshot(store)).toBeUndefined();
    expect(store.getKv(RELOAD_SNAPSHOT_KV_KEY)).toBeUndefined();

    store.close();
  });
});
