import mongoose from 'mongoose';
import { currentExceptions, toOverrides, type PermissionOverrides } from '../modules/auth/permissionExceptions';

const MARKER = 'permission-exceptions-v1';

/** One-time (AUT-99): exceptions made before reasons were recorded get the reason "Migrated" and no end date. */
export async function migratePermissionExceptionsIfNeeded(): Promise<{ users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { users: 0 };
  let users = 0;
  const col = db.collection('users');
  for await (const u of col.find({ $or: [{ 'permissionOverrides.granted.0': { $exists: true } }, { 'permissionOverrides.revoked.0': { $exists: true } }] }, { projection: { permissionOverrides: 1 } })) {
    const { details } = toOverrides(currentExceptions(u.permissionOverrides as PermissionOverrides));
    await col.updateOne({ _id: u._id }, { $set: { 'permissionOverrides.details': details } });
    users++;
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), users } }, { upsert: true });
  if (users) console.log(`[migrate] permission exceptions: added a reason for ${users} user(s)`);
  return { users };
}
