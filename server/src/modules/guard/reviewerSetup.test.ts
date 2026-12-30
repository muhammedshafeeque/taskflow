import { grantLink, reviewerSetupResult } from './reviewerSetup';

const F = 'taskflow.guard.finance';
const A = 'taskflow.guard.access';

describe('Control guard reviewers setup item (AUT-281)', () => {
  it('is done when every kind of alert has two reviewers', () => {
    expect(reviewerSetupResult([{ permission: F, what: 'Money alerts', names: ['Asha', 'Ravi'] }, { permission: A, what: 'Access alerts', names: ['Asha', 'Ravi', 'Mina'] }])).toEqual({ status: 'ok' });
  });

  it('names the permission, who holds it, and links to granting only what is short', () => {
    const r = reviewerSetupResult([{ permission: F, what: 'Money alerts', names: ['Asha'] }, { permission: A, what: 'Access alerts', names: ['Asha', 'Ravi'] }]);
    expect(r.status).toBe('warning');
    expect(r.message).toContain(`Money alerts need the ${F} permission, and only Asha has it.`);
    expect(r.message).not.toContain(A);
    expect(r.link).toBe(`/users?grant=${encodeURIComponent(F)}`);
  });

  it('says when nobody holds a permission and links to both when both are short', () => {
    const r = reviewerSetupResult([{ permission: F, what: 'Money alerts', names: [] }, { permission: A, what: 'Access alerts', names: ['Ravi'] }]);
    expect(r.message).toContain(`Money alerts need the ${F} permission, and nobody has it.`);
    expect(r.message).toContain(`Access alerts need the ${A} permission, and only Ravi has it.`);
    expect(r.link).toBe(grantLink([F, A]));
    expect(new URLSearchParams(r.link!.split('?')[1]).get('grant')).toBe(`${F},${A}`);
  });
});
