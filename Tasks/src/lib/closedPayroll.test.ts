import { setClosedPayrollAsker, withClosedPayrollYes } from './closedPayroll';

describe('closed payroll months (AUT-179)', () => {
  const closed = { success: false, status: 409, message: 'Payroll for Nov 2026 is closed.', data: { code: 'PAYROLL_PERIOD_CLOSED', needsConfirmation: true } };

  it('asks for a reason and sends again with the yes', async () => {
    const asked: string[] = [];
    setClosedPayrollAsker((m) => (asked.push(m), 'Missed absence'));
    const send = jest.fn().mockResolvedValueOnce(closed).mockResolvedValueOnce({ success: true, data: { ok: 1 } });
    const res = await withClosedPayrollYes(send);
    expect(res).toEqual({ success: true, data: { ok: 1 } });
    expect(asked).toEqual(['Payroll for Nov 2026 is closed.']);
    expect(send.mock.calls).toEqual([[], [{ confirm: true, reason: 'Missed absence' }]]);
  });

  it('stops when the person cancels, and leaves other answers alone', async () => {
    setClosedPayrollAsker(() => null);
    const send = jest.fn().mockResolvedValue(closed);
    expect((await withClosedPayrollYes(send)).message).toMatch(/Not changed/);
    expect(send).toHaveBeenCalledTimes(1);
    const noRight = { success: false, status: 409, data: { code: 'PAYROLL_PERIOD_CLOSED' } };
    expect(await withClosedPayrollYes(jest.fn().mockResolvedValue(noRight))).toBe(noRight);
  });
});
