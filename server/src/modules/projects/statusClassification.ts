import { Project } from './project.model';
import { closedFromName, LEGACY_CLOSED_STATUS_NAMES } from '../../shared/projectStatuses';

type StatusLike = { name?: string; isClosed?: boolean };

/**
 * Whether a status name reads as closed (AUT-241: whole words, and "Not done" is open). Used only for a status saved
 * without a closed flag; the startup migration writes that flag on every project, so this rarely runs.
 */
export function inferClosedFromName(name: string): boolean {
  return closedFromName(name).closed;
}

/** A project's own closed flag decides. A project that stores no statuses keeps the old closed names. */
export function isClosedStatus(statusName: string, statuses?: StatusLike[]): boolean {
  const normalizedName = String(statusName ?? '').trim();
  if (!normalizedName) return false;
  const list = statuses ?? [];
  if (!list.length) return LEGACY_CLOSED_STATUS_NAMES.includes(normalizedName);
  const configured = list.find((s) => String(s.name ?? '') === normalizedName);
  // An issue left in a status the project no longer has is judged by its name, whole words only.
  if (!configured) return inferClosedFromName(normalizedName);
  if (configured.isClosed !== undefined && configured.isClosed !== null) return Boolean(configured.isClosed);
  return inferClosedFromName(normalizedName);
}

export function getClosedStatusNamesFromStatuses(statuses?: StatusLike[]): string[] {
  const list = Array.isArray(statuses) ? statuses : [];
  if (list.length === 0) return [...LEGACY_CLOSED_STATUS_NAMES];
  return list
    .filter((s) => isClosedStatus(String(s.name ?? ''), list))
    .map((s) => String(s.name ?? ''))
    .filter(Boolean);
}

export async function getClosedStatusNamesForProject(projectId: string): Promise<string[]> {
  const project = await Project.findById(projectId).select('statuses').lean();
  const names = getClosedStatusNamesFromStatuses((project as { statuses?: StatusLike[] } | null)?.statuses);
  return names.length > 0 ? names : [...LEGACY_CLOSED_STATUS_NAMES];
}
