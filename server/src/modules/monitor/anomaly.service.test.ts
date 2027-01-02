import { baseline, comparisonHours, describe as describeAnomaly, judge, median } from './anomaly.service';
import { anomalyMatches } from './alert.service';

describe('anomaly detection (AUT-427)', () => {
  it('uses a robust baseline that a flat history cannot break', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(baseline([10, 10, 10, 10])).toEqual({ median: 10, spread: 1, samples: 4 });
    expect(baseline([100, 100, 100]).spread).toBe(10);
  });

  it('flags a spike well above normal and ignores small or ordinary changes', () => {
    const history = [8, 10, 12, 9, 11];
    expect(judge(60, history, 'errors', 'medium')).toMatchObject({ anomalous: true, direction: 'spike', expected: 10 });
    expect(judge(14, history, 'errors', 'medium')).toEqual({ anomalous: false });
    expect(judge(4, [0, 0, 1], 'errors', 'high')).toEqual({ anomalous: false });
    expect(judge(60, [10, 10], 'errors', 'medium')).toEqual({ anomalous: false });
    expect(judge(60, history, 'errors', 'medium', 'drop')).toEqual({ anomalous: false });
  });

  it('flags a traffic drop only for requests with enough normal traffic', () => {
    const history = [400, 420, 380, 410, 390];
    expect(judge(50, history, 'requests', 'medium')).toMatchObject({ anomalous: true, direction: 'drop' });
    expect(judge(50, history, 'requests', 'medium', 'spike')).toEqual({ anomalous: false });
    expect(judge(0, [4, 5, 6], 'requests', 'high')).toEqual({ anomalous: false });
  });

  it('says what is unusual in words, in the company time zone', () => {
    // 09:30 UTC on Tuesday 2030-03-05 is 3 PM in India.
    const v = judge(60, [10, 10, 10, 10], 'errors', 'medium');
    if (!v.anomalous) throw new Error('expected an anomaly');
    expect(describeAnomaly('errors', 60, v, new Date('2030-03-05T09:30:00Z'), 'Asia/Kolkata')).toBe('errors are 6x the normal for a Tuesday at 3 PM (60 against about 10)');
  });

  it('compares with the same hour in earlier weeks and on earlier days', () => {
    const h = new Date('2030-03-05T09:00:00Z');
    const { byWeek, byDay } = comparisonHours(h, 2, 2);
    expect(byWeek.map((d) => d.toISOString())).toEqual(['2030-02-26T09:00:00.000Z', '2030-02-19T09:00:00.000Z']);
    expect(byDay.map((d) => d.toISOString())).toEqual(['2030-03-04T09:00:00.000Z', '2030-03-03T09:00:00.000Z']);
  });

  it('matches rules on metric, direction and sensitivity', () => {
    const f = { metric: 'errors', direction: 'spike', sensitivity: 'medium' };
    expect(anomalyMatches({}, f)).toBe(true);
    expect(anomalyMatches({ anomalyMetrics: ['requests'] }, f)).toBe(false);
    expect(anomalyMatches({ anomalyDirection: 'drop' }, f)).toBe(false);
    expect(anomalyMatches({ sensitivity: 'high' }, f)).toBe(false);
  });
});
