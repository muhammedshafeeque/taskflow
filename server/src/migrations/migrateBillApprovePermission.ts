import mongoose from 'mongoose';

const MARKER = 'bill-approve-pay-permissions';
const MANAGE = 'taskflow.accounts.bill.manage';
const APPROVE = 'taskflow.accounts.bill.approve';
const PAY = 'taskflow.accounts.bill.pay';

/**
 * One-time (AUT-161): approving and paying vendor bills used to need only `bill.manage`; they now have their own
 * `bill.approve` and `bill.pay` permissions. Roles that could approve and pay before keep those rights, so nobody is
 * locked out, and administrators can take them away in Auth → Roles to split the duties. Whoever entered a bill can
 * no longer approve it either way. Runs once, so a right removed later is not given back.
 */
export async function migrateBillApprovePermissionIfNeeded(): Promise<void> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('migrations');
  if (await done.findOne({ _id: MARKER })) return;
  const res = await db.collection('roles').updateMany({ permissions: MANAGE }, { $addToSet: { permissions: { $each: [APPROVE, PAY] } } } as never);
  if (res.modifiedCount > 0) console.log(`[migrate] gave ${res.modifiedCount} role(s) with ${MANAGE} the new ${APPROVE} and ${PAY} permissions`);
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date() } }, { upsert: true });
}
