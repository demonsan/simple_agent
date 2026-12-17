import { createHash } from "node:crypto";

export const PROGRESS_CLASSES = ["advanced", "unchanged", "blocked", "exploration_exhausted", "no_followup"] as const;
export type ProgressClass = typeof PROGRESS_CLASSES[number];
export const PROGRESS_REPEAT_THRESHOLD = 2;

export interface ProgressObservationOptions {
  progressClass?: ProgressClass;
  /** Selected top-level details keys. Omit to fingerprint all details. */
  fingerprintKeys?: string[];
}

export interface ProgressObservation {
  fingerprint: string;
  identicalStreak: number;
  unchangedStreak: number;
  repeatFuseTriggered: boolean;
}

function normalizeText(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/gu, " ");
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "string") return normalizeText(value);
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().flatMap((key) => {
      const entry = (value as Record<string, unknown>)[key];
      return entry === undefined ? [] : [[key, normalizeValue(entry)]];
    }));
  }
  return value;
}

export function computeProgressFingerprint(
  kind: string,
  summary: string,
  details?: Record<string, unknown>,
  options: ProgressObservationOptions = {}
): string {
  const keys = options.fingerprintKeys;
  const selected = details && keys !== undefined
    ? Object.fromEntries([...new Set(keys)].filter((key) => Object.hasOwn(details, key)).map((key) => [key, details[key]]))
    : details;
  return createHash("sha256")
    .update(JSON.stringify([kind, options.progressClass ?? null, normalizeText(summary), normalizeValue(selected ?? {})]))
    .digest("hex").slice(0, 16);
}

export function observeProgress(
  fingerprint: string,
  progressClass: ProgressClass | undefined,
  previous?: ProgressObservation
): ProgressObservation {
  const identicalStreak = previous?.fingerprint === fingerprint ? previous.identicalStreak + 1 : 1;
  const unchangedStreak = progressClass === "unchanged" ? (previous?.unchangedStreak ?? 0) + 1 : 0;
  const tripped = Math.max(identicalStreak, unchangedStreak) >= PROGRESS_REPEAT_THRESHOLD;
  const alreadyTripped = Math.max(previous?.identicalStreak ?? 0, previous?.unchangedStreak ?? 0) >= PROGRESS_REPEAT_THRESHOLD;
  // Escalate once per stall; an observation that breaks both streaks rearms the fuse.
  return { fingerprint, identicalStreak, unchangedStreak, repeatFuseTriggered: tripped && !alreadyTripped };
}
