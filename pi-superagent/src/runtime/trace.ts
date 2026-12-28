import fs from "node:fs";

export type ToolActivityPhase = "start" | "update" | "end";

export interface AgentToolActivityEvent {
  agentId: string;
  toolCallId: string;
  toolName: string;
  phase: ToolActivityPhase;
  args?: unknown;
  argsSummary?: string;
  partialOutput?: string;
  outputPreview?: string;
  details?: unknown;
  isError?: boolean;
  durationMs?: number;
  timestamp: string;
}

export type AgentTraceEvent =
  | {
      kind: "prompt";
      agentId: string;
      text: string;
      source: "human" | "parent" | "system" | "timer" | "agent";
      timestamp: string;
    }
  | {
      kind: "thinking";
      agentId: string;
      text: string;
      timestamp: string;
    }
  | {
      kind: "assistant_text";
      agentId: string;
      text: string;
      timestamp: string;
    }
  | {
      kind: "error";
      agentId: string;
      message: string;
      timestamp: string;
    }
  | {
      kind: "tool_start";
      agentId: string;
      toolCallId: string;
      toolName: string;
      args?: unknown;
      argsSummary: string;
      timestamp: string;
    }
  | {
      kind: "tool_update";
      agentId: string;
      toolCallId: string;
      toolName: string;
      partialOutput: string;
      timestamp: string;
    }
  | {
      kind: "tool_end";
      agentId: string;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs?: number;
      outputPreview: string;
      details?: unknown;
      timestamp: string;
    };

