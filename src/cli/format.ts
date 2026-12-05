// Plain-text rendering for the CLI. Columns are padded by code points, not bytes (Chinese titles stay readable).

export function table(headers: string[], rows: string[][]): string {
  const width = (s: string): number => [...s].length;
  const cols = headers.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const line = (cells: string[]): string => cells.map((c, i) => c + ' '.repeat(Math.max(0, cols[i]! - width(c)))).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

export const when = (ms: number | null | undefined): string => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '-');

export const clip = (s: string, n = 60): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : one;
};

export const json = (v: unknown): string => JSON.stringify(v, null, 2);
