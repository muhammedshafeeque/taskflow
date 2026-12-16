import mongoose from 'mongoose';
import { permissionToDot } from '../shared/constants/legacyPermissionMap';

const MARKER = 'lead-convert-v1';
const UPDATE = 'taskflow.crm.lead.update';
const CONVERT = 'taskflow.crm.lead.convert';

const holds = (permissions: unknown, code: string) => ((permissions as string[] | undefined) ?? []).some((p) => permissionToDot(p) === code);

/**
 * One-time (AUT-92): converting a lead used to need only `lead.update`; it now has its own `lead.convert`. Roles and
 * people who could convert keep that right, and people whose `lead.update` was revoked stay unable to, so nothing
 * changes until an administrator narrows it in Auth → Roles. Wildcards (`taskflow.crm.*`) already include it.
 */
export async function migrateLeadConvertPermissionIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    if (!holds(r.permissions, UPDATE) || holds(r.permissions, CONVERT)) continue;
    await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: CONVERT } } as never);
    roles++;
  }
  for await (const u of db.collection('users').find({ permissionOverrides: { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add: Record<string, string> = {};
    for (const list of ['granted', 'revoked']) {
      const codes = u.permissionOverrides?.[list];
      if (holds(codes, UPDATE) && !holds(codes, CONVERT)) add[`permissionOverrides.${list}`] = CONVERT;
    }
    if (!Object.keys(add).length) continue;
    await db.collection('users').updateOne({ _id: u._id }, { $addToSet: add } as never);
    users++;
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] lead convert: ${roles} role(s) and ${users} user(s) keep their right to convert leads`);
  return { roles, users };
}
