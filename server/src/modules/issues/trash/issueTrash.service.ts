/**
 * Issue trash (AUT-121). Deleting an issue no longer drops just the issue document: the issue and everything that
 * points to it move into the project trash, so nothing is left behind half-deleted and a delete made by mistake can
 * be undone.
 *
 * - Moved with it: comments, work logs, links (both ends), watchers, attachments, history and stage estimates.
 * - Time already submitted, approved or billed blocks the delete: it belongs to a timesheet or an invoice.
 * - Subtasks: the person deleting chooses to delete them too or to detach them. Without a choice the delete is
 *   refused with the count, so nothing is decided silently.
 * - Restore puts every record back with its own id (links whose other end is gone stay out). Purge, by hand or
 *   once the project's trash days have passed, removes them for good, except attachments: those are kept marked
 *   deleted until the attachment clean-up removes their files (AUT-289).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { notifyProjectRefresh } from '../../../websocket';
import { logAudit } from '../../auditLogs/logAudit';
import { Attachment } from '../../attachments/attachment.model';
import { Comment } from '../../comments/comment.model';
import { DocPage } from '../../docs/models/docPage.model';
import { Project } from '../../projects/project.model';
import { Requirement } from '../../requirements/requirement.models';
import { StageEstimate } from '../../stageEstimates/stageEstimate.model';
import { Watcher } from '../../watchers/watcher.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { Issue } from '../issue.model';
import { IssueHistory } from '../issueHistory.model';
import { IssueLink } from '../issueLink.model';
import { IssueTrash, IssueTrashRecord, TRASH_KINDS, type TrashKind } from './issueTrash.model';

export type SubtaskChoice = 'delete' | 'detach';
type Oid = mongoose.Types.ObjectId;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const DAY = 86_400_000;

/** Where each kind of record lives, and how it points to the issues being moved. */
const SOURCES: Record<Exclude<TrashKind, 'issues' | 'links'>, { model: mongoose.Model<any>; field: string }> = {
  comments: { model: Comment, field: 'issue' },
  workLogs: { model: WorkLog, field: 'issue' },
  watchers: { model: Watcher, field: 'issue' },
  attachments: { model: Attachment, field: 'issue' },
  history: { model: IssueHistory, field: 'issue' },
  stageEstimates: { model: StageEstimate, field: 'issue' },
};
const collectionOf = (kind: TrashKind) => (kind === 'issues' ? Issue : kind === 'links' ? IssueLink : SOURCES[kind].model).collection;

/**
 * The issues a delete takes, starting from the ones picked. Subtasks that were picked too always go; the others go
 * or are detached as chosen. Without a choice, any subtask that would be affected refuses the delete.
 */
export async function planDelete(pickedIds: string[], choice?: SubtaskChoice) {
  const picked = new Set(pickedIds);
  const picks = await Issue.find({ _id: { $in: pickedIds } }).select('_id parent project key title').lean();
  if (picks.length !== picked.size) throw new ApiError(404, 'Issue not found');
  // Roots: picked issues none of whose ancestors are picked. Their trees are walked once.
  const parentOf = new Map(picks.map((i) => [String(i._id), i.parent ? String(i.parent) : null]));
  const isUnderPick = async (id: string) => {
    let p = parentOf.get(id) ?? null;
    for (let depth = 0; p && depth < 20; depth++) {
      if (picked.has(p)) return true;
      p = parentOf.has(p) ? parentOf.get(p)! : ((await Issue.findById(p).select('parent').lean())?.parent?.toString() ?? null);
    }
    return false;
  };
  const roots = [];
  for (const i of picks) if (!(await isUnderPick(String(i._id)))) roots.push(i);

  const groups: Array<{ root: (typeof picks)[number]; deleteIds: string[]; detachIds: string[] }> = [];
  let unchosen = 0;
  for (const root of roots) {
    const deleteIds = [String(root._id)];
    const detachIds: string[] = [];
    for (let queue = [String(root._id)]; queue.length; ) {
      const children = await Issue.find({ parent: { $in: queue } }).select('_id').lean();
      queue = [];
      for (const c of children.map((x) => String(x._id))) {
        if (deleteIds.includes(c)) continue;
        if (picked.has(c) || choice === 'delete') {
          deleteIds.push(c);
          queue.push(c);
        } else {
          detachIds.push(c);
          if (!choice) unchosen++;
        }
      }
    }
    groups.push({ root, deleteIds, detachIds });
  }
  if (unchosen) {
    throw new ApiError(409, `${unchosen} subtask${unchosen === 1 ? '' : 's'} would be left without a parent. Choose to delete ${unchosen === 1 ? 'it' : 'them'} too or to detach ${unchosen === 1 ? 'it' : 'them'}.`, { code: 'SUBTASKS_CHOICE', subtasks: unchosen });
  }
  // Time in a timesheet or on an invoice cannot go to the trash.
  const all = groups.flatMap((g) => g.deleteIds).map(oid);
  const locked = await WorkLog.find({ issue: { $in: all }, $or: [{ approvalStatus: { $in: ['submitted', 'approved'] } }, { invoiceId: { $ne: null } }, { billedAt: { $ne: null } }] })
    .select('issue')
    .lean();
  if (locked.length) {
    const keys = (await Issue.find({ _id: { $in: [...new Set(locked.map((l) => String(l.issue)))] } }).select('key').lean()).map((i) => i.key).join(', ');
    throw new ApiError(409, `${keys} ${locked.length === 1 ? 'has' : 'have'} ${locked.length} time entr${locked.length === 1 ? 'y' : 'ies'} that ${locked.length === 1 ? 'is' : 'are'} submitted, approved or billed. Those cannot be deleted; reject or unbill the time first, or close the issue instead.`, { code: 'LOCKED_TIME', entries: locked.length });
  }
  return groups;
}

