import { buildTree, canMove, type OrgNode } from './orgChartTree';

const n = (id: string, managerId: string | null, extra: Partial<OrgNode> = {}): OrgNode => ({ id, name: id, managerId, reports: 0, ...extra });

describe('org chart tree (AUT-188)', () => {
  const nodes = [n('carl', null), n('dev', 'carl'), n('jo', 'dev'), n('kim', 'dev'), n('open:1:0', 'dev', { name: 'Open position', open: true }), n('pam', 'carl')];

  it('nests people under their managers, open positions last', () => {
    const [root] = buildTree(nodes, ['carl']);
    expect(root.children.map((c) => c.id)).toEqual(['dev', 'pam']);
    expect(root.children[0].children.map((c) => c.id)).toEqual(['jo', 'kim', 'open:1:0']);
  });

  it("won't move someone under themselves or their own report, or move an open position", () => {
    expect(canMove(nodes, 'kim', 'jo')).toBe(true);
    expect(canMove(nodes, 'dev', 'jo')).toBe(false);
    expect(canMove(nodes, 'carl', 'kim')).toBe(false);
    expect(canMove(nodes, 'jo', 'jo')).toBe(false);
    expect(canMove(nodes, 'open:1:0', 'pam')).toBe(false);
  });
});
