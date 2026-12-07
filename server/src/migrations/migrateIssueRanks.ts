import mongoose from 'mongoose';
import { ISSUE_RANK_STEP } from '../modules/issues/issue.model';

const MARKER = 'issue-rank-v1';

type Row = { _id: mongoose.Types.ObjectId; sprint?: unknown; backlogOrder?: number | null; createdAt?: Date };

/**
 * One-time (AUT-75): give every issue a `rank` so lists, boards and the backlog share one priority order.
 * Per project, issues are ranked oldest first; issues in the backlog keep the order they had there (the old
 * `backlogOrder`, unordered ones first, as the backlog showed them), using the backlog issues' own slots.
 */
export async function migrateIssueRanksIfNeeded(): Promise<{ projects: number; issues: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { projects: 0, issues: 0 };
  const col = db.collection('issues');
  const projectIds = await col.distinct('project');
  let issues = 0;
  for (const project of projectIds) {
    const rows = (await col
      .find({ project }, { projection: { _id: 1, sprint: 1, backlogOrder: 1, createdAt: 1 } })
      .sort({ createdAt: 1, _id: 1 })
      .toArray()) as Row[];
    const rank = new Map<string, number>(rows.map((r, i) => [String(r._id), (i + 1) * ISSUE_RANK_STEP]));
    const backlog = rows.filter((r) => r.sprint == null);
    const slots = backlog.map((r) => rank.get(String(r._id)) as number);
    const ordered = [...backlog].sort((a, b) => {
      const ao = typeof a.backlogOrder === 'number' ? a.backlogOrder : -Infinity;
      const bo = typeof b.backlogOrder === 'number' ? b.backlogOrder : -Infinity;
      if (ao !== bo) return ao < bo ? -1 : 1;
      return 0; // stable: keeps oldest first
    });
    ordered.forEach((r, i) => rank.set(String(r._id), slots[i]));
    const ops = rows.map((r) => ({
      updateOne: { filter: { _id: r._id }, update: { $set: { rank: rank.get(String(r._id)) } } },
    }));
    for (let i = 0; i < ops.length; i += 1000) await col.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
    issues += ops.length;
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), projects: projectIds.length, issues } }, { upsert: true });
  if (issues) console.log(`[migrate] issue ranks: ranked ${issues} issue(s) in ${projectIds.length} project(s)`);
  return { projects: projectIds.length, issues };
}
