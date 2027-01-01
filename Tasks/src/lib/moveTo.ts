/** Move one id to where another one is, keeping the rest in order. */
export function moveTo(ids: string[], from: string, to: string): string[] {
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  if (a < 0 || b < 0 || a === b) return ids;
  const next = ids.slice();
  next.splice(a, 1);
  next.splice(b, 0, from);
  return next;
}
