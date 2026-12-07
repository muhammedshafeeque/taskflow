import { applyFiltersToListParams, DEFAULT_FILTERS, type FiltersShape } from './constants';
import { exportParamsFromList } from './exportParams';

describe('exportParamsFromList (AUT-84)', () => {
  it('sends every active list filter, and drops paging and the token', () => {
    const filters: FiltersShape = {
      ...DEFAULT_FILTERS,
      status: ['To Do', 'In Progress'],
      sprint: ['s1'],
      milestone: ['m1'],
      fixVersion: ['v1'],
      affectsVersions: ['v0'],
      hasEstimate: true,
      hasParent: false,
      hasDueDate: true,
      dueDatePreset: 'overdue',
      hasStartDate: false,
      unassigned: true,
      q: 'login',
      sort: 'rank',
    };
    const list: Record<string, string | number> = { page: 3, limit: 20, token: 'secret', project: 'p1', statusExclude: 'Done,Closed' };
    applyFiltersToListParams(list, filters);

    expect(exportParamsFromList(list, { projectId: 'p1' })).toEqual({
      project: 'p1',
      statusExclude: 'Done,Closed',
      status: 'To Do,In Progress',
      sprint: 's1',
      milestone: 'm1',
      fixVersion: 'v1',
      affectsVersions: 'v0',
      hasEstimate: 'true',
      hasParent: 'false',
      hasDueDate: 'true',
      dueDate: 'overdue',
      hasStartDate: 'false',
      unassigned: 'true',
      q: 'login',
      sort: 'rank',
    });
  });

  it('keeps the My tab assignee and the Open tab exclusion', () => {
    const list = { page: 1, limit: 20, token: 't', project: 'p1', statusExclude: 'Done', assignee: 'me-id' };
    expect(exportParamsFromList(list, { projectId: 'p1' })).toEqual({ project: 'p1', statusExclude: 'Done', assignee: 'me-id' });
  });

  it('All issues: keeps the chosen projects; empty values are left out', () => {
    expect(exportParamsFromList({ page: 1, limit: 20, token: 't', project: 'a,b', q: '', status: undefined })).toEqual({ project: 'a,b' });
  });

  it('JQL mode exports the query only', () => {
    const list = { page: 1, limit: 20, token: 't', jql: 'status != Done' };
    expect(exportParamsFromList(list, { projectId: 'p1', jql: ' status != Done ' })).toEqual({ project: 'p1', jql: 'status != Done' });
  });
});
