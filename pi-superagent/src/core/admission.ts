import { createHash } from "node:crypto";
import type { AgentStatus, InboxEvent } from "./model.js";
import { isAgentActive } from "./model.js";

export type AdmissionDecision = "NORMAL_RUN" | "HEARTBEAT_SETTLED_SKIP" | "MONITOR_QUIET_SKIP" | "BLOCKED_WAIT" | "STOPPED_SKIP";
export type TimerCheckKind = "heartbeat" | "monitor";

export function scheduledCheckKind(label: string, checkKind?: TimerCheckKind): TimerCheckKind | undefined {
  if (checkKind) return checkKind;
  const words = label.replaceAll("_", " ");
  if (/\bheartbeat\b/i.test(words)) return "heartbeat";
  if (/\bmonitor\b/i.test(words)) return "monitor";
}

export function shouldRun(input: {
  status?: AgentStatus;
  event: Pick<InboxEvent, "kind" | "source" | "payload">;
  checkKind?: TimerCheckKind;
  snapshot?: string;
  lastSettledSnapshot?: string;
}): AdmissionDecision {
  const { status, event, checkKind, snapshot, lastSettledSnapshot } = input;
  if (!status || !isAgentActive(status)) return "STOPPED_SKIP";
  const interrupts = event.source === "human" || (event.kind === "steer" && event.payload.fromParent === true);
  if (!interrupts && (status === "paused" || (status === "waiting_approval" && event.kind !== "approval_response"))) {
    return "BLOCKED_WAIT";
  }
  if (event.kind === "timer" && checkKind && snapshot !== undefined && snapshot === lastSettledSnapshot) {
    return checkKind === "heartbeat" ? "HEARTBEAT_SETTLED_SKIP" : "MONITOR_QUIET_SKIP";
  }
  return "NORMAL_RUN";
}

export function computeAdmissionSnapshot(input: {
  children: Array<readonly [id: string, status: AgentStatus, updatedAt: string, lastReportAt: string | null]>;
  inboxCount: number;
  artifacts: Array<readonly [path: string, state: string | null]>;
}): string {
  const byId = (a: readonly [string, ...unknown[]], b: readonly [string, ...unknown[]]) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  return createHash("sha256").update(JSON.stringify([
    [...input.children].sort(byId), input.inboxCount, [...input.artifacts].sort(byId)
  ])).digest("hex");
}
