import mongoose from 'mongoose';

const MARKER = 'employee-checklist-tasks-v1';

/**
 * One-time (AUT-89): checklist tasks meant for the employee were saved with nobody assigned when the employee had no
 * account yet. Mark those (found by title in the checklist's template) and give the open ones to the account linked
 * since; the rest are assigned when an account is linked.
 */
export async function migrateEmployeeChecklistTasksIfNeeded(): Promise<{ tasks: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { tasks: 0 };
  const col = db.collection('hrmschecklists');
  let tasks = 0;
  for await (const c of col.find({ status: 'open', tasks: { $elemMatch: { assigneeId: null, done: { $ne: true }, forEmployee: { $ne: true } } } })) {
    const template = await db.collection('hrmschecklisttemplates').findOne({ _id: c.templateId });
    const kinds = new Map<string, Set<string>>();
    for (const t of (template?.tasks ?? []) as Array<{ title: string; assignTo?: string }>) kinds.set(t.title, (kinds.get(t.title) ?? new Set()).add(t.assignTo ?? 'hr'));
    const employee = await db.collection('hrmsemployees').findOne({ _id: c.employeeId }, { projection: { userId: 1 } });
    for (const t of c.tasks as Array<{ _id: mongoose.Types.ObjectId; title: string; assigneeId?: unknown; done?: boolean }>) {
      const kind = kinds.get(t.title);
      // Two tasks with the same title for different people can't be told apart: left for HR.
      if (t.assigneeId || t.done || kind?.size !== 1 || !kind.has('employee')) continue;
      await col.updateOne(
        { _id: c._id },
        { $set: { 'tasks.$[t].forEmployee': true, ...(employee?.userId ? { 'tasks.$[t].assigneeId': employee.userId } : {}) } },
        { arrayFilters: [{ 't._id': t._id, 't.assigneeId': null }] }
      );
      tasks++;
    }
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), tasks } }, { upsert: true });
  if (tasks) console.log(`[migrate] employee checklist tasks: ${tasks} task(s) marked as the employee's own`);
  return { tasks };
}
