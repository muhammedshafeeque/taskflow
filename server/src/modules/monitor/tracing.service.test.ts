import { percentile, sanitizeSpans, spanFields, summarizeEndpoints } from './tracing.service';

describe('transaction spans (AUT-425)', () => {
  it('keeps only well-formed spans and caps their text', () => {
    const spans = sanitizeSpans([
      { op: 'db', description: 'x'.repeat(400), startMs: 3, durationMs: 10 },
      { op: 'weird', durationMs: 5 },
      { op: 'http', durationMs: -1 },
      'nope',
    ]);
    expect(spans).toHaveLength(2);
    expect(spans[0].description).toHaveLength(300);
    expect(spans[1]).toMatchObject({ op: 'custom', startMs: 0, durationMs: 5 });
    expect(sanitizeSpans(undefined)).toEqual([]);
  });

  it('stores the split and the slowest span beside the spans', () => {
    const f = spanFields([{ op: 'db', description: 'q', startMs: 0, durationMs: 900 }], 1000, 'abc');
    expect(f).toMatchObject({ traceId: 'abc', topOp: 'db', spanTotals: { db: 900, app: 100 } });
    expect(spanFields([], 10)).toEqual({});
  });

  it('works out p50 and p95 per endpoint, and where most time goes', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    const rows = [
      ...Array.from({ length: 19 }, () => ({ name: 'GET /a', durationMs: 100, status: '200', spanTotals: { db: 80, app: 20 } })),
      { name: 'GET /a', durationMs: 2000, status: '500', spanTotals: { db: 1900, app: 100 } },
      { name: 'GET /b', durationMs: 50, status: '200' },
    ];
    const [a, b] = summarizeEndpoints(rows);
    expect(a).toMatchObject({ name: 'GET /a', count: 20, p50: 100, p95: 100, errors: 1, topOp: 'db', topOpShare: 88 });
    expect(b).toMatchObject({ name: 'GET /b', count: 1, topOp: null, topOpShare: null });
  });
});