/** Moves one planned group to the trash: copies every record, then removes the originals. */
async function moveGroup(group: Awaited<ReturnType<typeof planDelete>>[number], userId: string) {
  const ids = group.deleteIds.map(oid);
  const project = await Project.findById(group.root.project).select('issueTrashDays').lean();
  const now = new Date();
  const trash = await IssueTrash.create({
    project: group.root.project,
    issueId: group.root._id,
    key: group.root.key ?? '',
    title: group.root.title ?? '',
    issueIds: ids,
    detachedIds: group.detachIds.map(oid),
    deletedBy: oid(userId),
    deletedAt: now,
    purgeAt: new Date(now.getTime() + (project?.issueTrashDays ?? 30) * DAY),
  });
  const counts: Partial<Record<TrashKind, number>> = {};
  const take = async (kind: TrashKind, filter: Record<string, unknown>) => {
    const coll = collectionOf(kind);
    const docs = await coll.find(filter).toArray();
    if (!docs.length) return;
    await IssueTrashRecord.collection.insertMany(docs.map((doc) => ({ trashId: trash._id, kind, doc })));
    await coll.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
    counts[kind] = docs.length;
  };
  await take('links', { $or: [{ sourceIssue: { $in: ids } }, { targetIssue: { $in: ids } }] });
  for (const kind of Object.keys(SOURCES) as Array<keyof typeof SOURCES>) await take(kind, { [SOURCES[kind].field]: { $in: ids } });
  await take('issues', { _id: { $in: ids } });
  if (group.detachIds.length) await Issue.updateMany({ _id: { $in: group.detachIds.map(oid) } }, { $set: { parent: null } });
  await IssueTrash.updateOne({ _id: trash._id }, { $set: { counts } });
  return { trashId: String(trash._id), issues: ids.length, detached: group.detachIds.length };
}

/** Deletes the picked issues into the trash. Callers check delete permission on every project first. */
export async function trashIssues(pickedIds: string[], userId: string, choice?: SubtaskChoice) {
  const groups = await planDelete([...new Set(pickedIds)], choice);
  const moved = [];
  for (const g of groups) moved.push(await moveGroup(g, userId));
  for (const pid of new Set(groups.map((g) => String(g.root.project)))) notifyProjectRefresh(pid);
  return { deleted: moved.reduce((s, m) => s + m.issues, 0), detached: moved.reduce((s, m) => s + m.detached, 0), trash: moved.map((m) => m.trashId) };
}

// ── Trash list, restore, purge ───────────────────────────────────────────

export async function listTrash(projectId: string) {
  const rows = await IssueTrash.find({ project: projectId }).sort({ deletedAt: -1 }).populate('deletedBy', 'name').lean();
  return rows.map((t) => ({
    id: String(t._id),
    issueId: String(t.issueId),
    key: t.key,
    title: t.title,
    issues: t.issueIds.length,
    detached: t.detachedIds.length,
    counts: t.counts ?? {},
    deletedBy: (t.deletedBy as unknown as { name?: string } | null)?.name ?? '',
    deletedAt: t.deletedAt,
    purgeAt: t.purgeAt,
  }));
}

async function trashIn(projectId: string, trashId: string) {
  if (!mongoose.isValidObjectId(trashId)) throw new ApiError(404, 'Not in the trash');
  const trash = await IssueTrash.findOne({ _id: trashId, project: projectId }).lean();
  if (!trash) throw new ApiError(404, 'Not in the trash');
  return trash;
}

/** Only "already there" errors are ignored when putting records back (e.g. a link someone made again meanwhile). */
const isDuplicate = (e: unknown) => {
  const writeErrors = ([] as Array<{ code?: number }>).concat((e as { writeErrors?: Array<{ code?: number }> })?.writeErrors ?? []);
  return writeErrors.length ? writeErrors.every((w) => w.code === 11000) : (e as { code?: number })?.code === 11000;
};

