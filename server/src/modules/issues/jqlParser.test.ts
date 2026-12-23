import { parseJql } from './jqlParser';

describe('parseJql', () => {
  it('parses simple equality and order by', () => {
    const result = parseJql('project = ABC order by created asc');

    expect(result.filter).toEqual({ project: 'ABC' });
    expect(result.order).toEqual({ field: 'createdAt', direction: 1 });
  });

  it('maps assignee = me to concrete user id', () => {
    const result = parseJql('assignee = me', 'user-123');

    expect(result.filter).toEqual({ assignee: 'user-123' });
  });

  it('supports IN and NOT IN clauses', () => {
    const inResult = parseJql('status in (Open, "In Progress")');
    const notInResult = parseJql('labels not in (bug, urgent)');

    expect(inResult.filter).toEqual({ status: { $in: ['Open', 'In Progress'] } });
    expect(notInResult.filter).toEqual({ labels: { $nin: ['bug', 'urgent'] } });
  });

  it('keeps issue keys whole', () => {
    // An issue moved to another project still answers to its old key (AUT-125).
    expect(parseJql('key = APP-12', 'u1').filter).toEqual({ $or: [{ key: 'APP-12' }, { 'previousKeys.key': 'APP-12' }] });
    expect(parseJql('key in (APP-1, WEB-22)', 'u1').filter).toEqual({ key: { $in: ['APP-1', 'WEB-22'] } });
  });

  it('parses OR expressions into $or filter', () => {
    const result = parseJql('status = Open OR status = Closed');
    expect(result.filter).toEqual({
      $or: [{ status: 'Open' }, { status: 'Closed' }],
    });
  });

  describe('negation and errors (AUT-79)', () => {
    const SPRINT = '64b000000000000000000001';
    const USER = '64b0000000000000000000aa';

    it('reads != as not equal, for every field', () => {
      expect(parseJql('project = AUT AND status != Done').filter).toEqual({ $and: [{ project: 'AUT' }, { status: { $ne: 'Done' } }] });
      expect(parseJql('status!=Done').filter).toEqual({ status: { $ne: 'Done' } });
      expect(parseJql('priority != High').filter).toEqual({ priority: { $ne: 'High' } });
      expect(parseJql('type != Bug').filter).toEqual({ type: { $ne: 'Bug' } });
      expect(parseJql('labels != urgent').filter).toEqual({ labels: { $ne: 'urgent' } });
      expect(parseJql('project != AUT').filter).toEqual({ project: { $ne: 'AUT' } });
      expect(parseJql(`assignee != ${USER}`).filter).toEqual({ assignee: { $ne: USER } });
      expect(parseJql(`sprint != ${SPRINT}`).filter).toEqual({ sprint: { $ne: SPRINT } });
      expect(parseJql('sprint != backlog').filter).toEqual({ sprint: { $ne: null } });
      expect(parseJql('status != "In Progress"').filter).toEqual({ status: { $ne: 'In Progress' } });
    });

    it('handles me and currentUser() anywhere in the query', () => {
      expect(parseJql('assignee != me', 'u1').filter).toEqual({ assignee: { $ne: 'u1' } });
      expect(parseJql('project = AUT AND assignee = currentUser()', 'u1').filter).toEqual({ $and: [{ project: 'AUT' }, { assignee: 'u1' }] });
      expect(parseJql('status = Done OR assignee = me', 'u1').filter).toEqual({ $or: [{ status: 'Done' }, { assignee: 'u1' }] });
      expect(parseJql(`assignee not in (me, ${USER})`, 'u1').filter).toEqual({ assignee: { $nin: ['u1', USER] } });
    });

    it('supports NOT IN and IS [NOT] EMPTY on every field', () => {
      expect(parseJql('status not in (Done, Closed)').filter).toEqual({ status: { $nin: ['Done', 'Closed'] } });
      expect(parseJql(`sprint not in (${SPRINT}, backlog)`).filter).toEqual({ sprint: { $nin: [SPRINT, null] } });
      expect(parseJql('assignee is empty').filter).toEqual({ assignee: { $in: [null] } });
      expect(parseJql('labels is not empty').filter).toEqual({ labels: { $nin: [null, []] } });
    });

    it('keeps ids that start with a digit whole', () => {
      expect(parseJql(`sprint = ${SPRINT}`).filter).toEqual({ sprint: SPRINT });
    });

    it('rejects unsupported operators and bad values with a 400', () => {
      for (const jql of ['created > 2026-01-01', 'status <= Done', 'title !~ foo', 'status was Done', 'status']) {
        expect(() => parseJql(jql)).toThrow(expect.objectContaining({ statusCode: 400 }));
      }
      expect(() => parseJql('status > Done')).toThrow(/unsupported operator ">" after "status"/);
      expect(() => parseJql('status !=')).toThrow(/needs a value/);
      expect(() => parseJql('assignee != john')).toThrow(/not a valid assignee/);
      expect(() => parseJql('status in ()')).toThrow(/at least one value/);
    });
  });
});
