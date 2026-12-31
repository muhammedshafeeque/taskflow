/**
 * Checklist tasks meant for the employee themselves (AUT-89) or for their manager (AUT-218). A checklist often starts
 * before the new hire has an account, or before their manager is set or has one, so these tasks follow the account
 * linked to the employee, or to their current manager. Call these wherever that link or the reporting line changes.
 */
import type mongoose from 'mongoose';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { HrmsChecklist } from './models/hrmsPeople.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { managerUserIdOf } from './managers';

type Id = mongoose.Types.ObjectId | string | null | undefined;

type Flag = 'forEmployee' | 'forManager';

/**
 * Hand one employee's open flagged tasks from `from` (or nobody) to `to` (or nobody). Tasks already done, or handed to
 * someone else, stay as they are. Returns the kinds of checklist that changed.
 */
async function moveFlaggedTasks(employeeId: unknown, flag: Flag, from: Id, to: Id): Promise<string[]> {
  const holder = { $in: from && String(from) !== String(to ?? '') ? [null, from] : [null] };
  const filter = { [flag]: true, done: false, assigneeId: holder };
  const checklists = await HrmsChecklist.find({ employeeId: employeeId as mongoose.Types.ObjectId, status: 'open', tasks: { $elemMatch: filter } })
    .select('_id kind')
    .lean();
  if (!checklists.length) return [];
  await HrmsChecklist.updateMany(
    { _id: { $in: checklists.map((c) => c._id) } },
    { $set: { 'tasks.$[t].assigneeId': to ?? null } },
    { arrayFilters: [{ [`t.${flag}`]: true, 't.done': false, 't.assigneeId': holder }] }
  );
  return checklists.map((c) => c.kind);
}

function tellNewHolder(to: Id, kinds: string[], whose: string | null): void {
  if (!to || !kinds.length) return;
  const kind = kinds.includes('onboarding') ? 'onboarding' : 'offboarding';
  void notifyUser({
    userId: String(to),
    eventKey: 'system_alert',
    title: whose ? `You have ${kind} tasks for ${whose}` : `You have ${kind} tasks`,
    body: 'Open Me to see them and tick them off.',
    link: MY_CHECKLISTS_LINK,
  }).catch(() => undefined);
}

/**
 * Give the employee's open tasks to the account now linked (`to`), or leave them unassigned when it was unlinked.
 * Tasks already done, or handed to someone other than the previously linked account (`from`), stay as they are.
 * The same account change also moves the manager tasks of the people who report to this employee.
 */
export async function moveEmployeeTasks(employeeId: unknown, from: Id, to: Id): Promise<void> {
  if (String(from ?? '') === String(to ?? '')) return;
  tellNewHolder(to, await moveFlaggedTasks(employeeId, 'forEmployee', from, to), null);
  await syncManagerTasksOfReports(employeeId, from);
}

/**
 * Give the employee's open manager tasks to whoever manages them now (AUT-218). `previous` is the account that
 * managed them before, if any: its open tasks move too. Tasks done or handed to someone else stay as they are.
 */
export async function syncManagerTasks(employeeId: unknown, previous: Id): Promise<void> {
  const employee = await HrmsEmployee.findById(employeeId).select('name managerId').lean();
  if (!employee) return;
  const to = (await managerUserIdOf(employee)) ?? null;
  tellNewHolder(to, await moveFlaggedTasks(employee._id, 'forManager', previous, to), employee.name);
}

/** The manager's own account changed or they left: move the manager tasks of the people who report to them. */
export async function syncManagerTasksOfReports(managerEmployeeId: unknown, previous: Id): Promise<void> {
  const reports = await HrmsEmployee.find({ managerId: managerEmployeeId as mongoose.Types.ObjectId }).distinct('_id');
  for (const id of reports) await syncManagerTasks(id, previous);
}

/**
 * A user account was disabled or enabled again (AUT-354). A disabled account no longer counts as a manager, so the
 * manager tasks of everyone that person manages, in every workspace, move on as they do when a manager leaves; on
 * re-enabling they come back.
 */
export async function syncManagerTasksForAccount(userId: Id): Promise<void> {
  if (!userId) return;
  const managers = await HrmsEmployee.find({ userId: userId as mongoose.Types.ObjectId }).distinct('_id');
  for (const id of managers) await syncManagerTasksOfReports(id, userId);
}

export const MY_CHECKLISTS_LINK = '/me?tab=checklists';
