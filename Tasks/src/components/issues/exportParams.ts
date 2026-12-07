/** Query keys of the list request that are about paging or auth, not about which issues are shown. */
const NOT_FILTERS = new Set(['token', 'page', 'limit']);

/**
 * The Export request for the current list view (AUT-84): every filter the list request uses, so the file holds exactly
 * the issues the list shows (Open/My tabs' statusExclude, the My tab's assignee, sprint, milestone, versions, dates,
 * search, sort…). Built from the list params themselves, so a filter added to the list can't be forgotten here.
 */
export function exportParamsFromList(
  listParams: Record<string, unknown>,
  opts: { projectId?: string; jql?: string } = {}
): Record<string, string> {
  const params: Record<string, string> = {};
  if (opts.projectId) params.project = opts.projectId;
  if (opts.jql?.trim()) {
    params.jql = opts.jql.trim();
    return params;
  }
  for (const [key, value] of Object.entries(listParams)) {
    if (NOT_FILTERS.has(key) || value === undefined || value === null || value === '') continue;
    params[key] = Array.isArray(value) ? value.join(',') : String(value);
  }
  return params;
}
