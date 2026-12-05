// Pure helpers for names that end up as Windows directory and git branch names.

const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/** A device name Windows refuses as a file or directory name (with or without extension, any case). */
export const isReservedWindowsName = (name: string): boolean => RESERVED.has(name.split('.')[0]!.toLowerCase());

/** FNV-1a 32-bit, 8 hex digits: a stable disambiguator, not a security hash. */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** One path segment that is safe on Windows: no forbidden characters, no trailing dot/space, not a device name. */
export function safeSegment(raw: string): string {
  let s = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '');
  if (s === '' || s === '.' || s === '..') s = '_';
  if (isReservedWindowsName(s)) s = `_${s}`;
  return s;
}
