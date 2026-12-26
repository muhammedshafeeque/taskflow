/** AUT-188: the org chart's nodes as a tree, and whether a move would make someone report to their own report. */
export type OrgNode = {
  id: string;
  name: string;
  designation?: string;
  level?: string | null;
  department?: string;
  managerId: string | null;
  avatarUrl?: string | null;
  open?: boolean;
  reports: number;
};
export type OrgTree = OrgNode & { children: OrgTree[] };

export function buildTree(nodes: OrgNode[], roots: string[]): OrgTree[] {
  const kids = new Map<string, OrgNode[]>();
  for (const n of nodes) if (n.managerId) kids.set(n.managerId, [...(kids.get(n.managerId) ?? []), n]);
  const seen = new Set<string>();
  const grow = (n: OrgNode): OrgTree => {
    seen.add(n.id);
    const children = (kids.get(n.id) ?? [])
      .filter((c) => !seen.has(c.id))
      .sort((a, b) => Number(Boolean(a.open)) - Number(Boolean(b.open)) || a.name.localeCompare(b.name))
      .map(grow);
    return { ...n, children };
  };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return roots.map((r) => byId.get(r)).filter((n): n is OrgNode => Boolean(n)).map(grow);
}

/** Moving `who` under `to` is allowed unless `to` is `who` or someone below them, or `who` is an open position. */
export function canMove(nodes: OrgNode[], who: string, to: string): boolean {
  if (who === to || who.startsWith('open:') || to.startsWith('open:')) return false;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let cur = byId.get(to);
  for (let i = 0; cur && i < 50; i++) {
    if (cur.managerId === who) return false;
    cur = cur.managerId ? byId.get(cur.managerId) : undefined;
  }
  return byId.has(who) && byId.has(to);
}
