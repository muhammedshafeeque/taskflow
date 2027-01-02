import { parseMetricBody, sustainedAbove } from './metrics.service';
import { serverMatches } from './alert.service';

describe('server metrics (AUT-424)', () => {
  it('reads an agent body and works out percentages from bytes', () => {
    const s = parseMetricBody({
      host: 'web-01',
      cpuPercent: 42.5,
      memUsedBytes: 3_000,
      memTotalBytes: 4_000,
      disks: [
        { mount: '/', usedBytes: 50, totalBytes: 100 },
        { mount: '/data', usedBytes: 93, totalBytes: 100 },
      ],
      load1: 0.8,
    });
    expect(s).toMatchObject({ host: 'web-01', cpuPercent: 42.5, memPercent: 75, diskPercent: 93, load1: 0.8 });
    expect(s.disks.map((d) => d.percent)).toEqual([50, 93]);
    expect(parseMetricBody({ host: 'x', diskPercent: 120, cpuPercent: -5 })).toMatchObject({ diskPercent: 100, cpuPercent: 0 });
    expect(() => parseMetricBody({})).toThrow(/host/);
  });

  it('needs the whole window above the limit for CPU and memory', () => {
    expect(sustainedAbove([95, 96, 97, 99], 90, 4)).toBe(true);
    expect(sustainedAbove([95, 80, 97, 99], 90, 4)).toBe(false);
    expect(sustainedAbove([95, 96], 90, 4)).toBe(false);
    expect(sustainedAbove([95, undefined, 96, 97, 98], 90, 4)).toBe(true);
  });

  it('matches server rules on metric, limit and duration, and on silence', () => {
    const high = { state: 'high', metric: 'cpu', value: '95', forMinutes: '5' };
    expect(serverMatches('server_metric', { metric: 'cpu', thresholdPercent: 90, forMinutes: 5 }, high)).toBe(true);
    expect(serverMatches('server_metric', { metric: 'cpu', thresholdPercent: 98 }, high)).toBe(false);
    expect(serverMatches('server_metric', { metric: 'cpu', forMinutes: 10 }, high)).toBe(false);
    expect(serverMatches('server_metric', { metric: 'disk' }, high)).toBe(false);
    expect(serverMatches('server_metric', {}, { state: 'high', metric: 'disk', value: '91', forMinutes: '0' })).toBe(true);
    expect(serverMatches('server_silent', {}, { state: 'silent' })).toBe(true);
    expect(serverMatches('server_silent', { notifyRecovery: false }, { state: 'recovered' })).toBe(false);
  });
});
