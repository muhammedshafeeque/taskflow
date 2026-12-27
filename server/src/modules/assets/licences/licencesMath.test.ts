import { choiceChange, nextRenewal, reclaimable, renewalSnapshot, ruleMatches } from './licencesMath';

// AUT-213: licence lifecycle rules.
const none = { teamIds: [], departments: [], designations: [], levels: [], roleIds: [] };

describe('licence lifecycle rules', () => {
  it('matches people on every filled-in condition, and an empty rule matches nobody', () => {
    const dev = { teamIds: ['t1'], department: 'Engineering', designation: 'Software Engineer', level: 'Junior', roleId: 'r1' };
    expect(ruleMatches({ ...none, teamIds: ['t1', 't2'] }, dev)).toBe(true);
    expect(ruleMatches({ ...none, departments: ['engineering'], levels: ['Senior'] }, dev)).toBe(false);
    expect(ruleMatches({ ...none, designations: ['software engineer'], roleIds: ['r1'] }, dev)).toBe(true);
    expect(ruleMatches(none, dev)).toBe(false);
  });

  it('suggests reducing a licence used under 70%, with its saving', () => {
    const s = renewalSnapshot({ seatsTotal: 10, seatCost: 100, billingPeriod: 'monthly', currency: 'USD' }, 4, 3);
    expect(s).toMatchObject({ utilisationPercent: 40, unusedSeats: 6, annualCost: 12000, suggestedSeats: 4, suggestedSaving: 7200 });
    expect(renewalSnapshot({ seatsTotal: 10, seatCost: 100, billingPeriod: 'yearly' }, 9, null)).toMatchObject({ utilisationPercent: 90, suggestedSeats: 10, suggestedSaving: 0 });
  });

  it('prices a renewal choice by the year', () => {
    const l = { seatsTotal: 10, seatCost: 100, billingPeriod: 'yearly' };
    expect(choiceChange(l, 'renew')).toBe(0);
    expect(choiceChange(l, 'reduce', 4)).toBe(-600);
    expect(choiceChange(l, 'cancel')).toBe(-1000);
    expect(choiceChange(l, 'reduce', 12)).toBe(200);
  });

  it('moves the renewal on by one term', () => {
    expect(nextRenewal(new Date('2026-12-31T00:00:00Z'), 'yearly').toISOString().slice(0, 10)).toBe('2027-12-31');
    expect(nextRenewal(new Date('2026-12-15T00:00:00Z'), 'monthly').toISOString().slice(0, 10)).toBe('2027-01-15');
  });

  it('suggests reclaiming seats left unused', () => {
    const now = new Date('2026-12-27T00:00:00Z');
    const old = new Date('2026-09-01T00:00:00Z');
    expect(reclaimable({ assignedAt: old, lastUsedAt: new Date('2026-10-01T00:00:00Z') }, 60, now, null).reclaim).toBe(true);
    expect(reclaimable({ assignedAt: old, lastUsedAt: new Date('2026-12-20T00:00:00Z') }, 60, now, null).reclaim).toBe(false);
    expect(reclaimable({ assignedAt: old }, 60, now, true).reclaim).toBe(false);
    expect(reclaimable({ assignedAt: old }, 60, now, false).reason).toContain('not installed');
    expect(reclaimable({ assignedAt: new Date('2026-12-01T00:00:00Z') }, 60, now, null).reclaim).toBe(false);
  });
});
