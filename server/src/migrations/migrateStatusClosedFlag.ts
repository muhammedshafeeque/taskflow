import mongoose from 'mongoose';
import { closedFromName } from '../shared/projectStatuses';

type Status = { name?: string; isClosed?: boolean | null };

/**
 * The closed flag for each status that has none, from its name (whole words; "Not done" stays open), and the names
 * that a person should check because the guess could be wrong (AUT-241).
 */
export function closedFlagsFor(statuses: Status[]): { statuses: Status[]; changed: boolean; unsure: string[] } {
  const unsure: string[] = [];
  let changed = false;
  const out = statuses.map((s) => {
    if (typeof s.isClosed === 'boolean') return s;
    changed = true;
    const guess = closedFromName(String(s.name ?? ''));
    if (!guess.sure) unsure.push(String(s.name ?? ''));
    return { ...s, isClosed: guess.closed };
  });
  return { statuses: out, changed, unsure };
}

/**
 * One-time (AUT-241): statuses saved before projects had a closed flag get one, so nothing has to guess from a
 * status name any more. Statuses that already have a flag are left as they are.
 */
export async function migrateStatusClosedFlagIfNeeded(): Promise<void> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: 'status-closed-flag-v1' })) return;
  const projects = db.collection<{ _id: mongoose.Types.ObjectId; key?: string; statuses?: Status[] }>('projects');
  const cursor = projects.find({ statuses: { $elemMatch: { isClosed: { $not: { $type: 'bool' } } } } }, { projection: { key: 1, statuses: 1 } });
  let updated = 0;
  for await (const p of cursor) {
    const { statuses, changed, unsure } = closedFlagsFor(p.statuses ?? []);
    if (!changed) continue;
    await projects.updateOne({ _id: p._id }, { $set: { statuses } });
    updated++;
    if (unsure.length) console.warn(`[migrate] project ${p.key ?? p._id}: check whether these statuses are closed: ${unsure.join(', ')}`);
  }
  if (updated) console.log(`[migrate] closed flag written on the statuses of ${updated} project(s)`);
  await done.updateOne({ _id: 'status-closed-flag-v1' }, { $set: { at: new Date() } }, { upsert: true });
}