/** Puts everything back with its own ids. Links to issues that are gone stay out (or wait with the other issue's trash). */
export async function restoreTrash(projectId: string, trashId: string, userId: string) {
  const trash = await trashIn(projectId, trashId);
  const records = await IssueTrashRecord.find({ trashId: trash._id }).lean();
  const of = (kind: TrashKind) => records.filter((r) => r.kind === kind).map((r) => r.doc as Record<string, unknown>);
  const issues = of('issues');
  // A parent that is gone (deleted since) is cleared, so the issue does not point nowhere.
  const parents = [...new Set(issues.map((i) => i.parent).filter(Boolean).map(String))];
  const present = new Set([...(await Issue.find({ _id: { $in: parents } }).select('_id').lean()).map((i) => String(i._id)), ...issues.map((i) => String(i._id))]);
  for (const i of issues) if (i.parent && !present.has(String(i.parent))) i.parent = null;
  const put = async (kind: TrashKind, docs: Record<string, unknown>[]) => {
    if (!docs.length) return;
    await collectionOf(kind)
      .insertMany(docs as never[], { ordered: false })
      .catch((e) => {
        if (!isDuplicate(e)) throw e;
      });
  };
  await put('issues', issues);
  const alive = new Set((await Issue.find({ _id: { $in: of('links').flatMap((l) => [l.sourceIssue, l.targetIssue]) } }).select('_id').lean()).map((i) => String(i._id)));
  const links = of('links');
  await put('links', links.filter((l) => alive.has(String(l.sourceIssue)) && alive.has(String(l.targetIssue))));
  // A link whose other end is in the trash too goes with that entry, so it comes back when that issue does.
  for (const l of links.filter((x) => !alive.has(String(x.sourceIssue)) || !alive.has(String(x.targetIssue)))) {
    const missing = [l.sourceIssue, l.targetIssue].find((x) => !alive.has(String(x)));
    const other = await IssueTrash.findOne({ _id: { $ne: trash._id }, issueIds: missing }).select('_id').lean();
    if (other) await IssueTrashRecord.updateOne({ trashId: trash._id, kind: 'links', 'doc._id': l._id }, { $set: { trashId: other._id } });
  }
  for (const kind of Object.keys(SOURCES) as Array<keyof typeof SOURCES>) await put(kind, of(kind));
  // Detached subtasks come back under their parent, unless someone has given them another one since.
  if (trash.detachedIds.length) await Issue.updateMany({ _id: { $in: trash.detachedIds }, parent: null }, { $set: { parent: trash.issueId } });
  await IssueTrashRecord.deleteMany({ trashId: trash._id });
  await IssueTrash.deleteOne({ _id: trash._id });
  logAudit({ userId, action: 'restore', resourceType: 'issue', resourceId: String(trash.issueId), projectId, meta: { key: trash.key, issues: trash.issueIds.length } });
  notifyProjectRefresh(projectId);
  return { restored: issues.length, key: trash.key };
}

async function purge(trash: { _id: unknown; issueIds: Oid[] }, userId?: string) {
  const ids = trash.issueIds;
  // Attachments are not dropped with the rest: they go back marked deleted, so the daily clean-up removes their
  // files after 30 days, unless another record still uses the same file (AUT-289).
  const files = await IssueTrashRecord.find({ trashId: trash._id, kind: 'attachments' }).lean();
  if (files.length) {
    const now = new Date();
    const docs = files.map((r) => {
      const doc = r.doc as Record<string, unknown>;
      return doc.deletedAt ? doc : { ...doc, deletedAt: now, deletedBy: userId ? oid(userId) : null };
    });
    await Attachment.collection.insertMany(docs as never[], { ordered: false }).catch((e) => {
      if (!isDuplicate(e)) throw e;
    });
  }
  await IssueTrashRecord.deleteMany({ trashId: trash._id });
  await IssueTrash.deleteOne({ _id: trash._id });
  // Lists of issues on other records drop the ones that are gone for good.
  await DocPage.updateMany({ $or: [{ issueIds: { $in: ids } }, { mentionedIssueIds: { $in: ids } }] }, { $pull: { issueIds: { $in: ids }, mentionedIssueIds: { $in: ids } } });
  await Requirement.updateMany({ linkedIssueIds: { $in: ids } }, { $pull: { linkedIssueIds: { $in: ids } } });
}

export async function purgeTrash(projectId: string, trashId: string, userId: string) {
  const trash = await trashIn(projectId, trashId);
  await purge(trash, userId);
  logAudit({ userId, action: 'purge', resourceType: 'issue', resourceId: String(trash.issueId), projectId, meta: { key: trash.key, issues: trash.issueIds.length } });
  return { purged: trash.issueIds.length };
}

/** Daily: purges what has been in the trash longer than the project keeps it. */
export async function purgeExpiredTrash(now = new Date()): Promise<number> {
  const due = await IssueTrash.find({ purgeAt: { $lte: now } }).select('_id issueIds').limit(500).lean();
  for (const t of due) await purge(t);
  return due.length;
}

export { TRASH_KINDS };
