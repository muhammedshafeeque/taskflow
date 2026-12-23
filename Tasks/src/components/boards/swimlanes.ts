import type { BoardSwimlane, Issue } from '../../lib/api';

/**
 * Board swimlanes (AUT-124): which row a card sits in, the rows a board shows, and what a card changes when it is
 * dragged into another row.
 */
export const NO_LANE = '__none__';

export interface Lane {
  key: string;
  label: string;
  issues: Issue[];
}

export function laneKeyOf(issue: Issue, by: BoardSwimlane): string {
  if (by === 'assignee') return issue.assignee?._id ?? NO_LANE;
  if (by === 'parent') {
    const p = issue.parent;
    if (!p) return NO_LANE;
    return typeof p === 'object' ? p._id : p;
  }
  if (by === 'priority') return issue.priority || NO_LANE;
  return NO_LANE;
}

function laneLabelOf(issue: Issue, by: BoardSwimlane): string {
  if (by === 'assignee') return issue.assignee?.name ?? 'Unassigned';
  if (by === 'parent') {
    const p = issue.parent;
    if (!p) return 'No epic or parent';
    return typeof p === 'object' ? `${p.key} ${p.title}` : 'Parent';
  }
  if (by === 'priority') return issue.priority || 'No priority';
  return '';
}

/**
 * The rows for these cards, each holding its cards in their current order. Assignees and parents are sorted by
 * name with "nobody" last; priorities follow the project's order, highest first.
 */
export function buildLanes(issues: Issue[], by: BoardSwimlane, priorityOrder: string[] = []): Lane[] {
  if (by === 'none') return [{ key: NO_LANE, label: '', issues }];
  const lanes = new Map<string, Lane>();
  for (const issue of issues) {
    const key = laneKeyOf(issue, by);
    const lane = lanes.get(key) ?? { key, label: laneLabelOf(issue, by), issues: [] };
    lane.issues.push(issue);
    lanes.set(key, lane);
  }
  const rank = (l: Lane) => {
    if (by !== 'priority') return 0;
    const i = priorityOrder.indexOf(l.key);
    return i < 0 ? Number.MAX_SAFE_INTEGER : -i;
  };
  return [...lanes.values()].sort((a, b) => {
    if (a.key === NO_LANE) return 1;
    if (b.key === NO_LANE) return -1;
    return rank(a) - rank(b) || a.label.localeCompare(b.label);
  });
}

/** The field change for moving a card into another row, or null when the row can't be set by moving (no priority). */
export function lanePatch(by: BoardSwimlane, laneKey: string): { assignee?: string; parent?: string | null; priority?: string } | null {
  if (by === 'assignee') return { assignee: laneKey === NO_LANE ? '' : laneKey };
  if (by === 'parent') return { parent: laneKey === NO_LANE ? null : laneKey };
  if (by === 'priority') return laneKey === NO_LANE ? null : { priority: laneKey };
  return null;
}

const LANE_PREFIX = 'lane:';
/** Drop-area id for one column inside one row. */
export const laneCellId = (laneKey: string, statusId: string) => `${LANE_PREFIX}${encodeURIComponent(laneKey)}|${statusId}`;

export function parseLaneCellId(id: string): { laneKey: string; statusId: string } | null {
  if (!id.startsWith(LANE_PREFIX)) return null;
  const rest = id.slice(LANE_PREFIX.length);
  const bar = rest.indexOf('|');
  if (bar < 0) return null;
  return { laneKey: decodeURIComponent(rest.slice(0, bar)), statusId: rest.slice(bar + 1) };
}

/** How a column's card count stands against its limits. */
export function wipState(count: number, min?: number | null, max?: number | null): 'over' | 'under' | 'ok' {
  if (max != null && count > max) return 'over';
  if (min != null && count < min) return 'under';
  return 'ok';
}
