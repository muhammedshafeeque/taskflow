import { checkMatch, cleanFeedback, cleanJobDescription, cleanKit, matchCounts } from './recruiting.service';

const CV = 'Experience\nShopCo: 5 yrs React and TypeScript,\nbuilt the checkout.\nSkills\nGraphQL, AWS';

describe('CV match is checked against the CV itself (AUT-115)', () => {
  const skills = { mustHave: ['React', 'TypeScript', 'Kubernetes'], niceToHave: ['GraphQL'] };

  it('keeps only quotes that are in the CV word for word, with their lines', () => {
    const m = checkMatch({
      summary: 'Strong frontend fit.',
      mustHave: [
        { skill: 'react', status: 'met', evidence: ['5 yrs React and TypeScript, built the checkout'] },
        { skill: 'TypeScript', status: 'met', evidence: ['8 yrs of TypeScript at Google'] },
        { skill: 'Kubernetes', status: 'missing', evidence: ['GraphQL'] },
      ],
      niceToHave: [{ skill: 'GraphQL', status: 'partly', evidence: [{ quote: 'GraphQL, AWS' }] }],
    }, CV, skills);
    expect(m.mustHave).toEqual([
      { skill: 'React', status: 'met', evidence: [{ quote: '5 yrs React and TypeScript, built the checkout', from: 2, to: 3 }] },
      // Claimed, but the quote is not in the CV: not shown as met.
      { skill: 'TypeScript', status: 'unclear', evidence: [], note: 'No clear evidence in the CV' },
      { skill: 'Kubernetes', status: 'missing', evidence: [] },
    ]);
    expect(m.niceToHave).toEqual([{ skill: 'GraphQL', status: 'partly', evidence: [{ quote: 'GraphQL, AWS', from: 5, to: 5 }] }]);
  });

  it('gives every skill the job asks for a row, even when the AI leaves it out', () => {
    const m = checkMatch({}, CV, skills);
    expect(m.mustHave.map((x) => [x.skill, x.status])).toEqual([['React', 'unclear'], ['TypeScript', 'unclear'], ['Kubernetes', 'unclear']]);
  });

  it('counts must-haves shown, never a score', () => {
    expect(matchCounts(checkMatch({ mustHave: [{ skill: 'React', status: 'met', evidence: ['GraphQL, AWS'] }] }, CV, skills))).toEqual({ mustHave: 1, mustHaveOf: 3, niceToHave: 0, niceToHaveOf: 1 });
    expect(matchCounts(null)).toBeNull();
  });
});

describe('drafts are cleaned before they are shown', () => {
  it('builds a careers page description when the AI gives only parts', () => {
    const jd = cleanJobDescription({ summary: 'Join the store team.', responsibilities: ['Build screens'], mustHave: ['React'], niceToHave: [] }, 'Frontend engineer');
    expect(jd.title).toBe('Frontend engineer');
    expect(jd.description).toBe('Join the store team.\n\n## What you will do\n- Build screens\n\n## What you need\n- React');
  });

  it('maps kit questions to the job skills', () => {
    expect(cleanKit({ questions: [{ skill: 'react', question: 'How do you avoid re-renders?', goodAnswer: 'Memo, keys' }, { question: '' }, { skill: '', question: 'Tell us about a hard bug.' }] }, ['React'])).toEqual([
      { skill: 'React', question: 'How do you avoid re-renders?', goodAnswer: 'Memo, keys' },
      { skill: 'General', question: 'Tell us about a hard bug.', goodAnswer: '' },
    ]);
  });

  it('keeps the feedback form within its choices', () => {
    expect(cleanFeedback({ strengths: ['Clear'], concerns: [], recommendation: 'hire!', rating: 9, summary: 'Good.' })).toEqual({ strengths: ['Clear'], concerns: [], recommendation: null, rating: null, feedback: 'Good.' });
    expect(cleanFeedback({ recommendation: 'yes', rating: 4 })).toMatchObject({ recommendation: 'yes', rating: 4 });
  });
});
