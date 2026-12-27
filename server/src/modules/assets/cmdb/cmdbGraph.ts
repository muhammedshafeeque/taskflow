import type { CiRelationKind } from './cmdb.models';

/**
 * Impact through CI relations (AUT-207). Edges read from → to:
 *  - "A runs_on B" and "A depends_on B": when B fails, A is affected.
 *  - "A part_of S": when A fails, the whole S is affected.
 *  - "A connects_to B" is shown but does not carry impact on its own.
 */
export type Edge = { from: string; to: string; kind: CiRelationKind };

/** One step: who is affected when `id` fails. */
function affectedBy(id: string, edges: Edge[]): string[] {
  const out: string[] = [];
  for (const e of edges) {
    if ((e.kind === 'runs_on' || e.kind === 'depends_on') && e.to === id) out.push(e.from);
    if (e.kind === 'part_of' && e.from === id) out.push(e.to);
  }
  return out;
}

/** One step: what `id` needs to work. */
function needs(id: string, edges: Edge[]): string[] {
  const out: string[] = [];
  for (const e of edges) {
    if ((e.kind === 'runs_on' || e.kind === 'depends_on') && e.from === id) out.push(e.to);
    if (e.kind === 'part_of' && e.to === id) out.push(e.from);
  }
  return out;
}

function walk(start: string, edges: Edge[], step: (id: string, edges: Edge[]) => string[], maxDepth: number): Array<{ id: string; depth: number; via: string }> {
  const seen = new Map<string, { depth: number; via: string }>();
  let frontier = [start];
  for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of step(id, edges)) {
        if (n === start || seen.has(n)) continue;
        seen.set(n, { depth, via: id });
        next.push(n);
      }
    }
    frontier = next;
  }
  return [...seen.entries()].map(([id, v]) => ({ id, ...v }));
}

/** Everything affected, directly or through others, when `start` fails ("downstream"). Cycles are safe. */
export function downstreamOf(start: string, edges: Edge[], maxDepth = 10) {
  return walk(start, edges, affectedBy, maxDepth);
}

/** Everything `start` relies on, directly or through others ("upstream"). */
export function upstreamOf(start: string, edges: Edge[], maxDepth = 10) {
  return walk(start, edges, needs, maxDepth);
}

/** Would adding this edge make something rely on itself? connects_to never does. */
export function makesCycle(edges: Edge[], add: Edge): boolean {
  if (add.kind === 'connects_to') return false;
  if (add.from === add.to) return true;
  const [dependent, dependency] = add.kind === 'part_of' ? [add.to, add.from] : [add.from, add.to];
  return upstreamOf(dependency, edges, 50).some((n) => n.id === dependent);
}
