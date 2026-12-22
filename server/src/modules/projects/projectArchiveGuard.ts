import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';

/**
 * Project archive guards (AUT-122). An archived project is read-only: it keeps all its history, search and reports
 * can still include it, but nothing new is added (issues, sprints, work logs) and lists, pickers and boards hide it
 * unless they ask for archived projects.
 *
 * Only mongoose and ApiError are imported here, and the Project model is read through mongoose, so the issue, sprint
 * and work log models can use these guards without an import cycle.
 */

/** How a project list treats archived projects: `exclude` (the default everywhere), `include` or `only`. */
export type ArchivedFilter = 'exclude' | 'include' | 'only';

export function parseArchivedFilter(raw: unknown): ArchivedFilter {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'include' || v === 'all' || v === 'true') return 'include';
  if (v === 'only') return 'only';
  return 'exclude';
}

/** The Mongo condition for a project query; `{}` when archived projects are included. */
export function archivedCondition(filter: ArchivedFilter): Record<string, unknown> {
  if (filter === 'include') return {};
  if (filter === 'only') return { archived: true };
  return { archived: { $ne: true } };
}

function projectModel() {
  return mongoose.model('Project') as mongoose.Model<{ name: string; key: string; archived?: boolean }>;
}

export function archivedMessage(p: { key?: string; name?: string }): string {
  const name = p.key || p.name;
  return `${name ? `Project ${name}` : 'This project'} is archived and read-only. Restore it to make changes.`;
}

/** True when the project exists and is archived. */
export async function isProjectArchived(projectId: unknown): Promise<boolean> {
  if (!projectId || !mongoose.isValidObjectId(String(projectId))) return false;
  return Boolean(await projectModel().exists({ _id: String(projectId), archived: true }));
}

/** Refuses a change to an archived project with 409. */
export async function assertProjectWritable(projectId: unknown): Promise<void> {
  if (!projectId || !mongoose.isValidObjectId(String(projectId))) return;
  const p = await projectModel().findOne({ _id: String(projectId), archived: true }).select('key name').lean();
  if (p) throw new ApiError(409, archivedMessage(p));
}

/** Refuses a change to an issue of an archived project with 409. */
export async function assertIssueProjectWritable(issueId: unknown): Promise<void> {
  if (!issueId || !mongoose.isValidObjectId(String(issueId))) return;
  const issue = await mongoose.model('Issue').findById(String(issueId)).select('project').lean<{ project?: unknown }>();
  if (issue?.project) await assertProjectWritable(issue.project);
}
