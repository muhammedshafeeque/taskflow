import { moveInList, rankDrop, rankDropId, rankMove, rankTargetId } from './rankDrag';

const list = ['a', 'b', 'c', 'd'].map((_id) => ({ _id, status: 'Todo' }));
const ids = (l: Array<{ _id: string }>) => l.map((i) => i._id);

function dropEvent(activeId: string, overId: string | null, startY: number, deltaY: number) {
  return {
    active: { id: activeId, rect: { current: { initial: null, translated: null } } },
    over: overId === null ? null : { id: overId, rect: { top: 100, height: 40 } },
    delta: { y: deltaY },
    activatorEvent: { clientY: startY },
  } as unknown as Parameters<typeof rankDrop>[0];
}

describe('rank drag helpers (AUT-75)', () => {
  it('moves an item before or after another', () => {
    expect(ids(moveInList(list, 'd', 'b', 'before'))).toEqual(['a', 'd', 'b', 'c']);
    expect(ids(moveInList(list, 'a', 'c', 'after'))).toEqual(['b', 'c', 'a', 'd']);
    expect(moveInList(list, 'a', 'c', 'after', { status: 'Done' }).find((i) => i._id === 'a')?.status).toBe('Done');
    expect(moveInList(list, 'x', 'c', 'after')).toBe(list);
  });

  it('tells issue drop targets from column targets', () => {
    expect(rankTargetId(rankDropId('abc'))).toBe('abc');
    expect(rankTargetId('In Progress')).toBeNull();
  });

  it('places the issue above or below the middle of the one under the pointer', () => {
    // Target spans 100..140, middle 120.
    expect(rankDrop(dropEvent('a', rankDropId('b'), 50, 60))).toEqual({ target: 'b', place: 'before' });
    expect(rankDrop(dropEvent('a', rankDropId('b'), 50, 80))).toEqual({ target: 'b', place: 'after' });
    expect(rankDrop(dropEvent('a', 'Done', 50, 80))).toEqual({ area: 'Done' });
    expect(rankDrop(dropEvent('a', rankDropId('a'), 50, 80))).toBeNull();
    expect(rankDrop(dropEvent('a', null, 50, 80))).toBeNull();
  });

  it('builds the API body', () => {
    expect(rankMove('b', 'before')).toEqual({ before: 'b' });
    expect(rankMove('b', 'after')).toEqual({ after: 'b' });
  });
});
