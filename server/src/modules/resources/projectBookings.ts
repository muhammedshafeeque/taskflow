/**
 * AUT-373: bookings of a project that is gone. Deleting a project ends its bookings today and removes the ones that
 * had not started; bookings already left behind by a deleted project are ended the same way, at start and daily,
 * so nobody looks over-booked and quotations don't warn about people who are free.
 */
import mongoose from 'mongoose';
import { ResourceAllocation } from './models/resourceAllocation.model';
import { addDays, today } from './planning';
import { Project } from '../projects/project.model';
import { clearSimulatorCache } from '../crm/simulator/quoteSimulator';

/** End the bookings that match: past days stay for history, today's and later ones go. Returns how many changed. */
export async function endBookings(orgId: unknown, match: Record<string, unknown>): Promise<number> {
  const now = today();
  const base = { taskflowOrganizationId: orgId, ...match };
  const notStarted = await ResourceAllocation.deleteMany({ ...base, startDate: { $gte: now } });
  const ended = await ResourceAllocation.updateMany(
    { ...base, startDate: { $lt: now }, $or: [{ endDate: null }, { endDate: { $gte: now } }] },
    { $set: { endDate: addDays(now, -1) } }
  );
  const changed = notStarted.deletedCount + ended.modifiedCount;
  // "Can we deliver this?" reads bookings through a cache.
  if (changed) clearSimulatorCache(String(orgId));
  return changed;
}

/** End one project's bookings. */
export function endProjectBookings(orgId: unknown, projectIds: unknown[]): Promise<number> {
  if (!projectIds.length) return Promise.resolve(0);
  return endBookings(orgId, { projectId: { $in: projectIds } });
}

/** Bookings still running for projects that no longer exist, in every workspace. Returns how many changed. */
export async function endOrphanBookings(): Promise<number> {
  const now = today();
  const running = await ResourceAllocation.aggregate<{ _id: { org: mongoose.Types.ObjectId; project: mongoose.Types.ObjectId } }>([
    { $match: { projectId: { $ne: null }, $or: [{ endDate: null }, { endDate: { $gte: now } }] } },
    { $group: { _id: { org: '$taskflowOrganizationId', project: '$projectId' } } },
  ]);
  if (!running.length) return 0;
  const existing = new Set((await Project.find({ _id: { $in: running.map((r) => r._id.project) } }).select('_id').lean()).map((p) => String(p._id)));
  let changed = 0;
  for (const r of running) {
    if (!existing.has(String(r._id.project))) changed += await endProjectBookings(r._id.org, [r._id.project]);
  }
  return changed;
}
