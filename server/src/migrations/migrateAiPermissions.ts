import mongoose from 'mongoose';
import { splitPermissionOnce } from './splitPermission';

const USE = 'taskflow.ai.use';

/**
 * One-time (AUT-111): AI features had no permission of their own. Every role that exists now keeps them, and whoever
 * could change platform settings can manage AI. Narrow either in Auth → Roles; nothing is given back later.
 */
export async function migrateAiPermissionsIfNeeded(): Promise<void> {
  await splitPermissionOnce('ai-manage-v1', 'taskflow.platform.settings.manage', 'taskflow.ai.manage');
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: 'ai-use-v1' })) return;
  await db.collection('roles').updateMany({ permissions: { $type: 'array', $ne: USE } }, { $addToSet: { permissions: USE } } as never);
  await done.updateOne({ _id: 'ai-use-v1' }, { $set: { at: new Date() } }, { upsert: true });
}
