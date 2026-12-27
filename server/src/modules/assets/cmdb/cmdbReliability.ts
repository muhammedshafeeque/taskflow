/**
 * Reliability figures for one item from the incidents raised on it (AUT-208).
 * MTTR: average hours from an incident being opened to it being resolved, over resolved ones.
 * MTBF: average hours between the start of one incident and the start of the next.
 */
export function reliability(incidents: Array<{ createdAt: Date | string; resolvedAt?: Date | string | null }>): {
  incidents: number;
  resolved: number;
  mttrHours: number | null;
  mtbfHours: number | null;
} {
  const H = 60 * 60 * 1000;
  const rows = incidents.map((i) => ({ start: new Date(i.createdAt).getTime(), end: i.resolvedAt ? new Date(i.resolvedAt).getTime() : null })).sort((a, b) => a.start - b.start);
  const done = rows.filter((r) => r.end !== null && (r.end as number) >= r.start);
  const mttr = done.length ? done.reduce((s, r) => s + ((r.end as number) - r.start), 0) / done.length / H : null;
  const gaps = rows.slice(1).map((r, i) => r.start - rows[i].start);
  const mtbf = gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length / H : null;
  const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
  return { incidents: rows.length, resolved: done.length, mttrHours: round1(mttr), mtbfHours: round1(mtbf) };
}

/** Item keys and asset tags written in a text, such as "CI-0012" or "AST-0007" in an email subject. */
export function keysInText(text: string): { ciKeys: string[]; assetTags: string[] } {
  const up = String(text ?? '').toUpperCase();
  const ciKeys = [...new Set(up.match(/\bCI-\d{1,8}\b/g) ?? [])];
  const assetTags = [...new Set(up.match(/\bAST-\d{1,8}\b/g) ?? [])];
  return { ciKeys, assetTags };
}

/** Hostnames from a list that appear in a text as whole words (web-01 in "web-01 is down", not in "web-010"). */
export function hostnamesInText(text: string, hostnames: string[]): string[] {
  const t = String(text ?? '').toLowerCase();
  return [...new Set(hostnames.filter((h) => h && h.length >= 3 && new RegExp(`(^|[^a-z0-9.-])${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`).test(t)))];
}
