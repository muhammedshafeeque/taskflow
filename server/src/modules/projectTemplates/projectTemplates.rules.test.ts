import { getDefaultEstimateApprovalRules } from '../projectRules/projectRules.defaultPack';

describe('project template rule snapshots', () => {
  it('default estimate approval pack has expected rule count and triggers', () => {
    const rules = getDefaultEstimateApprovalRules();
    expect(rules.length).toBe(6);
    expect(rules.some((r) => r.trigger === 'issue.updated')).toBe(true);
    expect(rules.some((r) => r.trigger === 'worklog.creating')).toBe(true);
    expect(rules.some((r) => r.trigger === 'estimate.submitted')).toBe(true);
    // The two "only your own issues" rules wait for an administrator to choose designations (AUT-94).
    expect(rules.filter((r) => !r.enabled).map((r) => r.trigger)).toEqual(['issue.updated', 'worklog.creating']);
  });
});
