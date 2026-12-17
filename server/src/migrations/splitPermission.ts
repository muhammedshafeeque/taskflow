import mongoose from 'mongoose';
import { permissionToDot } from '../shared/constants/legacyPermissionMap';

const holds = (permissions: unknown, code: string) => ((permissions as string[] | undefined) ?? []).some((p) => permissionToDot(p) === code);

/**
 * One-time: an action that used to need `from` now needs its own permission, `to`. Roles and people who could do it
 * keep that right, and people whose `from` was revoked stay unable to, so nothing changes until an administrator
 * narrows it in Auth → Roles. Wildcards already include the new code. Runs once per marker, so a right removed
 * later is not given back.
 */
export async function splitPermissionOnce(marker: string, from: string, to: string): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: marker })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    if (!holds(r.permissions, from) || holds(r.permissions, to)) continue;
    await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: to } } as never);
    roles++;
  }
  for await (const u of db.collection('users').find({ permissionOverrides: { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add: Record<string, string> = {};
    for (const list of ['granted', 'revoked']) {
      const codes = u.permissionOverrides?.[list];
      if (holds(codes, from) && !holds(codes, to)) add[`permissionOverrides.${list}`] = to;
    }
    if (!Object.keys(add).length) continue;
    // The new exception keeps the old one's reason and end date (AUT-99).
    const details = ((u.permissionOverrides?.details ?? []) as Array<{ permission: string; effect: string }>)
      .filter((d) => permissionToDot(d.permission) === from && add[`permissionOverrides.${d.effect === 'grant' ? 'granted' : 'revoked'}`])
      .map((d) => ({ ...d, permission: to }));
    await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { ...add, ...(details.length ? { 'permissionOverrides.details': { $each: details } } : {}) } } as never);
    users++;
  }
  await done.updateOne({ _id: marker }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] ${to}: ${roles} role(s) and ${users} user(s) with ${from} keep what they could do`);
  return { roles, users };
}
