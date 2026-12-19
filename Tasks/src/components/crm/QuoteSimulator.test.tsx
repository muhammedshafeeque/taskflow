import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { crmApi, type QuoteSimInput, type QuoteSimulation } from '../../lib/api';
import { QuoteSimulator } from './QuoteSimulator';
import { ReservedTeam } from './ReservedTeam';

jest.mock('../../lib/api', () => ({ crmApi: { simulateQuote: jest.fn(), reserveQuoteTeam: jest.fn(), quoteTeam: jest.fn(), releaseQuoteTeam: jest.fn() } }));
const m = crmApi as jest.Mocked<typeof crmApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

const input: QuoteSimInput = { quoteId: 'q1', currency: 'USD', lineItems: [{ description: 'Shop front', skill: 'React', quantity: 80, unitPrice: 100 }] };
const sim = (more: Partial<QuoteSimulation> = {}): QuoteSimulation => ({
  currency: 'USD', earliestStart: '2026-12-21', horizonEnd: '2027-06-20', start: '2026-12-21', end: '2027-01-01', canSeeCost: true, targetMarginPercent: 30, minimumMarginPercent: 15,
  approveBelowMinimum: false, skills: ['React'], contractorCostKnown: true, contractorHours: 0,
  lines: [{ index: 0, description: 'Shop front', skill: 'React', hours: 80, price: 8000, issue: null, start: '2026-12-21', end: '2027-01-01', band: 'good', contractorHours: 0, team: [{ userId: 'ann', name: 'Ann', hours: 80, hourlyCost: 50 }], candidates: [{ userId: 'ann', name: 'Ann', freeHours: 160, finish: '2027-01-01' }], cost: 4000, marginPercent: 50 }],
  totals: { price: 8000, hours: 80, band: 'good', uncostedLines: 0, cost: 4000, margin: 4000, marginPercent: 50 },
  ...more,
});
const lastCall = () => m.simulateQuote.mock.calls.at(-1)![0];
const tick = () => act(async () => { await jest.advanceTimersByTimeAsync(300); });

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  m.simulateQuote.mockImplementation(() => ok(sim()));
});
afterEach(() => jest.useRealTimers());

describe('Quote simulator (AUT-107)', () => {
  it('shows the margin, the dates and the team, and recalculates when a slider moves', async () => {
    render(<QuoteSimulator token="t" input={input} />);
    await tick();
    expect(screen.getAllByText('50%')).toHaveLength(2);
    expect(screen.getByText('On target')).toBeTruthy();
    expect(screen.getByText(/^Ann · 80 h/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Start later'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Extra discount'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Add contractors'), { target: { value: '1' } });
    await tick();
    // Moves made close together are one request.
    expect(m.simulateQuote).toHaveBeenCalledTimes(2);
    expect(lastCall()).toMatchObject({ delayWeeks: 2, extraDiscountPercent: 10, contractors: 1 });
    fireEvent.click(screen.getByText('Reset'));
    await tick();
    expect(lastCall()).toMatchObject({ delayWeeks: 0, extraDiscountPercent: 0, contractors: 0 });
  });

  it('shows only whether the margin is on target to people without cost rights', async () => {
    const base = sim();
    const { cost: _c, marginPercent: _m, ...line } = base.lines[0];
    m.simulateQuote.mockImplementation(() =>
      ok(sim({ canSeeCost: false, lines: [{ ...line, band: 'low', team: [{ userId: 'ann', name: 'Ann', hours: 80 }] }], totals: { price: 8000, hours: 80, band: 'low', uncostedLines: 0 }, approveBelowMinimum: true }))
    );
    render(<QuoteSimulator token="t" input={input} />);
    await tick();
    expect(screen.getAllByText('Below minimum').length).toBeGreaterThan(0);
    expect(screen.getByText('Sending it will need approval.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Shop front/ }));
    expect(screen.queryByText(/Cost /)).toBeNull();
  });

  it('reserves the team shown, only on a saved quotation and with the right', async () => {
    const onReserved = jest.fn();
    m.reserveQuoteTeam.mockImplementation(() => ok([]));
    const { rerender } = render(<QuoteSimulator token="t" input={{ ...input, quoteId: undefined }} canReserve />);
    await tick();
    expect(screen.queryByText('Reserve the team')).toBeNull();
    expect(screen.getByText('Save the quotation to reserve this team.')).toBeTruthy();
    rerender(<QuoteSimulator token="t" input={input} canReserve onReserved={onReserved} />);
    await tick();
    await act(async () => { fireEvent.click(screen.getByText('Reserve the team')); });
    expect(m.reserveQuoteTeam).toHaveBeenCalledWith('q1', { team: [], delayWeeks: 0, contractors: 0 }, 't');
    expect(onReserved).toHaveBeenCalled();
  });

  it('lists the reserved team and releases it', async () => {
    jest.useRealTimers();
    m.quoteTeam.mockImplementation(() => ok([{ _id: 'a', userId: 'ann', name: 'Ann', percent: 100, startDate: '2026-12-21', endDate: '2027-01-01', firm: false, expiresAt: '2027-01-01' }]));
    m.releaseQuoteTeam.mockImplementation(() => ok([]));
    render(<ReservedTeam token="t" quoteId="q1" canRelease />);
    expect(await screen.findByText(/Tentative, kept until/)).toBeTruthy();
    fireEvent.click(screen.getByText('Release'));
    await waitFor(() => expect(screen.queryByText('Reserved team')).toBeNull());
  });
});
