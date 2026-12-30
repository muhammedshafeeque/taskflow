/**
 * "Give this permission to someone" links (AUT-281): a setup item sends people to Users with `?grant=` naming the
 * permissions to grant, and each person's permissions page then opens filtered to them with `?filter=`.
 */
const CODE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;

/** The permission codes a `grant` query value names; anything that isn't a permission code is dropped. */
export function grantCodes(value: string | null): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map((c) => c.trim()).filter((c) => CODE.test(c)))];
}

/** A filter that shows all the given codes in the permission list: the code itself, or the part they share. */
export function grantFilter(codes: readonly string[]): string {
  if (codes.length <= 1) return codes[0] ?? '';
  const parts = codes.map((c) => c.split('.'));
  const shared: string[] = [];
  for (let i = 0; parts.every((p) => i < p.length - 1 && p[i] === parts[0][i]); i++) shared.push(parts[0][i]);
  return shared.length ? `${shared.join('.')}.` : '';
}

/** A person's permissions page, filtered to the codes being granted when there are any. */
export function permissionsHref(userId: string, codes: readonly string[]): string {
  const filter = grantFilter(codes);
  return `/users/${userId}/permissions${filter ? `?filter=${encodeURIComponent(filter)}` : ''}`;
}
