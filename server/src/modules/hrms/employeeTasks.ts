/**
 * Checklist tasks meant for the employee themselves (AUT-89). A checklist often starts before the new hire has an
 * account, so these tasks follow the account linked to the employee record. Call this wherever that link changes.
 */
import type mongoose from 'mongoose';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { HrmsChecklist } from './models/hrmsPeople.model';

type Id = mongoose.Types.ObjectId | string | null | undefined;

/**
 * Give the employee's open tasks to the account now linked (`to`), or leave them unassigned when it was unlinked.
 * Tasks already done, or handed to someone other than the previously linked account (`from`), stay as they are.
 */
export async function moveEmployeeTasks(employeeId: unknown, from: Id, to: Id): Promise<void> {
  if (String(from ?? '') === String(to ?? '')) return;
  const holder = { $in: from ? [null, from] : [null] };
  const checklists = await HrmsChecklist.find({
    employeeId: employeeId as mongoose.Types.ObjectId,
    status: 'open',
    tasks: { $elemMatch: { forEmployee: true, done: false, assigneeId: holder } },
  })
    .select('_id kind')
    .lean();
  if (!checklists.length) return;
  await HrmsChecklist.updateMany(
    { _id: { $in: checklists.map((c) => c._id) } },
    { $set: { 'tasks.$[t].assigneeId': to ?? null } },
    { arrayFilters: [{ 't.forEmployee': true, 't.done': false, 't.assigneeId': holder }] }
  );
  if (!to) return;
  const onboarding = checklists.some((c) => c.kind === 'onboarding');
  void notifyUser({
    userId: String(to),
    eventKey: 'system_alert',
    title: onboarding ? 'You have onboarding tasks' : 'You have offboarding tasks',
    body: 'Open Me to see them and tick them off.',
    link: MY_CHECKLISTS_LINK,
  }).catch(() => undefined);
}

export const MY_CHECKLISTS_LINK = '/me?tab=checklists';
