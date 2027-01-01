/** AUT-333: draft and pending POs can be edited from the list; approved ones can't. */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { procurementApi } from '../../lib/api';
import { ProcurementPos } from './ProcurementSections';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'u1', role: 'user', permissions: ['taskflow.procurement.po.manage', 'taskflow.procurement.po.list'] } }) }));
jest.mock('../../hooks/useRecordLinksParam', () => ({ useRecordLinksParam: () => [null, jest.fn()] }));
jest.mock('../../lib/api', () => {
  const ok = (data: unknown) => Promise.resolve({ success: true, data });
  const anyApi = () => new Proxy({}, { get: () => jest.fn(() => ok([])) });
  return {
    procurementApi: new Proxy({} as Record<string, jest.Mock>, {
      get: (t, k: string) => (t[k] ??= jest.fn(() => ok(k === 'getSettings' ? {} : []))),
    }),
    projectsApi: { listAllSummary: jest.fn(() => ok({ data: [] })) },
    api: anyApi(),
  };
});

const po = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  _id: id,
  poNumber: `PO-${id}`,
  title: `Order ${id}`,
  status,
  vendorAccountId: { _id: 'v1', name: 'Acme' },
  category: 'hardware',
  currency: 'USD',
  taxRate: 5,
  lines: [{ description: 'Mouse', quantity: 2, unitPrice: 10, amount: 20 }],
  total: 21,
  ...extra,
});

it('shows Edit on draft and pending POs, prefilled, and warns that a first approval is cleared', async () => {
  (procurementApi.listPos as jest.Mock).mockResolvedValue({ success: true, data: [po('1', 'draft'), po('2', 'pending_approval', { firstApprovedBy: { _id: 'u9', name: 'Farah' } }), po('3', 'approved')] });
  render(
    <MemoryRouter>
      <ProcurementPos />
    </MemoryRouter>
  );
  await screen.findByText('Order 1');
  const edits = screen.getAllByRole('button', { name: 'Edit' });
  expect(edits).toHaveLength(2);
  fireEvent.click(edits[1]);
  expect(await screen.findByText('Edit PO')).toBeTruthy();
  expect(screen.getByDisplayValue('Order 2')).toBeTruthy();
  expect(screen.getByDisplayValue('Mouse')).toBeTruthy();
  expect(screen.getByText(/Saving changes clears it/)).toBeTruthy();
});
