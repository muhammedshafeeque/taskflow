import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import PortalMyAgreements from './PortalMyAgreements';
import { portalAgreementsApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  absoluteApiUrl: (p: string) => `http://api.test/api${p}`,
  portalAgreementsApi: { list: jest.fn(), get: jest.fn(), request: jest.fn() },
}));
const mockAuth = { token: 't', user: { customerPermissions: ['contracts:view', 'contracts:request'], isOrgAdmin: false } };
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => mockAuth }));

const summary = {
  _id: 'c1',
  title: 'Northwind support retainer',
  kind: 'retainer',
  status: 'active' as const,
  value: 24000,
  currency: 'USD',
  billingCycle: 'monthly',
  startDate: '2026-09-01T00:00:00.000Z',
  endDate: '2027-08-31T00:00:00.000Z',
  autoRenew: false,
  renewalDate: '2027-08-31T00:00:00.000Z',
  noticeDeadline: '2027-08-01T00:00:00.000Z',
  daysToNotice: 219,
  daysToRenewal: 249,
  signed: true,
  hours: {
    included: 20,
    used: 5,
    remaining: 15,
    percentUsed: 25,
    periodStart: '2026-12-01T00:00:00.000Z',
    periodEnd: '2026-12-31T00:00:00.000Z',
    history: [
      { periodStart: '2026-11-01T00:00:00.000Z', periodEnd: '2026-11-30T00:00:00.000Z', used: 3 },
      { periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2026-12-31T00:00:00.000Z', used: 5 },
    ],
  },
  sla: { name: 'Gold', targets: [{ priority: 'urgent', firstResponseMinutes: 30, resolutionMinutes: 240 }] },
};
const detail = {
  ...summary,
  documents: [{ label: 'Signed agreement', url: '/api/uploads/k-signed.pdf?e=1&s=x', originalName: 'retainer.pdf', version: 2 }],
  invoices: [
    { _id: 'i1', number: 'INV-7', status: 'sent' as const, issueDate: '2026-12-01T00:00:00.000Z', dueDate: '2026-12-31T00:00:00.000Z', currency: 'USD', total: 2000, amountPaid: 500, balance: 1500, payUrl: 'https://pay.example/inv7' },
  ],
};

function show(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/portal/my-agreements" element={<PortalMyAgreements />} />
        <Route path="/portal/my-agreements/:id" element={<PortalMyAgreements />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('portal My agreements (AUT-141)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.user = { customerPermissions: ['contracts:view', 'contracts:request'], isOrgAdmin: false };
  });

  it('lists contracts with hours left, dates and the SLA', async () => {
    (portalAgreementsApi.list as jest.Mock).mockResolvedValue({ success: true, data: [summary] });
    show('/portal/my-agreements');
    expect(await screen.findByRole('link', { name: 'Northwind support retainer' })).toHaveAttribute('href', '/portal/my-agreements/c1');
    expect(screen.getByText('15 h left')).toBeInTheDocument();
    expect(screen.getByText('Service levels: Gold')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('shows the signed copy, usage by period and invoices, and sends a renewal request', async () => {
    (portalAgreementsApi.get as jest.Mock).mockResolvedValue({ success: true, data: detail });
    (portalAgreementsApi.request as jest.Mock).mockResolvedValue({ success: true, data: { requested: 'renewal', activityId: 'a1' } });
    show('/portal/my-agreements/c1');
    expect(await screen.findByRole('link', { name: 'Signed agreement: retainer.pdf' })).toHaveAttribute('href', 'http://api.test/api/uploads/k-signed.pdf?e=1&s=x');
    expect(screen.getByRole('list', { name: 'Hours used by period' }).children).toHaveLength(2);
    expect(screen.getByText('INV-7')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pay' })).toHaveAttribute('href', 'https://pay.example/inv7');
    expect(screen.getByText('30 min')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ask about renewal' }));
    fireEvent.change(screen.getByLabelText('Your message'), { target: { value: 'Same terms' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(portalAgreementsApi.request).toHaveBeenCalledWith('c1', { type: 'renewal', message: 'Same terms' }, 't'));
    expect(await screen.findByText(/asked your account manager about the renewal/)).toBeInTheDocument();
  });

  it('offers no requests without contracts:request', async () => {
    mockAuth.user = { customerPermissions: ['contracts:view'], isOrgAdmin: false };
    (portalAgreementsApi.get as jest.Mock).mockResolvedValue({ success: true, data: detail });
    show('/portal/my-agreements/c1');
    expect(await screen.findByText('INV-7')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask about renewal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request a change' })).not.toBeInTheDocument();
  });
});
