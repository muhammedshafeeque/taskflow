import { matchLine } from './recruitingFormat';

describe('matchLine (AUT-115)', () => {
  it('counts the must-haves the CV shows, and says nothing without a comparison', () => {
    const item = (skill: string, status: 'met' | 'partly' | 'unclear' | 'missing') => ({ skill, status, evidence: [] });
    expect(matchLine({ summary: '', mustHave: [item('React', 'met'), item('TypeScript', 'partly'), item('Go', 'missing')], niceToHave: [] })).toBe('1 of 3 must-haves shown in the CV');
    expect(matchLine(null)).toBeNull();
    expect(matchLine({ summary: '', mustHave: [], niceToHave: [] })).toBeNull();
  });
});
