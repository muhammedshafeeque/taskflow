/**
 * AUT-241: the status, type and priority choices on a report come from the chosen project, or from every project
 * when none is chosen, so a "QA" status or a "Support" type can be filtered by. A value a saved report still uses
 * but no project has any more is kept and marked, so the filter isn't dropped without a word.
 */
import { DEFAULT_ISSUE_TYPE_NAMES, DEFAULT_PRIORITY_NAMES, DEFAULT_STATUS_NAMES, sortStatuses } from '@shared/projectStatuses';

type Named = { name: string; order?: number };
export type ReportProject = { _id: string; statuses?: Named[]; issueTypes?: Named[]; priorities?: Named[] };
export type ReportFilterOption = { value: string; label: string; unused?: boolean };
export type ReportFilterChoices = { statuses: ReportFilterOption[]; types: ReportFilterOption[]; priorities: ReportFilterOption[] };

const names = (list: Named[] | undefined, fallback: readonly string[]) => (list?.length ? sortStatuses(list).map((x) => x.name) : [...fallback]);

function merge(lists: string[][], saved: string[] = []): ReportFilterOption[] {
  const seen = new Set<string>();
  const out: ReportFilterOption[] = [];
  for (const list of lists) {
    for (const n of list) {
      if (!n || seen.has(n)) continue;
      seen.add(n);
      out.push({ value: n, label: n });
    }
  }
  for (const n of saved) {
    if (n && !seen.has(n)) {
      seen.add(n);
      out.push({ value: n, label: `${n} (no longer used)`, unused: true });
    }
  }
  return out;
}

export function reportFilterChoices(
  projects: ReportProject[],
  projectId: string,
  saved: { statuses?: string[]; types?: string[]; priorities?: string[] } = {}
): ReportFilterChoices {
  const chosen = projectId ? projects.filter((p) => p._id === projectId) : projects;
  const pool = chosen.length ? chosen : [{ _id: '' } as ReportProject];
  return {
    statuses: merge(pool.map((p) => names(p.statuses, DEFAULT_STATUS_NAMES)), saved.statuses),
    types: merge(pool.map((p) => names(p.issueTypes, DEFAULT_ISSUE_TYPE_NAMES)), saved.types),
    priorities: merge(pool.map((p) => names(p.priorities, DEFAULT_PRIORITY_NAMES)), saved.priorities),
  };
}