function truncateInline(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Produces a concise, readable one-line summary of a tool call's arguments
 * suitable for live TUI execution traces.
 */
export function formatToolArgsSummary(toolName: string, args: unknown): string {
  const obj = asRecord(args);
  if (!obj) {
    if (typeof args === "string" && args.trim()) {
      return truncateInline(args, 140);
    }
    return "";
  }

  switch (toolName) {
    case "bash": {
      const cmd = typeof obj.command === "string" ? obj.command : "";
      return cmd ? truncateInline(cmd, 140) : "";
    }
    case "read": {
      const p = typeof obj.path === "string" ? obj.path : "";
      const offset = typeof obj.offset === "number" ? `:${obj.offset}` : "";
      const limit = typeof obj.limit === "number" ? `+${obj.limit}` : "";
      return p ? truncateInline(`${p}${offset}${limit}`, 140) : "";
    }
    case "edit": {
      const p = typeof obj.path === "string" ? obj.path : "";
      const editsCount = Array.isArray(obj.edits) ? ` (${obj.edits.length} edit${obj.edits.length === 1 ? "" : "s"})` : "";
      return p ? truncateInline(`${p}${editsCount}`, 140) : "";
    }
    case "write": {
      const p = typeof obj.path === "string" ? obj.path : "";
      const len = typeof obj.content === "string" ? ` (${obj.content.length} chars)` : "";
      return p ? truncateInline(`${p}${len}`, 140) : "";
    }
    case "grep": {
      const pat = typeof obj.pattern === "string" ? `/${obj.pattern}/` : "";
      const p = typeof obj.path === "string" ? ` in ${obj.path}` : "";
      const glob = typeof obj.glob === "string" ? ` (${obj.glob})` : "";
      return truncateInline(`${pat}${p}${glob}`, 140);
    }
    case "find": {
      const pat = typeof obj.pattern === "string" ? obj.pattern : "";
      const p = typeof obj.path === "string" ? ` in ${obj.path}` : "";
      return truncateInline(`${pat}${p}`, 140);
    }
    case "ls": {
      const p = typeof obj.path === "string" ? obj.path : ".";
      return truncateInline(p, 140);
    }
    case "sa_spawn_agent": {
      const name = typeof obj.name === "string" ? obj.name : typeof obj.blueprintId === "string" ? obj.blueprintId : "agent";
      const task = typeof obj.task === "string" ? `: ${obj.task}` : "";
      return truncateInline(`${name}${task}`, 140);
    }
    case "sa_steer_agent": {
      const target = typeof obj.targetAgentId === "string" ? `@${obj.targetAgentId}` : "";
      const msg = typeof obj.message === "string" ? ` ${obj.message}` : "";
      return truncateInline(`${target}${msg}`, 140);
    }
    case "sa_report": {
      const kind = typeof obj.kind === "string" ? `[${obj.kind}] ` : "";
      const summary = typeof obj.summary === "string" ? obj.summary : "";
      return truncateInline(`${kind}${summary}`, 140);
    }
    case "sa_docker_sim": {
      const cmd = typeof obj.command === "string" ? obj.command : "";
      return truncateInline(cmd, 140);
    }
    case "sa_memory_read":
    case "sa_memory_write":
    case "sa_memory_delete": {
      const section = typeof obj.section === "string" ? obj.section : "";
      const topic = typeof obj.topic === "string" ? `/${obj.topic}` : "";
      return truncateInline(`${section}${topic}`, 140);
    }
    case "codemode": {
      const code =
        typeof obj.code === "string"
          ? obj.code
          : typeof obj.script === "string"
            ? obj.script
            : "";
      return code ? truncateInline(code, 140) : "";
    }
    case "sa_request_approval": {
      const action = typeof obj.action === "string" ? obj.action : "";
      const reason = typeof obj.reason === "string" ? `: ${obj.reason}` : "";
      return truncateInline(`${action}${reason}`, 140);
    }
    case "sa_handback": {
      const reason = typeof obj.reason === "string" ? obj.reason : "";
      return truncateInline(reason, 140);
    }
    default: {
      const keys = Object.keys(obj);
      if (keys.length === 0) return "";
      const parts: string[] = [];
      for (const key of keys.slice(0, 4)) {
        const val = obj[key];
        if (typeof val === "string") {
          parts.push(`${key}=${truncateInline(val, 48)}`);
        } else if (typeof val === "number" || typeof val === "boolean") {
          parts.push(`${key}=${String(val)}`);
        } else if (Array.isArray(val)) {
          parts.push(`${key}=[${val.length}]`);
        } else if (val && typeof val === "object") {
          parts.push(`${key}={…}`);
        }
      }
      return truncateInline(parts.join(" "), 140);
    }
  }
}

/**
 * Extracts a multi-line preview from a Pi tool result or partialResult payload.
 */
export function extractToolResultPreview(
  result: unknown,
  maxLines = 40,
  maxChars = 4000
): string {
  if (result == null) return "";

  let rawText = "";
  if (typeof result === "string") {
    rawText = result;
  } else {
    const obj = asRecord(result);
    if (obj && Array.isArray(obj.content)) {
      const textParts: string[] = [];
      for (const block of obj.content) {
        const b = asRecord(block);
        if (b && b.type === "text" && typeof b.text === "string") {
          textParts.push(b.text);
        }
      }
      rawText = textParts.join("\n");
    } else if (obj && typeof obj.text === "string") {
      rawText = obj.text;
    } else if (obj && typeof obj.error === "string") {
      rawText = obj.error;
    } else {
      try {
        rawText = JSON.stringify(result);
      } catch {
        rawText = String(result);
      }
    }
  }

  const trimmed = rawText.trim();
  if (!trimmed) return "";

  const allLines = trimmed.split(/\r?\n/);
  const kept: string[] = [];
  let charBudget = maxChars;

  for (let i = 0; i < allLines.length && kept.length < maxLines; i++) {
    const line = allLines[i].replace(/\t/g, "  ");
    if (line.length <= charBudget) {
      kept.push(line);
      charBudget -= line.length + 1;
    } else {
      if (charBudget > 8) {
        kept.push(`${line.slice(0, charBudget - 1)}…`);
      }
      charBudget = 0;
      break;
    }
  }

  const remainingLines = allLines.length - kept.length;
  if (remainingLines > 0) {
    kept.push(`… (+${remainingLines} more line${remainingLines === 1 ? "" : "s"})`);
  }

  return kept.join("\n");
}

/**
 * Extracts compact structured details (e.g. edit diffs, truncation metadata) from a Pi tool result.
 */
export function extractToolResultDetails(result: unknown): Record<string, unknown> | undefined {
  const obj = asRecord(result);
  if (!obj) return undefined;
  const details = asRecord(obj.details);
  if (!details) return undefined;

  const kept: Record<string, unknown> = {};
  if (typeof details.diff === "string" && details.diff.length > 0) {
    kept.diff =
      details.diff.length > 12000
        ? `${details.diff.slice(0, 12000)}\n… (diff truncated)`
        : details.diff;
  }
  if (typeof details.firstChangedLine === "number") {
    kept.firstChangedLine = details.firstChangedLine;
  }
  if (details.truncation && typeof details.truncation === "object") {
    kept.truncation = details.truncation;
  }
  if (typeof details.fullOutputPath === "string") {
    kept.fullOutputPath = details.fullOutputPath;
  }
  if (typeof details.fullOutputError === "string") {
    kept.fullOutputError = details.fullOutputError;
  }
  if (details.matchLimitReached !== undefined) {
    kept.matchLimitReached = details.matchLimitReached;
  }
  if (details.resultLimitReached !== undefined) {
    kept.resultLimitReached = details.resultLimitReached;
  }
  if (typeof details.linesTruncated === "boolean") {
    kept.linesTruncated = details.linesTruncated;
  }

  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * Extracts plain text from an AgentMessage's content field (string or content-block array).
 */
export function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (b && b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n");
}

/**
 * Extracts thinking/reasoning text from an assistant AgentMessage's content blocks.
 */
export function extractThinkingText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (b && b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
      parts.push(b.thinking.trim());
    }
  }
  return parts.join("\n\n");
}

