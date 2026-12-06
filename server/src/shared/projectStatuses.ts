/**
 * A project's default and closed status (AUT-72), shared by the server and the web app so both pick the same one.
 *
 * - Default status: where new issues start when no status is given. Chosen in Settings → Statuses; when unset, or
 *   it no longer exists or is the closed status, it is the first open status in the workflow.
 * - Closed status: the one status marked `isClosed`. Older projects may still have several, which keep working
 *   until a closed status is picked in settings.
 */
export interface StatusLike {
  id?: string;
  name: string;
  order?: number;
  isClosed?: boolean;
}

/** Statuses in workflow order. */
export function sortStatuses<T extends StatusLike>(statuses: T[] | undefined | null): T[] {
  return [...(statuses ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** The status new issues start in, or undefined when the project has no statuses. */
export function defaultStatusOf<T extends StatusLike>(project: {
  statuses?: T[] | null;
  defaultStatusId?: string | null;
}): T | undefined {
  const list = sortStatuses(project.statuses);
  const chosen = project.defaultStatusId ? list.find((s) => s.id === project.defaultStatusId) : undefined;
  if (chosen && !chosen.isClosed) return chosen;
  return list.find((s) => !s.isClosed) ?? list[0];
}

/** Name of the status new issues start in; `fallback` when the project has no statuses. */
export function defaultStatusName(
  project: { statuses?: StatusLike[] | null; defaultStatusId?: string | null } | null | undefined,
  fallback = 'Backlog'
): string {
  return (project && defaultStatusOf(project)?.name) || fallback;
}

/** The closed status: the first one marked closed in workflow order. */
export function closedStatusOf<T extends StatusLike>(statuses: T[] | undefined | null): T | undefined {
  return sortStatuses(statuses).find((s) => s.isClosed);
}

/** Marks exactly one status as closed (by id) and every other one as open. */
export function withClosedStatus<T extends StatusLike>(statuses: T[], closedId: string): T[] {
  return statuses.map((s) => ({ ...s, isClosed: s.id === closedId }));
}
