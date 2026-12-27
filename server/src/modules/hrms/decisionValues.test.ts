import { readJobChangeDecision } from './jobChange.service';
import { assertLeaveDecisionStatus } from './hrms.service';

// AUT-215: an unknown or missing decision is refused with 400, never read as a rejection.
describe('job change decision values', () => {
  it('reads approve and reject in both forms', () => {
    expect(readJobChangeDecision('approve')).toBe(true);
    expect(readJobChangeDecision('approved')).toBe(true);
    expect(readJobChangeDecision('reject')).toBe(false);
    expect(readJobChangeDecision('rejected')).toBe(false);
  });
  it.each([undefined, null, '', 'aprove', 'APPROVE', 'yes', true, 1, {}, 'toString', '__proto__'])('refuses %p', (value) => {
    expect(() => readJobChangeDecision(value)).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});

describe('leave decision status', () => {
  it.each(['approved', 'rejected', 'cancelled'])('accepts %s', (value) => {
    expect(() => assertLeaveDecisionStatus(value)).not.toThrow();
  });
  it.each([undefined, null, '', 'approve', 'reject', 'Approved', 'pending', 7])('refuses %p', (value) => {
    expect(() => assertLeaveDecisionStatus(value)).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});
