import { reportFilterChoices } from './reportFilterOptions';

const qa = {
  _id: 'qa',
  statuses: [{ name: 'Open', order: 0 }, { name: 'QA', order: 1 }, { name: 'Shipped', order: 2 }],
  issueTypes: [{ name: 'Support', order: 0 }, { name: 'Bug', order: 1 }],
  priorities: [{ name: 'P1', order: 0 }, { name: 'P2', order: 1 }],
};
const plain = { _id: 'plain' };

describe('report filter choices (AUT-241)', () => {
  it('offers the chosen project’s own statuses, types and priorities', () => {
    const c = reportFilterChoices([qa, plain], 'qa');
    expect(c.statuses.map((o) => o.value)).toEqual(['Open', 'QA', 'Shipped']);
    expect(c.types.map((o) => o.value)).toEqual(['Support', 'Bug']);
    expect(c.priorities.map((o) => o.value)).toEqual(['P1', 'P2']);
  });

  it('combines every project without duplicates when none is chosen', () => {
    const c = reportFilterChoices([qa, plain], '');
    expect(c.statuses.map((o) => o.value)).toEqual(['Open', 'QA', 'Shipped', 'Backlog', 'Todo', 'In Progress', 'Done']);
    expect(c.types.map((o) => o.value)).toEqual(['Support', 'Bug', 'Task', 'Story', 'Epic']);
  });

  it('keeps a saved value no project has any more, marked as no longer used', () => {
    const c = reportFilterChoices([qa], 'qa', { statuses: ['QA', 'Review'] });
    expect(c.statuses.at(-1)).toEqual({ value: 'Review', label: 'Review (no longer used)', unused: true });
  });
});
