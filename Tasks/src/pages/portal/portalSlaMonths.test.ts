jest.mock('../../lib/api', () => ({ portalAgreementsApi: {} }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: null }) }));

import { slaMonthsShown } from './PortalMyAgreements';

const report = (month: string, tickets: number, creditAmount = 0) => ({ month, ended: true, tickets, breaches: [], creditPercent: 0, creditAmount, currency: 'USD', creditStatus: null });

describe('portal SLA history (AUT-303)', () => {
  it('shows past months newest first, leaving out months with nothing due', () => {
    const shown = slaMonthsShown([report('2026-09', 2), report('2026-10', 0), report('2026-11', 0, 50), report('2026-12', 1)]);
    expect(shown.map((r) => r.month)).toEqual(['2026-12', '2026-11', '2026-09']);
    expect(slaMonthsShown(undefined)).toEqual([]);
  });
});
