import { countMissed, newPingToken, nextDue, pingPath, scheduleProblem } from './heartbeat.service';
import { heartbeatMatches } from './alert.service';

describe('heartbeat checks (AUT-423)', () => {
  it('works out when the next ping is due from an interval or a cron schedule', () => {
    const from = new Date('2030-03-04T10:00:00Z');
    expect(nextDue({ type: 'interval', intervalMinutes: 30 }, from)?.toISOString()).toBe('2030-03-04T10:30:00.000Z');
    // 02:00 every night in India is 20:30 UTC the day before.
    expect(nextDue({ type: 'cron', cron: '0 2 * * *', timezone: 'Asia/Kolkata' }, from)?.toISOString()).toBe('2030-03-04T20:30:00.000Z');
    expect(nextDue({ type: 'cron', cron: '*/15 * * * *' }, from)?.toISOString()).toBe('2030-03-04T10:15:00.000Z');
  });

  it('checks schedules', () => {
    expect(scheduleProblem({ type: 'interval', intervalMinutes: 60 })).toBeNull();
    expect(scheduleProblem({ type: 'interval', intervalMinutes: 0 })).toMatch(/interval/);
    expect(scheduleProblem({ type: 'cron', cron: '0 2 * *' })).toMatch(/5-part/);
    expect(scheduleProblem({ type: 'cron', cron: '0 2 * * *', timezone: 'Mars/Base' })).toMatch(/time zone/);
  });

  it('counts missed runs once the grace period has passed', () => {
    const s = { type: 'interval' as const, intervalMinutes: 10 };
    const due = new Date('2030-03-04T10:00:00Z');
    expect(countMissed(s, due, 5, new Date('2030-03-04T10:04:00Z')).missed).toBe(0);
    const r = countMissed(s, due, 5, new Date('2030-03-04T10:26:00Z'));
    expect(r.missed).toBe(3);
    expect(r.nextDueAt?.toISOString()).toBe('2030-03-04T10:30:00.000Z');
  });

  it('makes URL-safe tokens and ping paths', () => {
    const t = newPingToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(pingPath(t)).toBe(`/api/monitor/heartbeat/${t}`);
  });

  it('alerts on late runs, and on fail pings and recoveries unless switched off', () => {
    expect(heartbeatMatches({}, { state: 'late', heartbeatId: 'a' })).toBe(true);
    expect(heartbeatMatches({}, { state: 'failed', heartbeatId: 'a' })).toBe(true);
    expect(heartbeatMatches({ alertOnFail: false }, { state: 'failed', heartbeatId: 'a' })).toBe(false);
    expect(heartbeatMatches({ notifyRecovery: false }, { state: 'recovered', heartbeatId: 'a' })).toBe(false);
    expect(heartbeatMatches({ heartbeatId: 'b' }, { state: 'late', heartbeatId: 'a' })).toBe(false);
  });
});
