import { buildLanes, lanePatch, laneCellId, parseLaneCellId, wipState, NO_LANE } from './swimlanes';
import type { Issue } from '../../lib/api';

const issue = (over: Partial<Issue>): Issue => ({ _id: Math.random().toString(36).slice(2), title: 't', type: 'Task', status: 'Todo', priority: 'Medium', ...over } as Issue);

describe('board swimlanes (AUT-124)', () => {
  it('groups cards by assignee, by name with unassigned last', () => {
    const lanes = buildLanes(
      [issue({ assignee: { _id: 'z', name: 'Zed', email: '' } }), issue({}), issue({ assignee: { _id: 'a', name: 'Ana', email: '' } })],
      'assignee'
    );
    expect(lanes.map((l) => l.label)).toEqual(['Ana', 'Zed', 'Unassigned']);
    expect(lanes[2].key).toBe(NO_LANE);
  });

  it('groups by parent and by priority in the project order', () => {
    const byParent = buildLanes([issue({ parent: { _id: 'p1', key: 'APP-9', title: 'Sign-in' } }), issue({})], 'parent');
    expect(byParent.map((l) => l.label)).toEqual(['APP-9 Sign-in', 'No epic or parent']);
    const byPriority = buildLanes([issue({ priority: 'Low' }), issue({ priority: 'Highest' }), issue({ priority: 'Odd' })], 'priority', ['Lowest', 'Low', 'Medium', 'High', 'Highest']);
    expect(byPriority.map((l) => l.key)).toEqual(['Highest', 'Low', 'Odd']);
  });

  it('keeps every card in one row when there are no swimlanes', () => {
    expect(buildLanes([issue({}), issue({})], 'none')).toHaveLength(1);
  });

  it('turns a move into another row into the field change', () => {
    expect(lanePatch('assignee', 'u1')).toEqual({ assignee: 'u1' });
    expect(lanePatch('assignee', NO_LANE)).toEqual({ assignee: '' });
    expect(lanePatch('parent', NO_LANE)).toEqual({ parent: null });
    expect(lanePatch('priority', 'High')).toEqual({ priority: 'High' });
    expect(lanePatch('priority', NO_LANE)).toBeNull();
  });

  it('round-trips drop-area ids, including statuses with separators', () => {
    expect(parseLaneCellId(laneCellId('a|b', 'In Progress|x'))).toEqual({ laneKey: 'a|b', statusId: 'In Progress|x' });
    expect(parseLaneCellId('Todo')).toBeNull();
  });

  it('flags columns over their maximum or under their minimum', () => {
    expect(wipState(4, null, 3)).toBe('over');
    expect(wipState(0, 1, 3)).toBe('under');
    expect(wipState(3, 1, 3)).toBe('ok');
    expect(wipState(3)).toBe('ok');
  });
});
