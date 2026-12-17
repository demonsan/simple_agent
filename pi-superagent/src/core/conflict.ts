import path from "node:path";
import type { ScopeLease } from "./model.js";

/**
 * Normalize a relative glob/path pattern for deterministic overlap checks.
 */
export function normalizePattern(raw: string): string {
  let p = raw.trim().replace(/\\/g, "/");
  p = p.replace(/^\.\//, "");
  p = p.replace(/\/+/g, "/");
  p = p.replace(/\/$/, "");
  if (p === "" || p === ".") return "**";
  return p;
}

function splitSegments(pattern: string): string[] {
  return normalizePattern(pattern).split("/").filter(Boolean);
}

function segmentOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*" || a === "**" || b === "**") return true;
  if (a === b) return true;
  if (!a.includes("*") && !b.includes("*")) return false;
  // Simple glob-to-regex check when one side has wildcard
  const toRegex = (s: string) =>
    new RegExp("^" + s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
  if (a.includes("*") && !b.includes("*")) return toRegex(a).test(b);
  if (b.includes("*") && !a.includes("*")) return toRegex(b).test(a);
  // Both contain wildcards: conservatively check prefix/suffix compatibility
  const aParts = a.split("*");
  const bParts = b.split("*");
  const prefixA = aParts[0] ?? "";
  const prefixB = bParts[0] ?? "";
  if (prefixA && prefixB && !prefixA.startsWith(prefixB) && !prefixB.startsWith(prefixA)) {
    return false;
  }
  const suffixA = aParts[aParts.length - 1] ?? "";
  const suffixB = bParts[bParts.length - 1] ?? "";
  if (suffixA && suffixB && !suffixA.endsWith(suffixB) && !suffixB.endsWith(suffixA)) {
    return false;
  }
  return true;
}

/**
 * Conservatively determine whether two path/glob patterns can match any common file.
 * Handles exact files, directory prefixes (treated as recursive), `*`, and `**`.
 */
export function patternsOverlap(rawA: string, rawB: string): boolean {
  const segA = splitSegments(rawA);
  const segB = splitSegments(rawB);

  const memo = new Map<string, boolean>();

  function dfs(i: number, j: number): boolean {
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    if (i === segA.length && j === segB.length) return true;
    // If one side ended and did not contain a file extension wildcard, treat directory prefix as recursive
    if (i === segA.length) {
      const lastA = segA[segA.length - 1];
      const res = lastA === "**" || !lastA?.includes(".");
      memo.set(key, res);
      return res;
    }
    if (j === segB.length) {
      const lastB = segB[segB.length - 1];
      const res = lastB === "**" || !lastB?.includes(".");
      memo.set(key, res);
      return res;
    }

    const a = segA[i];
    const b = segB[j];
    let res = false;

    if (a === "**") {
      res = dfs(i + 1, j) || dfs(i, j + 1);
    } else if (b === "**") {
      res = dfs(i, j + 1) || dfs(i + 1, j);
    } else if (segmentOverlap(a, b)) {
      res = dfs(i + 1, j + 1);
    }

    memo.set(key, res);
    return res;
  }

  return dfs(0, 0);
}

export interface ConflictDetail {
  lease: ScopeLease;
  requestedPattern: string;
  existingPattern: string;
}

export interface ScopeConflictReport {
  hasWriteConflict: boolean;
  blockingConflicts: ConflictDetail[];
  advisoryOverlaps: ConflictDetail[];
}

export function isScopeLeaseCurrent(lease: ScopeLease, now: number): boolean {
  return lease.active && (lease.expiresAt == null || lease.expiresAt >= now);
}

export function detectScopeConflicts(
  repoRoot: string,
  requestedPatterns: string[],
  mode: "write" | "read",
  activeLeases: ScopeLease[],
  excludeAgentIds?: string | string[],
  now = Date.now()
): ScopeConflictReport {
  const canonicalRoot = path.resolve(repoRoot);
  const excluded = new Set(
    Array.isArray(excludeAgentIds) ? excludeAgentIds : excludeAgentIds ? [excludeAgentIds] : []
  );
  const blockingConflicts: ConflictDetail[] = [];
  const advisoryOverlaps: ConflictDetail[] = [];

  for (const lease of activeLeases) {
    if (!isScopeLeaseCurrent(lease, now)) continue;
    if (excluded.has(lease.agentId)) continue;
    if (path.resolve(lease.repoRoot) !== canonicalRoot) continue;

    for (const reqPat of requestedPatterns) {
      for (const exPat of lease.patterns) {
        if (patternsOverlap(reqPat, exPat)) {
          const detail: ConflictDetail = {
            lease,
            requestedPattern: normalizePattern(reqPat),
            existingPattern: normalizePattern(exPat)
          };
          if (mode === "write" && lease.mode === "write") {
            blockingConflicts.push(detail);
          } else {
            advisoryOverlaps.push(detail);
          }
        }
      }
    }
  }

  return {
    hasWriteConflict: blockingConflicts.length > 0,
    blockingConflicts,
    advisoryOverlaps
  };
}
