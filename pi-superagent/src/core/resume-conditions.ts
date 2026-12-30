import fs from "node:fs";
import path from "node:path";
import { isAgentActive, type AgentStatus } from "./model.js";

export type ResumeCondition =
  | { type: "agent_done" | "agent_idle"; target: string }
  | { type: "file_changed"; target: string }
  | { type: "resume_at"; target: string }; // canonical milliseconds

export interface ResumeWait {
  id: string;
  agentId: string;
  condition: ResumeCondition;
  message: string;
  status: "pending" | "fired" | "expired";
  createdAt: number;
  firedAt: number | null;
  baseline: string | null;
  conditionMet: boolean;
  metTurnId?: string;
}

export function parseResumeCondition(value: string, cwd: string): ResumeCondition {
  const separator = value.indexOf(":");
  const type = value.slice(0, separator);
  const target = value.slice(separator + 1).trim();
  if (separator < 1 || !target) throw new Error("A resume condition must specify a type and a target.");
  switch (type) {
    case "agent_done":
    case "agent_idle":
      return { type, target };
    case "file_changed":
      return { type, target: path.resolve(cwd, target) };
    case "resume_at": {
      const ms = /^-?\d+$/.test(target) ? Number(target) : /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(target) ? Date.parse(target) : NaN;
      if (!Number.isSafeInteger(ms) || !Number.isFinite(new Date(ms).getTime())) {
        throw new Error("resume_at requires an ISO date/time or a Unix timestamp in milliseconds.");
      }
      return { type, target: String(ms) };
    }
    default:
      throw new Error(`Unknown resume condition type: ${type}`);
  }
}

/** Null means absent; undefined means the state could not be determined. */
export function fileSignature(target: string): string | null | undefined {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
  }
}

export function isTerminalStatus(status: AgentStatus | undefined): boolean {
  return status !== undefined && !isAgentActive(status);
}

export function evaluateResumeCondition(wait: ResumeWait, now: number, currentFile?: string | null): boolean {
  switch (wait.condition.type) {
    case "agent_done":
    case "agent_idle":
      return wait.conditionMet;
    case "file_changed":
      return typeof currentFile === "string" && currentFile !== wait.baseline;
    case "resume_at":
      return Number(wait.condition.target) <= now;
  }
}
