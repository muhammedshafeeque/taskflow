/**
 * Clone an issue, and move an issue to another project (AUT-125).
 *
 * Clone makes a copy in the same project with the next key, starting in the project's default status. It can
 * also copy the subtasks (recursively), checklist, labels, links, attachments and watchers. The copy is linked
 * to the original ("clones"), and is put in the original's sprint only while that sprint is not completed.
 *
 * Move gives the issue, and every subtask under it, a new key in the target project. Status, type, priority and
 * custom fields are mapped to the target project's values (same name by default). Sprint, milestone and
 * versions belong to the old project, so they are cleared. Comments, work logs, attachments, watchers, links and
 * history stay with the issue (they point at it by id). The old key is kept in `previousKeys`, so lookups by
 * the old key still find it, and the move is written to the issue history.
 */
import mongoose from 'mongoose';
import { Issue } from './issue.model';
import { IssueLink } from './issueLink.model';
import { Project } from '../projects/project.model';
import { Sprint } from '../sprints/sprint.model';
import { Attachment } from '../attachments/attachment.model';
import { Watcher } from '../watchers/watcher.model';
import { StageEstimate } from '../stageEstimates/stageEstimate.model';
import { ApiError } from '../../utils/ApiError';
import { assertProjectWritable } from '../projects/projectArchiveGuard';
import { notifyProjectRefresh } from '../../websocket';
import { withProjectDefaults } from '../projects/projects.service';
import { defaultStatusName } from '../../shared/projectStatuses';
import { createWithNextKey } from './issueKey';
import { ISSUE_RANK_STEP } from './issue.model';
import * as issueHistoryService from './issueHistory.service';
import type { CloneIssueBody, MoveIssueBody } from './issue.validation';

type Oid = mongoose.Types.ObjectId;
type IssueRow = Record<string, unknown> & { _id: Oid; project: Oid; key?: string; parent?: Oid | null };

const DEFAULT_STATUS = 'Backlog';
/** Never clone or move more than this many issues at once (the issue and everything under it). */
const MAX_TREE = 500;

/** The issue and every issue under it, parents before children. */
async function issueTree(rootId: Oid): Promise<IssueRow[]> {
  const root = (await Issue.findById(rootId).lean()) as IssueRow | null;
  if (!root) return [];
  const out: IssueRow[] = [root];
  let frontier = [root._id];
  while (frontier.length) {
    const children = (await Issue.find({ parent: { $in: frontier } }).sort({ rank: 1, _id: 1 }).lean()) as IssueRow[];
    out.push(...children);
    if (out.length > MAX_TREE) throw new ApiError(400, `This issue has more than ${MAX_TREE} subtasks under it.`);
    frontier = children.map((c) => c._id);
  }
  return out;
}

/* ───────────────────────────── Clone ───────────────────────────── */

