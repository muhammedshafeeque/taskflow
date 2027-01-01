import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DuplicateQuoteDialog from './DuplicateQuoteDialog';
import { crmApi, type CrmQuote } from '../../lib/api';

jest.mock('../../lib/api', () => ({ crmApi: { duplicateQuote: jest.fn() } }));

const quote = {
  _id: 'q1', title: 'Website build', currency: 'USD', status: 'accepted', issueDate: '2026-11-02', validUntil: '2026-11-16',
  lineItems: [{ description: 'Design', billingType: 'hourly' }, { description: 'Hosting', billingType: 'fixed' }],
} as unknown as CrmQuote;

it('sends the new dates and hourly rate, then opens the new draft (AUT-371)', async () => {
  (crmApi.duplicateQuote as jest.Mock).mockResolvedValue({ success: true, data: { _id: 'q2' } });
  render(
    <MemoryRouter initialEntries={['/crm/quotes']}>
      <Routes>
        <Route path="/crm/quotes" element={<DuplicateQuoteDialog quote={quote} token="t" onClose={() => undefined} />} />
        <Route path="/crm/quotes/:id" element={<p>opened q2</p>} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByText(/2 lines/)).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText("Keep each line's rate"), { target: { value: '30' } });
  fireEvent.click(screen.getByText('Create draft'));
  await waitFor(() => expect(screen.getByText('opened q2')).toBeTruthy());
  const [id, body] = (crmApi.duplicateQuote as jest.Mock).mock.calls[0];
  expect(id).toBe('q1');
  expect(body).toMatchObject({ title: 'Website build', hourlyRate: 30 });
  // The new validity keeps the old quote's 14 days.
  expect((Date.parse(body.validUntil) - Date.parse(body.issueDate)) / 86_400_000).toBe(14);
});