/** Only retry a filtered request that produced no text, reasoning, tools or other payload. */
export function isEmptyContentFilterError(message: unknown): boolean {
  const msg = asRecord(message);
  if (msg?.stopReason !== "error") return false;
  const filtered = msg.rawStopReason === "content_filter" ||
    (typeof msg.errorMessage === "string" && /content_filter/i.test(msg.errorMessage));
  if (!filtered) return false;
  const usage = asRecord(msg.usage);
  if (usage?.output || usage?.reasoning) return false;
  const content = msg.content;
  if (content == null || content === "") return true;
  return Array.isArray(content) && content.every((block) => {
    const b = asRecord(block);
    return b?.type === "text" && b.text === "" && !b.textSignature;
  });
}

/**
 * Extracts an error message if an assistant message ended with stopReason === "error".
 */
export function extractAssistantError(message: unknown): string | undefined {
  const msg = asRecord(message);
  if (!msg) return undefined;
  if (msg.stopReason === "error") {
    if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
      return msg.errorMessage.trim();
    }
    if (msg.rawStopReason === "content_filter") return "Provider finish_reason: content_filter";
    return "Assistant turn ended with an error.";
  }
  return undefined;
}

/**
 * Replays recent execution trace events from a Pi Runtime session JSONL file on disk.
 * Never throws on missing or malformed lines.
 */
export function replayTraceFromSessionFile(
  agentId: string,
  sessionFile: string,
  maxEvents = 200
): AgentTraceEvent[] {
  if (!sessionFile || !fs.existsSync(sessionFile)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(sessionFile, "utf8");
  } catch {
    return [];
  }

  const events: AgentTraceEvent[] = [];
  let filteredParent: string | undefined;
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!parsed || parsed.type !== "message") continue;

    const timestamp = typeof parsed.timestamp === "string" ? parsed.timestamp : new Date().toISOString();
    const msg = asRecord(parsed.message);
    if (!msg) continue;

    const role = msg.role;
    // Pi keeps abandoned leaves in JSONL. A retry writes a sibling assistant
    // response, so don't resurrect the previous empty failure on trace replay.
    if (role === "assistant" && filteredParent && parsed.parentId === filteredParent && events.at(-1)?.kind === "error") {
      events.pop();
    }
    filteredParent = role === "assistant" && typeof parsed.parentId === "string" && isEmptyContentFilterError(msg)
      ? parsed.parentId : undefined;
    if (role === "user") {
      const text = extractMessageText(msg.content).trim();
      if (text) {
        events.push({
          kind: "prompt",
          agentId,
          text,
          source: "human",
          timestamp
        });
      }
    } else if (role === "assistant") {
      const content = msg.content;
      if (Array.isArray(content)) {
        const textParts: string[] = [];
        const flushText = () => {
          if (textParts.length > 0) {
            events.push({
              kind: "assistant_text",
              agentId,
              text: textParts.join("\n").trim(),
              timestamp
            });
            textParts.length = 0;
          }
        };

        for (const block of content) {
          const b = asRecord(block);
          if (!b) continue;
          if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
            flushText();
            events.push({
              kind: "thinking",
              agentId,
              text: b.thinking.trim(),
              timestamp
            });
          } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            textParts.push(b.text);
          } else if (b.type === "toolCall" || b.type === "tool_use") {
            flushText();
            const toolCallId = typeof b.id === "string" ? b.id : `call_${events.length}`;
            const toolName = typeof b.name === "string" ? b.name : "tool";
            const args = b.arguments ?? b.input;
            events.push({
              kind: "tool_start",
              agentId,
              toolCallId,
              toolName,
              args,
              argsSummary: formatToolArgsSummary(toolName, args),
              timestamp
            });
          }
        }
        flushText();
      } else if (typeof content === "string" && content.trim()) {
        events.push({
          kind: "assistant_text",
          agentId,
          text: content.trim(),
          timestamp
        });
      }

      const errorMsg = extractAssistantError(msg);
      if (errorMsg) {
        events.push({
          kind: "error",
          agentId,
          message: errorMsg,
          timestamp
        });
      }
    } else if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : `call_${events.length}`;
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
      const isError = Boolean(msg.isError);
      const outputPreview = extractToolResultPreview({ content: msg.content });
      const details = extractToolResultDetails({ details: msg.details });
      events.push({
        kind: "tool_end",
        agentId,
        toolCallId,
        toolName,
        isError,
        outputPreview,
        details,
        timestamp
      });
    }
  }

  return events.length > maxEvents ? events.slice(-maxEvents) : events;
}
