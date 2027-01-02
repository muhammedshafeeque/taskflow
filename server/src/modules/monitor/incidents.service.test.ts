import { decide, groupingOn, incidentKey, normalizeMessage } from './incidents.service';

const ctx = (fields: Record<string, string>, extra: Record<string, string> = {}) => ({ kind: 'logs' as const, projectId: 'p1', appId: 'a1', ...extra, fields });

describe('one alert per incident (AUT-426)', () => {
  it('treats the same log line with different values as one problem', () => {
    expect(normalizeMessage('Timeout after 30000ms for user 6b3869ec91ddbc797134fe96')).toBe(normalizeMessage('Timeout after 15000ms for user 6b3869ec91ddbc797134fe97'));
    expect(normalizeMessage("Cannot read 'x' of undefined")).toBe('cannot read # of undefined');
  });

  it('keys each trigger by the problem it reports', () => {
    expect(incidentKey('error_new', ctx({ fingerprint: 'abc' }))).toBe('error:abc');
    expect(incidentKey('error_spike', ctx({}))).toBe('spike:a1');
    expect(incidentKey('uptime_down', ctx({ checkId: 'c1' }))).toBe('uptime:c1');
    expect(incidentKey('http_status', ctx({ method: 'GET', url: 'https://x.com/api/items/6b3869ec91ddbc797134fe96?a=1', status: '502' }))).toBe('http:GET /api/items/:id:5xx');
    expect(incidentKey('transaction_slow', ctx({ name: 'GET /api/videos' }))).toBe('tx:GET /api/videos');
    expect(incidentKey('log_level', ctx({ level: 'error', message: 'Timeout 1' }))).toBe(incidentKey('log_level', ctx({ level: 'error', message: 'Timeout 2' })));
    expect(incidentKey('new_release', ctx({}))).toBeNull();
  });

  it('fires once, holds repeats, then sends a summary and reopens after a quiet spell', () => {
    const t0 = new Date('2030-01-01T10:00:00Z');
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    expect(decide(null, t0, {})).toEqual({ action: 'fire', reason: 'opened' });
    const open = { openedAt: t0, lastEventAt: at(10), lastNotifiedAt: t0, held: 4 };
    expect(decide(open, at(11), {})).toEqual({ action: 'hold' });
    expect(decide(open, at(11), { regression: true })).toEqual({ action: 'fire', reason: 'regression' });
    expect(decide({ ...open, lastEventAt: at(59) }, at(60), {})).toEqual({ action: 'summary', held: 5, since: t0 });
    expect(decide({ ...open, lastEventAt: at(10) }, at(71), {})).toEqual({ action: 'fire', reason: 'opened' });
    expect(decide({ ...open, closedAt: at(5) }, at(11), {})).toEqual({ action: 'fire', reason: 'opened' });
    expect(decide(open, at(25), { summaryMinutes: 15 })).toMatchObject({ action: 'summary' });
  });

  it('groups by default unless a rule turns it off', () => {
    const rule = { _id: 'r', taskflowOrganizationId: 'o', projectId: 'p', trigger: 'log_level' };
    expect(groupingOn(rule)).toBe(true);
    expect(groupingOn({ ...rule, grouping: { enabled: false } })).toBe(false);
  });
});
