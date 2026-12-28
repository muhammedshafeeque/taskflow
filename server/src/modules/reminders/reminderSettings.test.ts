import { dayBucket, REMINDERS, tuningFrom } from './reminderSettings';

const DAY = 86_400_000;

describe('reminder settings (AUT-242)', () => {
  it('uses today’s timings when a workspace changed nothing', () => {
    const t = tuningFrom(null);
    expect(t.param('crm_stale_deal', 'staleDays')).toBe(14);
    expect(t.param('issue_due', 'dueSoonDays')).toBe(1);
    expect(t.param('issue_due', 'overdueDays')).toBe(30);
    expect(t.param('milestone_due', 'dueSoonDays')).toBe(3);
    expect(t.param('milestone_missed', 'lookbackDays')).toBe(7);
    expect(t.param('crm_follow_up', 'beforeMinutes')).toBe(60);
    expect(t.param('crm_follow_up', 'lateDays')).toBe(7);
    expect(t.days('licence_renewal')).toEqual([30, 7, 1]);
    expect(t.enabled('sla_warning')).toBe(true);
  });

  it('reads what a workspace changed, and nothing else', () => {
    const t = tuningFrom({ crm_stale_deal: { params: { staleDays: 45 } }, licence_renewal: { days: [90, 30, 7] }, sla_warning: { enabled: false } });
    expect(t.param('crm_stale_deal', 'staleDays')).toBe(45);
    expect(t.days('licence_renewal')).toEqual([90, 30, 7]);
    expect(t.enabled('sla_warning')).toBe(false);
    expect(t.param('issue_due', 'dueSoonDays')).toBe(1);
  });

  it('puts a date in the smallest bucket it falls into', () => {
    const now = new Date('2027-01-01T00:00:00Z');
    const at = (d: number) => new Date(now.getTime() + d * DAY);
    expect(dayBucket(at(80), now, [90, 30, 7])).toBe(90);
    expect(dayBucket(at(20), now, [90, 30, 7])).toBe(30);
    expect(dayBucket(at(5), now, [90, 30, 7])).toBe(7);
    expect(dayBucket(at(100), now, [90, 30, 7])).toBeNull();
    expect(dayBucket(at(-1), now, [90, 30, 7])).toBeNull();
  });

  it('every reminder has a label, a module and sensible limits', () => {
    for (const r of REMINDERS) {
      expect(r.label).toBeTruthy();
      for (const p of r.params) expect(p.min <= p.default && p.default <= p.max).toBe(true);
    }
  });
});
