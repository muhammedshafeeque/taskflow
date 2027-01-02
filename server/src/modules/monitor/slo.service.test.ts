import {
  allowedDowntimeMinutes,
  clientReportLines,
  dayKey,
  dayStart,
  describeSlo,
  isFinalDay,
  monthBounds,
  monthDays,
  nextMonth,
  normalizeSlo,
  outageMinutesIn,
  rollupWindow,
  sloFigures,
  type ClientUptimeReport,
} from './slo.service';

describe('SLO dates (AUT-431)', () => {
  it('keys days in the company time zone', () => {
    const t = new Date('2027-01-31T20:00:00Z');
    expect(dayKey(t, 'UTC')).toBe('2027-01-31');
    expect(dayKey(t, 'Asia/Kolkata')).toBe('2027-02-01');
    expect(dayStart('2027-02-01', 'Asia/Kolkata').toISOString()).toBe('2027-01-31T18:30:00.000Z');
  });

  it('lists the days of a month and the month after', () => {
    expect(monthDays('2027-02')).toHaveLength(28);
    expect(monthDays('2028-02')).toHaveLength(29);
    expect(nextMonth('2027-12')).toBe('2028-01');
    expect(() => monthDays('2027-13')).toThrow(/YYYY-MM/);
    const b = monthBounds('2027-03', 'UTC');
    expect(b.from.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    expect(b.to.toISOString()).toBe('2027-04-01T00:00:00.000Z');
  });

  it('rolls up 13 days and treats a day as final two hours after it ends', () => {
    const now = new Date('2027-01-15T01:00:00Z');
    const w = rollupWindow(now, 'UTC');
    expect(w).toHaveLength(13);
    expect(w[0]).toBe('2027-01-03');
    expect(w.at(-1)).toBe('2027-01-15');
    expect(isFinalDay('2027-01-14', now, 'UTC')).toBe(false);
    expect(isFinalDay('2027-01-13', now, 'UTC')).toBe(true);
    expect(isFinalDay('2027-01-14', new Date('2027-01-15T02:30:00Z'), 'UTC')).toBe(true);
  });
});

describe('SLO figures', () => {
  it('works out value, target met and error budget left', () => {
    expect(sloFigures(999, 1000, 99.9)).toMatchObject({ value: 99.9, met: true, bad: 1, budgetLeftPercent: 0 });
    expect(sloFigures(9995, 10000, 99.9)).toMatchObject({ met: true, budgetLeftPercent: 50 });
    expect(sloFigures(990, 1000, 99.9)).toMatchObject({ met: false, budgetLeftPercent: -900 });
    expect(sloFigures(0, 0, 99.9)).toMatchObject({ value: null, met: null, budgetLeftPercent: 100 });
    expect(sloFigures(9, 10, 100)).toMatchObject({ met: false, budgetLeftPercent: -100 });
  });

  it('allows about 43 minutes of downtime a 30-day month at 99.9%', () => {
    expect(allowedDowntimeMinutes(99.9, 30)).toBe(43.2);
  });

  it('describes each kind of objective', () => {
    expect(describeSlo({ kind: 'uptime', target: 99.9 })).toBe('99.9% uptime');
    expect(describeSlo({ kind: 'latency', target: 95, thresholdMs: 2000 })).toBe('p95 response under 2 s');
    expect(describeSlo({ kind: 'latency', target: 99, thresholdMs: 750 })).toBe('99% of requests under 750 ms');
    expect(describeSlo({ kind: 'error_rate', target: 99 })).toBe('error rate under 1%');
  });
});

describe('normalizeSlo', () => {
  it('fills the defaults', () => {
    expect(normalizeSlo({ kind: 'uptime' })).toMatchObject({ kind: 'uptime', target: 99.9 });
    expect(normalizeSlo({ kind: 'latency' })).toMatchObject({ target: 95, thresholdMs: 2000 });
    expect(normalizeSlo({ kind: 'error_rate', maxErrorPercent: 0.5 })).toMatchObject({ target: 99.5 });
  });

  it('refuses what does not fit', () => {
    expect(() => normalizeSlo({ kind: 'availability' })).toThrow(/kind/);
    expect(() => normalizeSlo({ kind: 'uptime', target: 101 })).toThrow(/between 1 and 100/);
    expect(() => normalizeSlo({ kind: 'latency', checkId: '507f1f77bcf86cd799439011' })).toThrow(/uptime SLO/);
    expect(() => normalizeSlo({ kind: 'uptime', appId: '507f1f77bcf86cd799439011' })).toThrow(/check, not an app/);
    expect(() => normalizeSlo({ kind: 'uptime', checkId: 'nope' })).toThrow(/valid id/);
  });

  it('keeps the saved target and threshold on a partial change', () => {
    expect(normalizeSlo({ name: 'API' }, { kind: 'latency', target: 90, thresholdMs: 500 })).toMatchObject({ target: 90, thresholdMs: 500, name: 'API' });
  });
});

describe('outages and the client report', () => {
  it('counts only the minutes inside the range', () => {
    const from = new Date('2027-01-01T00:00:00Z');
    const to = new Date('2027-02-01T00:00:00Z');
    expect(outageMinutesIn({ startedAt: new Date('2026-12-31T23:50:00Z'), endedAt: new Date('2027-01-01T00:20:00Z') }, from, to)).toBe(20);
    expect(outageMinutesIn({ startedAt: new Date('2027-01-31T23:30:00Z'), endedAt: null }, from, to, new Date('2027-02-03T00:00:00Z'))).toBe(30);
  });

  it('lays out the PDF lines', () => {
    const r = {
      client: { _id: 'a', name: 'Northwind' },
      month: '2027-01',
      timeZone: 'UTC',
      ended: true,
      uptimePercent: 99.95,
      downMinutes: 22,
      incidentCount: 1,
      checks: [{ name: 'Shop', project: 'Shop', uptimePercent: 99.95, downMinutes: 22, incidents: 1 }],
      slos: [{ name: 'Shop uptime', objective: '99.9% uptime', value: 99.95, met: true }],
      incidents: [{ check: 'Shop', startedAt: new Date('2027-01-05T10:00:00Z'), endedAt: new Date('2027-01-05T10:22:00Z'), minutes: 22, reason: 'HTTP 502' }],
    } as unknown as ClientUptimeReport;
    const text = clientReportLines(r, 'INFAZAIT').map((l) => `${l.text} ${l.right ?? ''}`).join('\n');
    expect(text).toContain('Uptime report: Northwind');
    expect(text).toContain('Uptime 99.95%');
    expect(text).toContain('Downtime 22 min');
    expect(text).toContain('Shop uptime: 99.9% uptime');
    expect(text).toMatch(/10:00 to .*10:22 {2}Shop/);
  });
});
