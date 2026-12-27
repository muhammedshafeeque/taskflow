import mongoose from 'mongoose';
import { syncManagerTasks } from '../modules/hrms/employeeTasks';

const MARKER = 'manager-checklist-tasks-v1';

/**
 * One-time (AUT-218): checklist tasks meant for the employee's manager were assigned once, when the checklist
 * started, and stayed with nobody when there was no manager with an account yet. Mark the unassigned open ones (found
 * by title in the checklist's template) and give them to the employee's current manager; later changes move them.
 */
export async function migrateManagerChecklistTasksIfNeeded(): Promise<{ tasks: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { tasks: 0 };
  const col = db.collection('hrmschecklists');
  let tasks = 0;
  const employees = new Set<string>();
  for await (const c of col.find({ status: 'open', tasks: { $elemMatch: { assigneeId: null, done: { $ne: true }, forManager: { $ne: true }, forEmployee: { $ne: true } } } })) {
    const template = await db.collection('hrmschecklisttemplates').findOne({ _id: c.templateId });
    const kinds = new Map<string, Set<string>>();
    for (const t of (template?.tasks ?? []) as Array<{ title: string; assignTo?: string }>) kinds.set(t.title, (kinds.get(t.title) ?? new Set()).add(t.assignTo ?? 'hr'));
    for (const t of c.tasks as Array<{ _id: mongoose.Types.ObjectId; title: string; assigneeId?: unknown; done?: boolean; forEmployee?: boolean }>) {
      const kind = kinds.get(t.title);
      // Two tasks with the same title for different people can't be told apart: left for HR.
      if (t.assigneeId || t.done || t.forEmployee || kind?.size !== 1 || !kind.has('manager')) continue;
      await col.updateOne({ _id: c._id }, { $set: { 'tasks.$[t].forManager': true } }, { arrayFilters: [{ 't._id': t._id }] });
      employees.add(String(c.employeeId));
      tasks++;
    }
  }
  for (const id of employees) await syncManagerTasks(id, null);
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), tasks } }, { upsert: true });
  if (tasks) console.log(`[migrate] manager checklist tasks: ${tasks} task(s) marked as the manager's`);
  return { tasks };
}
