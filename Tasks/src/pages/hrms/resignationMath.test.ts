import { shortfallFor } from './resignationMath';

describe('resignations (AUT-181)', () => {
  it('works out unserved notice the same way as the server', () => {
    const r = { submittedAt: '2026-12-01T10:00:00.000Z', noticePeriodDays: 30 };
    expect(shortfallFor(r, '2026-12-16')).toBe(15);
    expect(shortfallFor(r, '2027-01-05')).toBe(0);
    expect(shortfallFor(r, '')).toBe(0);
  });
});