export async function cloneIssue(issueId: string, userId: string, opts: CloneIssueBody = {}): Promise<{ _id: string; key: string; cloned: number }> {
  if (!mongoose.isValidObjectId(issueId)) throw new ApiError(404, 'Issue not found');
  const tree = opts.subtasks ? await issueTree(new mongoose.Types.ObjectId(issueId)) : [];
  const source = (tree[0] ?? (await Issue.findById(issueId).lean())) as IssueRow | null;
  if (!source) throw new ApiError(404, 'Issue not found');
  const toClone = tree.length ? tree : [source];

  const project = await Project.findById(source.project).select('statuses defaultStatusId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const startStatus = defaultStatusName(project, DEFAULT_STATUS);

  // A copy only joins a sprint that is still planned or running.
  const sprintIds = [...new Set(toClone.map((i) => i.sprint).filter(Boolean).map(String))];
  const openSprints = new Set(
    (await Sprint.find({ _id: { $in: sprintIds }, status: { $ne: 'completed' } }).select('_id').lean()).map((s) => String(s._id))
  );

  const newIdOf = new Map<string, Oid>();
  const created: Array<{ id: Oid; key: string; sourceId: Oid }> = [];
  for (const issue of toClone) {
    const isRoot = String(issue._id) === String(source._id);
    const parent = isRoot ? issue.parent ?? undefined : newIdOf.get(String(issue.parent));
    let key = '';
    const doc = await createWithNextKey(source.project, (k) => {
      key = k;
      return Issue.create({
        title: isRoot && opts.title ? opts.title : issue.title,
        description: issue.description ?? '',
        type: issue.type,
        priority: issue.priority,
        status: startStatus,
        boardColumn: startStatus,
        assignee: issue.assignee ?? undefined,
        reporter: userId,
        project: source.project,
        key: k,
        sprint: issue.sprint && openSprints.has(String(issue.sprint)) ? issue.sprint : undefined,
        labels: opts.labels ? (issue.labels as string[] | undefined) ?? [] : [],
        dueDate: issue.dueDate ?? undefined,
        startDate: issue.startDate ?? undefined,
        storyPoints: issue.storyPoints ?? undefined,
        timeEstimateMinutes: issue.timeEstimateMinutes ?? undefined,
        checklist: opts.checklist
          ? ((issue.checklist as Array<{ id: string; text: string }> | undefined) ?? []).map((c) => ({ id: c.id, text: c.text, done: false }))
          : [],
        customFieldValues: issue.customFieldValues ?? {},
        fixVersion: issue.fixVersion ?? undefined,
        affectsVersions: issue.affectsVersions ?? undefined,
        parent,
        milestone: issue.milestone ?? undefined,
      });
    });
    newIdOf.set(String(issue._id), doc._id as Oid);
    created.push({ id: doc._id as Oid, key, sourceId: issue._id });
    await issueHistoryService.recordCreated(String(doc._id), userId);
    await issueHistoryService.recordFieldChanges(String(doc._id), userId, [{ field: 'clonedFrom', fromValue: null, toValue: issue.key ?? String(issue._id) }]);
  }

  const sourceIds = created.map((c) => c.sourceId);
  // Each copy is linked to its original.
  await IssueLink.insertMany(
    created.map((c) => ({ sourceIssue: c.id, targetIssue: c.sourceId, linkType: 'clones', createdBy: userId })),
    { ordered: false }
  );
  if (opts.links) {
    // Links to other issues are copied; links inside the cloned set point at the new copies.
    const links = await IssueLink.find({ $or: [{ sourceIssue: { $in: sourceIds } }, { targetIssue: { $in: sourceIds } }], linkType: { $nin: ['clones', 'is_cloned_by'] } }).lean();
    const rows = new Map<string, { sourceIssue: Oid; targetIssue: Oid; linkType: string; createdBy: string }>();
    for (const l of links) {
      const from = newIdOf.get(String(l.sourceIssue)) ?? l.sourceIssue;
      const to = newIdOf.get(String(l.targetIssue)) ?? l.targetIssue;
      if (String(from) === String(to)) continue;
      rows.set(`${from}|${to}|${l.linkType}`, { sourceIssue: from as Oid, targetIssue: to as Oid, linkType: l.linkType, createdBy: userId });
    }
    if (rows.size) await IssueLink.insertMany([...rows.values()], { ordered: false }).catch(() => undefined);
  }
  if (opts.attachments) {
    const files = await Attachment.find({ issue: { $in: sourceIds }, deletedAt: null }).lean();
    if (files.length) {
      // The copy points at the same stored file; the file is removed only once no attachment uses it (AUT-289).
      await Attachment.insertMany(
        files.map((f) => ({ issue: newIdOf.get(String(f.issue)), url: f.url, originalName: f.originalName, mimeType: f.mimeType, size: f.size, uploadedBy: f.uploadedBy }))
      );
    }
  }
  if (opts.watchers) {
    const watchers = await Watcher.find({ issue: { $in: sourceIds } }).lean();
    if (watchers.length) {
      await Watcher.insertMany(
        watchers.map((w) => ({ issue: newIdOf.get(String(w.issue)), user: w.user })),
        { ordered: false }
      ).catch(() => undefined);
    }
  }
  notifyProjectRefresh(String(source.project));
  return { _id: String(created[0].id), key: created[0].key, cloned: created.length };
}

/* ───────────────────────────── Move ───────────────────────────── */

type Named = { id?: string; name: string };
type FieldDef = { id: string; key?: string; label?: string; fieldType?: string; options?: string[] };

interface ProjectShape {
  _id: Oid;
  key: string;
  name: string;
  statuses: Named[];
  issueTypes: Named[];
  priorities: Named[];
  customFields: FieldDef[];
  taskflowOrganizationId?: Oid | null;
}

async function loadProject(id: unknown): Promise<ProjectShape | null> {
  if (!mongoose.isValidObjectId(String(id))) return null;
  const p = await Project.findById(id).select('key name statuses issueTypes priorities customFields defaultStatusId taskflowOrganizationId').lean();
  if (!p) return null;
  return withProjectDefaults({ ...(p as Record<string, unknown>) }) as unknown as ProjectShape;
}

/** Same name in the target (any case), else null. */
function sameName(value: string, options: Named[]): string | null {
  const v = value.trim().toLowerCase();
  return options.find((o) => o.name.trim().toLowerCase() === v)?.name ?? null;
}

export interface MovePreview {
  issue: { _id: string; key?: string; title: string };
  /** How many issues move: the issue and its subtasks. */
  issueCount: number;
  target: { _id: string; key: string; name: string; statuses: string[]; types: string[]; priorities: string[]; customFields: Array<{ id: string; label: string; fieldType?: string }> };
  /** Values in use in the source, each with a suggested target value (null when nothing matches). */
  statuses: Array<{ from: string; to: string | null }>;
  types: Array<{ from: string; to: string | null }>;
  priorities: Array<{ from: string; to: string | null }>;
  customFields: Array<{ id: string; label: string; fieldType?: string; to: string | null }>;
}

export async function previewMove(issueId: string, targetProjectId: string): Promise<MovePreview> {
  if (!mongoose.isValidObjectId(issueId)) throw new ApiError(404, 'Issue not found');
  const tree = await issueTree(new mongoose.Types.ObjectId(issueId));
  if (!tree.length) throw new ApiError(404, 'Issue not found');
  const [source, target] = await Promise.all([loadProject(tree[0].project), loadProject(targetProjectId)]);
  if (!target) throw new ApiError(404, 'Target project not found');
  if (!source) throw new ApiError(404, 'Project not found');
  if (String(source._id) === String(target._id)) throw new ApiError(400, 'The issue is already in that project');
  if (String(source.taskflowOrganizationId ?? '') !== String(target.taskflowOrganizationId ?? '')) {
    throw new ApiError(400, 'Issues can only move between projects of the same workspace');
  }

  const used = (field: 'status' | 'type' | 'priority') => [...new Set(tree.map((i) => String(i[field] ?? '')).filter(Boolean))];
  const fieldIds = new Set(tree.flatMap((i) => Object.keys((i.customFieldValues as Record<string, unknown>) ?? {})));
  const usedFields = source.customFields.filter((f) => fieldIds.has(f.id) || (f.key && fieldIds.has(f.key)));
  const targetFieldFor = (f: FieldDef) =>
    target.customFields.find(
      (t) => (t.key && f.key && t.key === f.key) || (t.label ?? '').trim().toLowerCase() === (f.label ?? '').trim().toLowerCase()
    )?.id ?? null;

  return {
    issue: { _id: String(tree[0]._id), key: tree[0].key, title: String(tree[0].title ?? '') },
    issueCount: tree.length,
    target: {
      _id: String(target._id),
      key: target.key,
      name: target.name,
      statuses: target.statuses.map((s) => s.name),
      types: target.issueTypes.map((s) => s.name),
      priorities: target.priorities.map((s) => s.name),
      customFields: target.customFields.map((f) => ({ id: f.id, label: f.label ?? f.key ?? f.id, fieldType: f.fieldType })),
    },
    statuses: used('status').map((from) => ({ from, to: sameName(from, target.statuses) })),
    types: used('type').map((from) => ({ from, to: sameName(from, target.issueTypes) })),
    priorities: used('priority').map((from) => ({ from, to: sameName(from, target.priorities) })),
    customFields: usedFields.map((f) => ({ id: f.id, label: f.label ?? f.key ?? f.id, fieldType: f.fieldType, to: targetFieldFor(f) })),
  };
}

const isKeyClash = (err: unknown) => (err as { code?: number })?.code === 11000;

export async function moveIssue(
  issueId: string,
  userId: string,
  input: MoveIssueBody
): Promise<{ _id: string; key: string; previousKey?: string; moved: number; project: { _id: string; key: string } }> {
  const preview = await previewMove(issueId, input.project);
  const tree = await issueTree(new mongoose.Types.ObjectId(issueId));
  const target = (await loadProject(input.project))!;
  await assertProjectWritable(target._id);
  const sourceProjectId = tree[0].project;
  const sourceProject = await Project.findById(sourceProjectId).select('key').lean();

  // Every value in use must end up as one of the target's: the given mapping, else the same name.
  const resolve = (kind: string, rows: Array<{ from: string; to: string | null }>, map: Record<string, string> | undefined, allowed: string[]) => {
    const out = new Map<string, string>();
    for (const r of rows) {
      const to = map?.[r.from] ?? r.to;
      if (!to || !allowed.includes(to)) throw new ApiError(400, `Choose a ${kind} in ${target.key} for "${r.from}".`);
      out.set(r.from, to);
    }
    return out;
  };
  const statusTo = resolve('status', preview.statuses, input.statusMap, preview.target.statuses);
  const typeTo = resolve('type', preview.types, input.typeMap, preview.target.types);
  const priorityTo = resolve('priority', preview.priorities, input.priorityMap, preview.target.priorities);
  const targetFieldIds = new Set(target.customFields.map((f) => f.id));
  const fieldTo = new Map<string, string>();
  for (const f of preview.customFields) {
    const to = input.customFieldMap?.[f.id] ?? f.to;
    if (to && targetFieldIds.has(to)) fieldTo.set(f.id, to);
  }

  const last = await Issue.findOne({ project: target._id, rank: { $ne: null } }).sort({ rank: -1 }).select('rank').lean();
  let rank = typeof last?.rank === 'number' ? last.rank : 0;
  const movedIds = new Set(tree.map((i) => String(i._id)));
  const results: Array<{ id: Oid; key: string; previousKey?: string }> = [];

  for (const issue of tree) {
    const isRoot = results.length === 0;
    const values = (issue.customFieldValues as Record<string, unknown>) ?? {};
    const mappedValues: Record<string, unknown> = {};
    for (const [fid, v] of Object.entries(values)) {
      const to = fieldTo.get(fid);
      if (to) mappedValues[to] = v;
    }
    const status = statusTo.get(String(issue.status ?? '')) ?? String(issue.status ?? '');
    rank += ISSUE_RANK_STEP;
    const set: Record<string, unknown> = {
      project: target._id,
      status,
      boardColumn: status,
      type: typeTo.get(String(issue.type ?? '')) ?? issue.type,
      priority: priorityTo.get(String(issue.priority ?? '')) ?? issue.priority,
      customFieldValues: mappedValues,
      rank,
    };
    const unset: Record<string, 1> = { sprint: 1, milestone: 1, fixVersion: 1, affectsVersions: 1, backlogOrder: 1 };
    // The moved issue leaves a parent that stays behind; subtasks keep their parent, which moves with them.
    if (isRoot && issue.parent && !movedIds.has(String(issue.parent))) unset.parent = 1;
    const push = issue.key ? { previousKeys: { key: issue.key, project: issue.project } } : undefined;

    let newKey = '';
    for (let attempt = 0; ; attempt++) {
      const counter = await Project.findByIdAndUpdate(target._id, { $inc: { nextIssueNumber: 1 } }, { new: true }).select('key nextIssueNumber').lean();
      newKey = `${counter!.key}-${counter!.nextIssueNumber ?? 1}`;
      try {
        await Issue.updateOne({ _id: issue._id }, { $set: { ...set, key: newKey }, $unset: unset, ...(push ? { $push: push } : {}) });
        break;
      } catch (err) {
        if (!isKeyClash(err) || attempt >= 25) throw err;
      }
    }
    await issueHistoryService.recordFieldChanges(String(issue._id), userId, [
      { field: 'project', fromValue: sourceProject?.key ?? String(sourceProjectId), toValue: target.key },
      { field: 'key', fromValue: issue.key ?? null, toValue: newKey },
      ...(status !== issue.status ? [{ field: 'status', fromValue: issue.status, toValue: status }] : []),
    ]);
    results.push({ id: issue._id, key: newKey, previousKey: issue.key });
  }

  // Stage estimates carry their project too.
  await StageEstimate.updateMany({ issue: { $in: tree.map((i) => i._id) } }, { $set: { project: target._id } });
  notifyProjectRefresh(String(sourceProjectId));
  notifyProjectRefresh(String(target._id));
  return {
    _id: String(results[0].id),
    key: results[0].key,
    previousKey: results[0].previousKey,
    moved: results.length,
    project: { _id: String(target._id), key: target.key },
  };
}

/** An issue found by a key it had before it moved (AUT-125), or null. */
export async function findByPreviousKey(projectId: string, key: string): Promise<{ _id: Oid; project: Oid } | null> {
  if (!mongoose.isValidObjectId(projectId)) return null;
  const k = String(key).trim().toUpperCase();
  return (await Issue.findOne({ previousKeys: { $elemMatch: { project: new mongoose.Types.ObjectId(projectId), key: k } } })
    .select('_id project')
    .lean()) as { _id: Oid; project: Oid } | null;
}
