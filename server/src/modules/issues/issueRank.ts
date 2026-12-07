/**
 * Manual priority order of issues (AUT-75).
 *
 * Each issue has a numeric `rank`; within a project, lower ranks come first and ties are broken by `_id`. The
 * order is project-wide, so moving an issue in a filtered list, a board column or the backlog moves it in all of
 * them. A move gives the issue a rank between its new neighbours; when there is no room left between two ranks
 * the project's ranks are renumbered first.
 */
import mongoose from 'mongoose';
import { Issue, ISSUE_RANK_STEP } from './issue.model';
import { ApiError } from '../../utils/ApiError';
import { notifyProjectRefresh } from '../../websocket';

/** Sort used wherever issues are shown in rank order. */
export const RANK_SORT = { rank: 1, _id: 1 } as const;

export type RankMove =
  | { position: 'top' | 'bottom' }
  | { before: string }
  | { after: string };

type RankRow = { _id: mongoose.Types.ObjectId; rank?: number | null };

const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

/** Renumber every issue of a project in its current order, `ISSUE_RANK_STEP` apart. */
export async function rebalanceProjectRanks(projectId: string): Promise<number> {
  const rows = await Issue.find({ project: oid(projectId) }).sort(RANK_SORT).select('_id').lean();
  if (!rows.length) return 0;
  await Issue.bulkWrite(
    rows.map((r, i) => ({
      updateOne: { filter: { _id: r._id }, update: { $set: { rank: (i + 1) * ISSUE_RANK_STEP } }, timestamps: false },
    })),
    { ordered: false }
  );
  return rows.length;
}

/** The issue just before (`dir` -1) or after (`dir` 1) a ranked `anchor` in the project's order, skipping `skipId`. */
async function neighbour(projectId: string, anchor: RankRow & { rank: number }, dir: -1 | 1, skipId: string): Promise<RankRow | null> {
  const cmp = dir === 1 ? '$gt' : '$lt';
  const or = [{ rank: anchor.rank, _id: { [cmp]: anchor._id } }, { rank: { [cmp]: anchor.rank } }];
  return Issue.findOne({ project: oid(projectId), _id: { $ne: oid(skipId) }, $or: or })
    .sort(dir === 1 ? RANK_SORT : { rank: -1, _id: -1 })
    .select('_id rank')
    .lean<RankRow>();
}

/** A rank strictly between `lo` and `hi` (either may be missing), or null when there is no room. */
function between(lo: number | null | undefined, hi: number | null | undefined): number | null {
  const hasLo = typeof lo === 'number';
  const hasHi = typeof hi === 'number';
  if (!hasLo && !hasHi) return ISSUE_RANK_STEP;
  if (!hasLo) return (hi as number) - ISSUE_RANK_STEP;
  if (!hasHi) return (lo as number) + ISSUE_RANK_STEP;
  const mid = ((lo as number) + (hi as number)) / 2;
  return mid > (lo as number) && mid < (hi as number) ? mid : null;
}

async function computeRank(projectId: string, issueId: string, move: RankMove): Promise<number | null> {
  const project = oid(projectId);
  if ('position' in move) {
    const edge = await Issue.findOne({ project, _id: { $ne: oid(issueId) }, rank: { $ne: null } })
      .sort(move.position === 'top' ? RANK_SORT : { rank: -1, _id: -1 })
      .select('rank')
      .lean<RankRow>();
    if (!edge || typeof edge.rank !== 'number') return ISSUE_RANK_STEP;
    return move.position === 'top' ? edge.rank - ISSUE_RANK_STEP : edge.rank + ISSUE_RANK_STEP;
  }
  const anchorId = 'before' in move ? move.before : move.after;
  const anchor = await Issue.findOne({ _id: oid(anchorId), project }).select('_id rank').lean<RankRow>();
  if (!anchor) throw new ApiError(400, 'The issue to place it next to is not in the same project');
  if (typeof anchor.rank !== 'number') return null; // unranked data: renumber, then try again
  const ranked = anchor as RankRow & { rank: number };
  if ('before' in move) {
    const prev = await neighbour(projectId, ranked, -1, issueId);
    return between(prev?.rank, anchor.rank);
  }
  const next = await neighbour(projectId, ranked, 1, issueId);
  return between(anchor.rank, next?.rank);
}

/**
 * Move an issue in its project's order: to the top or bottom, or directly before or after another issue of the
 * same project. Returns the new rank. Permission to edit the issue is checked by the route.
 */
export async function moveIssueRank(issueId: string, move: RankMove): Promise<{ rank: number }> {
  if (!mongoose.Types.ObjectId.isValid(issueId)) throw new ApiError(404, 'Issue not found');
  const issue = await Issue.findById(issueId).select('_id project').lean();
  if (!issue) throw new ApiError(404, 'Issue not found');
  const projectId = String(issue.project);
  const anchorId = 'before' in move ? move.before : 'after' in move ? move.after : null;
  if (anchorId !== null) {
    if (!mongoose.Types.ObjectId.isValid(anchorId)) throw new ApiError(400, 'The issue to place it next to was not found');
    if (anchorId === issueId) throw new ApiError(400, 'An issue cannot be placed next to itself');
  }

  let rank = await computeRank(projectId, issueId, move);
  if (rank === null) {
    await rebalanceProjectRanks(projectId);
    rank = await computeRank(projectId, issueId, move);
    if (rank === null) throw new ApiError(409, 'Could not place the issue; try again');
  }
  await Issue.updateOne({ _id: issue._id }, { $set: { rank } }, { timestamps: false });
  notifyProjectRefresh(projectId);
  return { rank };
}

/**
 * Put the given issues in the given order without moving them relative to other issues: they swap the rank
 * slots they already hold (used by the older backlog-order endpoint). Issues must be in one project.
 */
export async function reorderWithinSlots(issueIds: string[], projectId: string): Promise<number> {
  let rows = await Issue.find({ _id: { $in: issueIds.map(oid) }, project: oid(projectId) })
    .sort(RANK_SORT)
    .select('_id rank')
    .lean<RankRow[]>();
  if (rows.some((r) => typeof r.rank !== 'number') || new Set(rows.map((r) => r.rank)).size !== rows.length) {
    await rebalanceProjectRanks(projectId);
    rows = await Issue.find({ _id: { $in: issueIds.map(oid) } }).sort(RANK_SORT).select('_id rank').lean<RankRow[]>();
  }
  const slots = rows.map((r) => r.rank as number);
  const known = new Set(rows.map((r) => String(r._id)));
  const ordered = issueIds.filter((id, i) => known.has(id) && issueIds.indexOf(id) === i);
  const ops = ordered.map((id, i) => ({
    updateOne: { filter: { _id: oid(id) }, update: { $set: { rank: slots[i] } }, timestamps: false },
  }));
  if (ops.length) await Issue.bulkWrite(ops, { ordered: false });
  return ops.length;
}
