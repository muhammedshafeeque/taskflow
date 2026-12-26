import { enpsTone, missingAnswers, questionFrom, scaleOf } from './surveyForm';

describe('survey form helpers (AUT-190)', () => {
  const qs = [questionFrom(0, 'enps', 'Recommend us?', ''), questionFrom(1, 'multi', 'What helps?', 'Tools\n\nPeople\n'), questionFrom(2, 'text', 'Anything else?', 'ignored')];

  it('builds questions with keys, choices and required flags', () => {
    expect(qs.map((q) => q.key)).toEqual(['q1', 'q2', 'q3']);
    expect(qs[1].options).toEqual(['Tools', 'People']);
    expect(qs[2].options).toEqual([]);
    expect(qs[2].required).toBe(false);
  });

  it('lists required questions left out, and accepts a 0 score', () => {
    expect(missingAnswers(qs, {})).toEqual(['Recommend us?', 'What helps?']);
    expect(missingAnswers(qs, { q1: 0, q2: [] })).toEqual(['What helps?']);
    expect(missingAnswers(qs, { q1: 0, q2: ['Tools'] })).toEqual([]);
  });

  it('offers the right scale and reads eNPS', () => {
    expect(scaleOf('enps')).toHaveLength(11);
    expect(scaleOf('rating')).toEqual([1, 2, 3, 4, 5]);
    expect([enpsTone(50), enpsTone(10), enpsTone(-5), enpsTone(null)]).toEqual(['good', 'fair', 'poor', 'none']);
  });
});
