import { currentTrace, describeFilter, describeUrl, endpointName, recordSpan, runWithTrace, summarizeSpans, traceBlock } from './monitorTracing';

describe('monitor tracing (AUT-425)', () => {
  it('records spans only inside a trace, with offsets from its start', async () => {
    recordSpan('db', 'outside', performance.now());
    expect(currentTrace()).toBeUndefined();
    await runWithTrace(async () => {
      const start = performance.now();
      await new Promise((r) => setTimeout(r, 5));
      recordSpan('db', 'issues.find {project}', start);
      await traceBlock('render', async () => undefined);
      const t = currentTrace()!;
      expect(t.traceId).toMatch(/^[0-9a-f]{16}$/);
      expect(t.spans.map((s) => s.op)).toEqual(['db', 'custom']);
      expect(t.spans[0].durationMs).toBeGreaterThanOrEqual(4);
    });
  });

  it('describes filters by their keys and URLs without their query', () => {
    expect(describeFilter({ email: 'a@b.c', status: 'open' })).toBe('{email, status}');
    expect(describeFilter(undefined)).toBe('');
    expect(describeUrl('https://api.example.com/v1/users?token=secret')).toBe('api.example.com/v1/users');
  });

  it('groups paths by endpoint', () => {
    expect(endpointName('/api/issues/AUT-12/comments/6b3869ec91ddbc797134fe96')).toBe('/api/issues/:id/comments/:id');
    expect(endpointName('/api/projects/42')).toBe('/api/projects/:id');
    expect(endpointName('/api/me')).toBe('/api/me');
  });

  it('splits the time between span types and app code, counting overlaps once', () => {
    const r = summarizeSpans(
      [
        { op: 'db', description: 'a', startMs: 0, durationMs: 100 },
        { op: 'db', description: 'b', startMs: 50, durationMs: 100 },
        { op: 'http', description: 'c', startMs: 300, durationMs: 400 },
      ],
      1000
    );
    expect(r.byOp).toEqual({ db: 200, http: 400, app: 450 });
    expect(r.slowest?.description).toBe('c');
    expect(r.topOp).toBe('app');
  });
});
