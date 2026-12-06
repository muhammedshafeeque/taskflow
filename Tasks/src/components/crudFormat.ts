export function get(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

export function fmtDate(v: unknown, withTime = false): string {
  if (!v) return '—';
  const d = new Date(String(v));
  if (Number.isNaN(+d)) return '—';
  return withTime ? d.toLocaleString() : d.toLocaleDateString();
}
