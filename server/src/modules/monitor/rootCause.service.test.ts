import { crumbLine, parseRootCause, promptFor, rootCauseMarkdown } from './rootCause.service';

describe('AI root-cause summary (AUT-430)', () => {
  it('keeps what the model says, with safe fallbacks', () => {
    expect(parseRootCause({ likelyCause: 'Video CDN times out', affected: 'Android users', suggestedFix: 'Raise the timeout', confidence: 'medium' })).toEqual({
      likelyCause: 'Video CDN times out',
      affected: 'Android users',
      suggestedFix: 'Raise the timeout',
      confidence: 'medium',
    });
    expect(parseRootCause({ confidence: 'sure' })).toMatchObject({ confidence: 'low', likelyCause: 'Not clear from the data.' });
  });

  it('writes Markdown marked as AI for a ticket or postmortem', () => {
    const md = rootCauseMarkdown({ likelyCause: 'a', affected: 'b', suggestedFix: 'c', confidence: 'high' }, { model: 'm1' });
    expect(md).toContain('**Likely cause** (high confidence): a');
    expect(md).toContain('_Written by AI (m1) from Monitor data. Check it before acting on it._');
  });

  it('keeps breadcrumbs short and drops their extra fields', () => {
    expect(crumbLine({ timestamp: 't', category: 'nav', message: 'to /x', data: { email: 'a@b.c' } })).toBe('t · nav · to /x');
  });

  it('builds the prompt from the error and what happened around it', () => {
    const now = new Date('2030-01-01T10:00:00Z');
    const text = promptFor({
      group: { type: 'TimeoutError', message: 'Video timed out', kind: 'unhandled', count: 27, firstSeen: now, lastSeen: now, status: 'open', sampleStack: 'at play (video.ts:10)' },
      project: { name: 'Super 20' },
      latest: { breadcrumbs: [{ category: 'http', url: '/videos/1' }], userAgent: 'Android', release: '2.1.0' },
      logs: [{ level: 'error', message: 'CDN 504', timestamp: now }],
      releases: [{ version: '2.1.0', firstSeen: now }],
      deploys: [],
      http: [{ method: 'GET', url: 'https://cdn/x', status: 504, durationMs: 30000 }],
      checks: [{ name: 'API', url: 'https://api', ok: true, status: 200 }],
    } as unknown as Parameters<typeof promptFor>[0]);
    expect(text).toContain('Error: TimeoutError: Video timed out');
    expect(text).toContain('at play (video.ts:10)');
    expect(text).toContain('CDN 504');
    expect(text).toContain('GET https://cdn/x → 504');
    expect(text).toContain('API: up');
    expect(text).toContain('Recent deploys: (none)');
  });
});
