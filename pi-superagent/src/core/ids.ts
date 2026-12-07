import crypto from "node:crypto";

export function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

export function slugify(input: string, maxLen = 28): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return cleaned || "task";
}

export function nowIso(): string {
  return new Date().toISOString();
}
