import mongoose from 'mongoose';
import { SlaPolicy } from '../modules/service-desk/models/slaPolicy.model';

/** The targets the system used to give its "Default SLA" policy, before AUT-252. */
const OLD_SYSTEM_TARGETS = [
  { priority: 'low', firstResponseMinutes: 480, resolutionMinutes: 2880 },
  { priority: 'medium', firstResponseMinutes: 240, resolutionMinutes: 1440 },
  { priority: 'high', firstResponseMinutes: 60, resolutionMinutes: 480 },
  { priority: 'urgent', firstResponseMinutes: 15, resolutionMinutes: 240 },
];
const key = (ts: Array<{ priority: string; firstResponseMinutes: number; resolutionMinutes: number }>) =>
  ts.map((t) => `${t.priority}:${t.firstResponseMinutes}:${t.resolutionMinutes}`).sort().join('|');

/**
 * AUT-252, once: a "Default SLA" policy the system made and nobody has changed since is marked as not reviewed, so the
 * setup check asks an admin to confirm its targets. Its targets stay as they are.
 */
export async function migrateSlaReviewIfNeeded(): Promise<number> {
  const done = mongoose.connection.collection<{ _id: string; at: Date }>('appmigrations');
  const marker = 'sla-review-v1';
  if (await done.findOne({ _id: marker })) return 0;
  const oldKey = key(OLD_SYSTEM_TARGETS);
  let n = 0;
  for await (const p of SlaPolicy.find({ name: 'Default SLA', needsReview: { $ne: true }, reviewedAt: null }).lean().cursor()) {
    const untouched = Math.abs(new Date(p.updatedAt).getTime() - new Date(p.createdAt).getTime()) < 2000;
    if (!untouched || key(p.targets ?? []) !== oldKey) continue;
    await SlaPolicy.updateOne({ _id: p._id }, { $set: { needsReview: true } }, { timestamps: false });
    n++;
  }
  await done.updateOne({ _id: marker }, { $set: { at: new Date(), policies: n } }, { upsert: true });
  return n;
}
