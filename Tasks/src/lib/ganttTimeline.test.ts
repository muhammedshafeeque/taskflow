import { buildGanttTasks } from './ganttTimeline';
import type { ProjectTimeline } from './api';

describe('Gantt conflicts (AUT-130)', () => {
  it('marks an issue that starts before its blocker allows', () => {
    const timeline: ProjectTimeline = {
      range: { start: '2027-01-04', end: '2027-01-15' },
      issues: [
        { id: 'a', key: 'BLD-1', title: 'A', type: 'Task', status: 'Todo', fixVersionIds: [], startDate: '2027-01-04', dueDate: '2027-01-11', progress: 0 },
        { id: 'b', key: 'BLD-2', title: 'B', type: 'Task', status: 'Todo', fixVersionIds: [], startDate: '2027-01-11', dueDate: '2027-01-12', progress: 0 },
      ],
      milestones: [],
      versions: [],
      dependencies: [{ from: 'a', to: 'b', conflict: true }],
      parentEdges: [],
      conflicts: [{ linkId: 'l', from: { id: 'a', key: 'BLD-1', end: '2027-01-11' }, to: { id: 'b', key: 'BLD-2', start: '2027-01-11' }, lagDays: 0, earliestStart: '2027-01-12', daysEarly: 1 }],
    };
    const tasks = buildGanttTasks({ timeline, showIssues: true, showMilestones: false, showBaseline: false, highlightCritical: false, collapseSubtasks: false });
    expect(tasks.find((t) => t.id === 'b')?.custom_class).toContain('gantt-conflict');
    expect(tasks.find((t) => t.id === 'a')?.custom_class ?? '').not.toContain('gantt-conflict');
    expect(tasks.find((t) => t.id === 'b')?.dependencies).toBe('a');
  });
});
