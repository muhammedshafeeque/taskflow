import {
  getClosedStatusNamesFromStatuses,
  inferClosedFromName,
  isClosedStatus,
} from './statusClassification';

describe('statusClassification', () => {
  it('infers closed status names from legacy keywords', () => {
    expect(inferClosedFromName('Done')).toBe(true);
    expect(inferClosedFromName('Resolved by QA')).toBe(true);
    expect(inferClosedFromName('In Progress')).toBe(false);
  });

  it('prefers configured isClosed flag over name inference', () => {
    const statuses = [
      { name: 'Done', isClosed: false },
      { name: 'Review', isClosed: true },
    ];

    expect(isClosedStatus('Done', statuses)).toBe(false);
    expect(isClosedStatus('Review', statuses)).toBe(true);
  });

  it('returns fallback closed names when statuses are empty', () => {
    expect(getClosedStatusNamesFromStatuses([])).toEqual(['Done', 'Closed', 'Resolved']);
  });

  it('collects only closed statuses from configured list', () => {
    const statuses = [
      { name: 'Backlog', isClosed: false },
      { name: 'Done', isClosed: true },
      { name: 'Resolved', isClosed: true },
    ];

    expect(getClosedStatusNamesFromStatuses(statuses)).toEqual(['Done', 'Resolved']);
  });

  it('AUT-241: matches whole words only, and a negation keeps a status open', () => {
    expect(inferClosedFromName('Unresolved')).toBe(false);
    expect(inferClosedFromName('Not done')).toBe(false);
    expect(inferClosedFromName('Incomplete')).toBe(false);
    expect(inferClosedFromName('Closed - won’t fix')).toBe(true);
    expect(isClosedStatus('Unresolved', [{ name: 'Unresolved' }])).toBe(false);
  });

  it('AUT-241: a project whose closed status is Shipped', () => {
    const statuses = [
      { name: 'Open', isClosed: false },
      { name: 'Done', isClosed: false },
      { name: 'Shipped', isClosed: true },
    ];
    expect(isClosedStatus('Shipped', statuses)).toBe(true);
    expect(isClosedStatus('Done', statuses)).toBe(false);
    expect(getClosedStatusNamesFromStatuses(statuses)).toEqual(['Shipped']);
  });
});
