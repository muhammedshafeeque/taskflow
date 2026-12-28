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

/**
 * AUT-241: the built-in workflow, issue types and priorities, written once. A new project is created with them as
 * its own, so the rest of the app reads the project's lists and these are only the starting point.
 */
export const DEFAULT_PROJECT_STATUSES: ReadonlyArray<Required<Pick<StatusLike, 'name' | 'order' | 'isClosed'>> & { id: string }> = [
  { id: 'backlog', name: 'Backlog', order: 0, isClosed: false },
  { id: 'todo', name: 'Todo', order: 1, isClosed: false },
  { id: 'inprogress', name: 'In Progress', order: 2, isClosed: false },
  { id: 'done', name: 'Done', order: 3, isClosed: true },
];
export const DEFAULT_ISSUE_TYPES: ReadonlyArray<{ id: string; name: string; order: number }> = ['Task', 'Bug', 'Story', 'Epic'].map((name, order) => ({ id: name.toLowerCase(), name, order }));
export const DEFAULT_PRIORITIES: ReadonlyArray<{ id: string; name: string; order: number }> = ['Lowest', 'Low', 'Medium', 'High', 'Highest'].map((name, order) => ({ id: name.toLowerCase(), name, order }));
export const DEFAULT_STATUS_NAMES: readonly string[] = DEFAULT_PROJECT_STATUSES.map((s) => s.name);
export const DEFAULT_ISSUE_TYPE_NAMES: readonly string[] = DEFAULT_ISSUE_TYPES.map((t) => t.name);
export const DEFAULT_PRIORITY_NAMES: readonly string[] = DEFAULT_PRIORITIES.map((p) => p.name);

/** Fresh copies of the built-in lists, for a new project or a project that has none stored. */
export const defaultProjectStatuses = () => DEFAULT_PROJECT_STATUSES.map((s) => ({ ...s }));
export const defaultIssueTypes = () => DEFAULT_ISSUE_TYPES.map((t) => ({ ...t }));
export const defaultPriorities = () => DEFAULT_PRIORITIES.map((p) => ({ ...p }));

/**
 * Status names that counted as closed in very old projects that store no statuses at all. A project with statuses
 * uses its own closed flag instead.
 */
export const LEGACY_CLOSED_STATUS_NAMES: readonly string[] = ['Done', 'Closed', 'Resolved'];

const CLOSED_WORDS = new Set(['done', 'closed', 'clossed', 'resolved', 'completed']);
const NEGATIONS = new Set(['not', 'no', 'non', 'never', 'un', 'pending', 'awaiting', 'waiting']);

/**
 * Whether a status name reads as closed, for a status saved before projects had a closed flag (AUT-241). Whole words
 * only, so "Unresolved" is open, and a negation ("Not done", "Waiting: done by vendor") makes it open too. `sure` is false
 * when the name holds a closed word in part or next to a negation, so a person should check it.
 */
export function closedFromName(name: string): { closed: boolean; sure: boolean } {
  const lower = String(name ?? '').trim().toLowerCase();
  const words = lower.split(/[^a-z]+/).filter(Boolean);
  const hasWord = words.some((w) => CLOSED_WORDS.has(w));
  const negated = words.some((w) => NEGATIONS.has(w));
  const inPart = !hasWord && [...CLOSED_WORDS].some((w) => lower.includes(w));
  return { closed: hasWord && !negated, sure: !(inPart || (hasWord && negated)) };
}
