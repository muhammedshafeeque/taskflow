import { heldWithoutExceptions } from './heldPermissions';
import type { AccessSource } from './api';

const src = (kind: string, label: string, because: string[] = []): AccessSource => ({ kind, label, because: because.map((code) => ({ code, label: code })) });
const perm = (code: string, sources: AccessSource[]) => ({ code, label: code, group: 'G', sources });

describe('what someone holds without their exceptions (AUT-226)', () => {
  it('counts roles it builds on and access rules, and leaves out what an exception added', () => {
    const held = heldWithoutExceptions({
      permissions: [
        perm('hrms.leave.read', [src('inherited_role', 'Role "Junior", which builds on "Employee"')]),
        perm('crm.deal.read', [src('access_rule', 'Access rule "Sales team": role "Seller"')]),
        perm('billing.invoice.read', [src('exception', 'Exception granted')]),
      ],
      revoked: [],
    });
    expect([...held.keys()].sort()).toEqual(['crm.deal.read', 'hrms.leave.read']);
    expect(held.get('hrms.leave.read')).toEqual({ labels: ['Role "Junior", which builds on "Employee"'], removable: true });
  });

  it('keeps a permission an exception took away, with where it would come from', () => {
    const held = heldWithoutExceptions({
      permissions: [],
      revoked: [{ code: 'crm.deal.read', label: 'x', group: 'G', by: null, stillHeld: false, sources: [src('role', 'Role "Seller"')] }],
    });
    expect(held.get('crm.deal.read')).toEqual({ labels: ['Role "Seller"'], removable: true });
  });

  it('marks a permission that only comes with a broader one, or with every account, as not removable', () => {
    const held = heldWithoutExceptions({
      permissions: [
        perm('auth.user.list', [src('role', 'Role "Dev"', ['issue.issue.create'])]),
        perm('me.profile.read', [src('everyone', 'Everyone with an account has this')]),
        perm('issue.issue.read', [src('role', 'Role "Dev"', ['issue.issue.update']), src('access_rule', 'Access rule "QA": role "Tester"')]),
      ],
      revoked: [],
    });
    expect(held.get('auth.user.list')).toEqual({ labels: ['Role "Dev", through issue.issue.create'], removable: false });
    expect(held.get('me.profile.read')?.removable).toBe(false);
    expect(held.get('issue.issue.read')?.removable).toBe(true);
  });
});
