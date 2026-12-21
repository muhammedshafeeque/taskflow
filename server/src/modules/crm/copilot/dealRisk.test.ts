import { dealRisks, effectiveDiscount, nextActions, usualDiscountOf, type DealFacts } from './dealRisk';
import { cleanNotesUpdate, cleanProposal } from './copilot.service';

const DAY = 86_400_000;
const now = new Date('2026-06-30T10:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * DAY);

const deal = (more: Partial<DealFacts> = {}): DealFacts => ({
  now, title: 'Store rollout', status: 'open', value: 40_000, currency: 'USD', probability: 40, createdAt: ago(40),
  contactName: 'Priya', industry: 'retail', decisionMakerKnown: true,
  activities: [{ type: 'meeting', subject: 'Discovery', at: ago(5), done: true }],
  ...more,
});
const keys = (f: DealFacts) => dealRisks(f).map((r) => r.key);

describe('deal risks (AUT-114)', () => {
  it('a healthy deal has no alerts', () => {
    expect(dealRisks(deal())).toEqual([]);
  });

  it('flags a deal nobody has contacted, unless the next step is already booked', () => {
    const quiet = deal({ activities: [{ type: 'call', subject: 'Intro', at: ago(16), done: true }, { type: 'meeting', subject: 'Discovery', at: ago(20), done: true }] });
    expect(dealRisks(quiet)[0]).toMatchObject({ key: 'no_contact', severity: 'medium', text: 'No contact in 16 days' });
    const silent = deal({ activities: [{ type: 'meeting', subject: 'Discovery', at: ago(35), done: true }] });
    expect(dealRisks(silent)[0]).toMatchObject({ key: 'no_contact', severity: 'high' });
    const booked = deal({ activities: [...quiet.activities, { type: 'call', subject: 'Check in', at: ago(-2), dueAt: ago(-2), done: false }] });
    expect(keys(booked)).not.toContain('no_contact');
  });

  it('asks for the decision maker, then for a meeting with them', () => {
    expect(keys(deal({ decisionMakerKnown: false }))).toContain('decision_maker_unknown');
    expect(keys(deal({ activities: [{ type: 'call', subject: 'Intro', at: ago(3), done: true }] }))).toContain('decision_maker_not_met');
    // A brand new deal at low probability is too early to ask.
    expect(keys(deal({ createdAt: ago(2), probability: 10, decisionMakerKnown: false, activities: [] }))).toEqual([]);
  });

  it('flags a quotation sent weeks ago and never opened', () => {
    const quote = { id: 'q', title: 'Q-1', status: 'sent', sentAt: ago(21), viewedAt: null, discountPercent: 0 };
    expect(dealRisks(deal({ quote }))[0]).toMatchObject({ key: 'quote_not_opened', severity: 'high', text: 'Quotation sent 3 weeks ago, not opened' });
    expect(keys(deal({ quote: { ...quote, viewedAt: ago(1) } }))).not.toContain('quote_not_opened');
    expect(keys(deal({ quote: { ...quote, sentAt: ago(3) } }))).not.toContain('quote_not_opened');
  });

  it('compares the discount with won quotations of the same size, once there are enough of them', () => {
    const quote = { id: 'q', title: 'Q-1', status: 'sent', sentAt: ago(1), viewedAt: ago(1), discountPercent: 22 };
    expect(dealRisks(deal({ quote, usualDiscount: { percent: 8, samples: 6 } }))[0]).toMatchObject({ key: 'discount_high', severity: 'high', text: 'Discount of 22% is above the usual 8% for deals of this size' });
    expect(keys(deal({ quote, usualDiscount: { percent: 8, samples: 2 } }))).toEqual([]);
    expect(keys(deal({ quote, usualDiscount: { percent: 20, samples: 9 } }))).toEqual([]);
  });

  it('flags a close date in the past, and says nothing about closed deals', () => {
    expect(keys(deal({ expectedCloseDate: ago(10) }))).toEqual(['close_date_passed']);
    expect(dealRisks(deal({ status: 'won', expectedCloseDate: ago(10), decisionMakerKnown: false }))).toEqual([]);
  });
});

describe('next best action (AUT-114)', () => {
  it('turns each risk into a follow-up, the most useful first', () => {
    const f = deal({ decisionMakerKnown: true, activities: [{ type: 'call', subject: 'Intro', at: ago(20), done: true }], quote: { id: 'q', title: 'Q-1', status: 'sent', sentAt: ago(10), viewedAt: null, discountPercent: 0 } });
    const actions = nextActions(f);
    expect(actions.map((a) => a.key)).toEqual(['demo_decision_maker', 'resend_quote', 'restart']);
    expect(actions[0].followUp).toEqual({ type: 'demo', subject: 'Demo for the decision maker: Store rollout', dueInDays: 5 });
  });

  it('points to a case study from a deal won in the same industry', () => {
    const actions = nextActions(deal({ wonInIndustry: { id: 'd', title: 'Mall kiosks' } }));
    expect(actions).toEqual([expect.objectContaining({ key: 'case_study', label: 'Send the case study for Retail', why: '"Mall kiosks" was won in the same industry.' })]);
  });

  it('asks for a quotation on a likely deal without one, and for a next step when nothing is booked', () => {
    expect(nextActions(deal({ probability: 60 })).map((a) => a.key)).toEqual(['send_quote']);
    expect(nextActions(deal()).map((a) => a.key)).toEqual(['next_step']);
  });
});

describe('discounts', () => {
  it('counts line and quotation discounts against the list price', () => {
    expect(effectiveDiscount({ lineItems: [{ quantity: 10, unitPrice: 100 }], subtotal: 900, discountAmount: 90 })).toBe(19);
    expect(effectiveDiscount({ lineItems: [], subtotal: 0, discountAmount: 0 })).toBe(0);
    expect(usualDiscountOf([10, 0, 5])).toEqual({ percent: 5, samples: 3 });
    expect(usualDiscountOf([0, 10])).toEqual({ percent: 5, samples: 2 });
    expect(usualDiscountOf([])).toBeNull();
  });
});

describe('checking what the AI proposed', () => {
  it('keeps only deal fields the notes support, in range', () => {
    const today = new Date('2026-06-30');
    const out = cleanNotesUpdate({
      summary: 'They want to start in August.',
      fields: { probability: 140, value: 52000, expectedCloseDate: '2026-08-15', competitorNotes: ' Zeta pitched too ', ownerId: 'x' },
      nextSteps: [{ type: 'demo', subject: 'Demo for the CTO', dueInDays: 4 }, { type: 'hack', subject: 'Send pricing', dueInDays: 400 }, { subject: '' }],
    }, today);
    expect(out.fields).toEqual({ value: 52000, expectedCloseDate: '2026-08-15', competitorNotes: 'Zeta pitched too' });
    expect(out.nextSteps).toEqual([{ type: 'demo', subject: 'Demo for the CTO', dueInDays: 4 }, { type: 'follow_up', subject: 'Send pricing', dueInDays: 90 }]);
    expect(cleanNotesUpdate({ fields: { expectedCloseDate: '2020-01-01' } }, today).fields).toEqual({});
  });

  it('keeps proposal lines that have hours, and never a price', () => {
    const p = cleanProposal({
      title: 'Kiosk app',
      scope: '## In scope',
      timeline: [{ phase: 'Build', weeks: 6 }, { phase: '', weeks: 2 }],
      lineItems: [
        { description: 'Kiosk UI', category: 'Frontend', skill: 'React', hours: 120, billingType: 'hourly', unitPrice: 999 },
        { description: 'No hours', skill: 'React', hours: 0 },
        { description: 'Payments', skill: 'Node', hours: '40', billingType: 'weird' },
      ],
      assumptions: ['Customer provides designs'],
    }, [{ id: 'q1', title: 'Mall kiosks' }], 'Fallback');
    expect(p.lineItems).toEqual([
      { description: 'Kiosk UI', category: 'Frontend', skill: 'React', hours: 120, billingType: 'hourly' },
      { description: 'Payments', category: undefined, skill: 'Node', hours: 40, billingType: 'hourly' },
    ]);
    expect(p.timeline).toEqual([{ phase: 'Build', weeks: 6 }]);
    expect(p.basedOn).toEqual([{ id: 'q1', title: 'Mall kiosks' }]);
  });
});
