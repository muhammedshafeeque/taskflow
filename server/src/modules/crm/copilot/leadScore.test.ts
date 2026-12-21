import { auc, budgetBand, factorsOf, isUsable, MIN_CLOSED, qualityOf, reasonsOf, responseBand, scoreLead, trainLeadModel, type Example } from './leadScore';

const DAY = 86_400_000;
const created = new Date('2026-01-01T00:00:00Z');

/** Referral retail leads mostly win; cold leads from other industries mostly lose. */
function history(): Example[] {
  const out: Example[] = [];
  const add = (n: number, won: boolean, f: Example['factors']) => {
    for (let i = 0; i < n; i += 1) out.push({ won, factors: f });
  };
  add(9, true, { source: 'referral', industry: 'retail', response: 'within_day', rfp: 'no' });
  add(2, false, { source: 'referral', industry: 'retail', response: 'within_day', rfp: 'no' });
  add(2, true, { source: 'cold', industry: 'logistics', response: 'slower', rfp: 'no' });
  add(12, false, { source: 'cold', industry: 'logistics', response: 'slower', rfp: 'no' });
  add(3, true, { source: 'website', industry: 'retail', response: 'within_3_days', rfp: 'yes' });
  add(3, false, { source: 'website', industry: 'logistics', response: 'not_contacted', rfp: 'no' });
  return out;
}

describe('lead factors (AUT-114)', () => {
  it('bands budgets and response times', () => {
    expect(budgetBand(undefined)).toBe('none');
    expect(budgetBand(9_999)).toBe('under_10k');
    expect(budgetBand(50_000)).toBe('50k_200k');
    expect(budgetBand(500_000)).toBe('200k_plus');
    expect(responseBand(created, new Date(created.getTime() + 3 * 3_600_000))).toBe('within_day');
    expect(responseBand(created, new Date(created.getTime() + 2 * DAY))).toBe('within_3_days');
    expect(responseBand(created, new Date(created.getTime() + 5 * DAY))).toBe('slower');
    // Not contacted yet, but still within its first day: unknown, so it moves nothing.
    expect(responseBand(created, null, new Date(created.getTime() + 3_600_000))).toBeUndefined();
    expect(responseBand(created, null, new Date(created.getTime() + 2 * DAY))).toBe('not_contacted');
  });

  it('takes the decision maker from any contact on the lead, and leaves out what is unknown', () => {
    const f = factorsOf({ source: ' Referral ', industry: 'Retail', decisionRole: 'influencer', additionalContacts: [{ decisionRole: 'decision_maker' }], timeline: 'unknown', createdAt: created }, created);
    expect(f).toEqual({ source: 'referral', industry: 'retail', budget: 'none', decisionRole: 'decision_maker', rfp: 'no' });
  });
});

describe('learned lead score (AUT-114)', () => {
  const examples = history();
  const model = trainLeadModel(examples);

  it('needs enough closed leads, wins and losses before it is used', () => {
    expect(isUsable(model)).toBe(true);
    expect(isUsable(trainLeadModel(examples.slice(0, MIN_CLOSED - 1)))).toBe(false);
    expect(isUsable(trainLeadModel(examples.filter((e) => !e.won)))).toBe(false);
  });

  it('ranks leads like past wins above leads like past losses', () => {
    const winLike = scoreLead(model, { source: 'referral', industry: 'retail', response: 'within_day', rfp: 'no' }).score;
    const lossLike = scoreLead(model, { source: 'cold', industry: 'logistics', response: 'slower', rfp: 'no' }).score;
    const unknown = scoreLead(model, {}).score;
    expect(winLike).toBeGreaterThan(unknown);
    expect(unknown).toBeGreaterThan(lossLike);
    expect(winLike).toBeGreaterThanOrEqual(60);
    expect(lossLike).toBeLessThanOrEqual(25);
  });

  it('explains the score in words, with the counts behind each reason', () => {
    const { base, contributions } = scoreLead(model, { source: 'referral', industry: 'retail', response: 'within_day', rfp: 'no' });
    const reasons = reasonsOf(contributions, base);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons[0].direction).toBe('up');
    expect(reasons.map((r) => r.text).join('\n')).toMatch(/Leads from referrals win [\d.]+x more often than average \(9 of 11 won\)/);
    const down = reasonsOf(scoreLead(model, { source: 'cold' }).contributions, base);
    expect(down[0]).toMatchObject({ direction: 'down', text: expect.stringContaining('Leads from cold outreach win less often than average (2 of 14 won') });
  });

  it('is checked on leads it did not learn from', () => {
    const q = qualityOf(model, examples);
    expect(q.auc).not.toBeNull();
    expect(q.auc!).toBeGreaterThan(0.75);
    const high = q.bands.find((b) => b.band === 'high')!;
    const low = q.bands.find((b) => b.band === 'low')!;
    expect(high.winRate ?? 0).toBeGreaterThan(low.winRate ?? 100);
    expect(q.bands.reduce((n, b) => n + b.leads, 0)).toBe(examples.length);
  });

  it('auc: perfect, coin and undefined', () => {
    expect(auc([{ score: 90, won: true }, { score: 10, won: false }])).toBe(1);
    expect(auc([{ score: 50, won: true }, { score: 50, won: false }])).toBe(0.5);
    expect(auc([{ score: 50, won: true }])).toBeNull();
  });
});
