import { normalizeSchedulingDependencies } from './timelineDependencies';
import { computeCriticalPath } from './criticalPath';

describe('normalizeSchedulingDependencies', () => {
  const ids = new Set(['a', 'b', 'c']);

  it('"A blocks B" makes A the predecessor of B', () => {
    const edges = normalizeSchedulingDependencies([{ sourceIssue: 'a', targetIssue: 'b', linkType: 'blocks' }], ids);
    expect(edges).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('"B is blocked by A" also makes A the predecessor of B', () => {
    const edges = normalizeSchedulingDependencies([{ sourceIssue: 'b', targetIssue: 'a', linkType: 'is_blocked_by' }], ids);
    expect(edges).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('both ways of writing the same link give one edge', () => {
    const edges = normalizeSchedulingDependencies(
      [
        { sourceIssue: 'a', targetIssue: 'b', linkType: 'blocks' },
        { sourceIssue: 'b', targetIssue: 'a', linkType: 'is_blocked_by' },
      ],
      ids
    );
    expect(edges).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('ignores relates_to and links to issues outside the set', () => {
    expect(normalizeSchedulingDependencies([{ sourceIssue: 'a', targetIssue: 'b', linkType: 'relates_to' }], ids)).toHaveLength(0);
    expect(normalizeSchedulingDependencies([{ sourceIssue: 'a', targetIssue: 'z', linkType: 'blocks' }], ids)).toHaveLength(0);
  });

  it('a simple chain A blocks B blocks C gives the critical path in real order', () => {
    const edges = normalizeSchedulingDependencies(
      [
        { sourceIssue: 'a', targetIssue: 'b', linkType: 'blocks' },
        { sourceIssue: 'c', targetIssue: 'b', linkType: 'is_blocked_by' },
      ],
      ids
    );
    const preds = (id: string) => edges.filter((e) => e.to === id).map((e) => e.from);
    const result = computeCriticalPath([
      { id: 'a', start: '2026-12-01', end: '2026-12-05', predecessors: preds('a') },
      { id: 'b', start: '2026-12-08', end: '2026-12-12', predecessors: preds('b') },
      { id: 'c', start: '2026-12-15', end: '2026-12-19', predecessors: preds('c') },
    ]);
    expect(preds('a')).toEqual([]);
    expect(preds('c')).toEqual(['b']);
    expect([...result.criticalIds].sort()).toEqual(['a', 'b', 'c']);
  });
});
