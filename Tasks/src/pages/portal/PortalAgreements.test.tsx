import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import PortalAgreements from './PortalAgreements';
import { customerContractsApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  absoluteApiUrl: (p: string) => `http://api.test/api${p}`,
  customerContractsApi: { list: jest.fn(), get: jest.fn(), sign: jest.fn(), decline: jest.fn(), signAmendment: jest.fn(), declineAmendment: jest.fn() },
}));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));

const waiting = {
  _id: 'c1',
  title: 'Master services agreement',
  company: 'Northwind Studio',
  status: 'sent' as const,
  sentAt: '2026-12-20T10:00:00.000Z',
  message: 'Please sign by Friday',
  document: { url: '/api/uploads/k-msa.pdf?e=1&s=x', originalName: 'msa-v2.pdf', version: 2, sha256: 'a'.repeat(64) },
  yourTurn: true,
  youSigned: null,
  signers: [
    { name: 'Omar', side: 'customer' as const, signedAt: null },
    { name: 'Sam', side: 'company' as const, signedAt: null },
  ],
  certificateUrl: null,
};

function show(path = '/portal/agreements') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/portal/agreements" element={<PortalAgreements />} />
        <Route path="/portal/agreements/:id" element={<PortalAgreements />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('portal agreements (AUT-137)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('signs only with a typed name and consent, then shows it as signed', async () => {
    (customerContractsApi.list as jest.Mock).mockResolvedValue({ success: true, data: [waiting] });
    (customerContractsApi.sign as jest.Mock).mockResolvedValue({
      success: true,
      data: { ...waiting, status: 'partially_signed', yourTurn: false, youSigned: '2026-12-21T09:00:00.000Z', signers: [{ ...waiting.signers[0], signedAt: '2026-12-21T09:00:00.000Z' }, waiting.signers[1]] },
    });
    show();
    expect(await screen.findByText('Waiting for your signature')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open the agreement: msa-v2.pdf/ })).toHaveAttribute('href', 'http://api.test/api/uploads/k-msa.pdf?e=1&s=x');

    const sign = screen.getByRole('button', { name: 'Sign' });
    expect(sign).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your full name'), { target: { value: 'Omar Haddad' } });
    expect(sign).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(sign);
    await waitFor(() => expect(customerContractsApi.sign).toHaveBeenCalledWith('c1', { typedName: 'Omar Haddad', consent: true }, 't'));
    expect(await screen.findByText(/You signed this on/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument();
  });

  it('declines with a reason and opens one agreement from its link', async () => {
    (customerContractsApi.get as jest.Mock).mockResolvedValue({ success: true, data: waiting });
    (customerContractsApi.decline as jest.Mock).mockResolvedValue({ success: true, data: { ...waiting, status: 'declined', yourTurn: false, declineReason: 'Wrong payment terms' } });
    show('/portal/agreements/c1');
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    const confirm = screen.getByRole('button', { name: 'Decline to sign' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for declining'), { target: { value: 'Wrong payment terms' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(customerContractsApi.decline).toHaveBeenCalledWith('c1', 'Wrong payment terms', 't'));
    expect(await screen.findByText('Declined: Wrong payment terms')).toBeInTheDocument();
    expect(customerContractsApi.get).toHaveBeenCalledWith('c1', 't');
  });

  it('shows an amendment waiting for the signer and signs it (AUT-296)', async () => {
    const amendment = {
      _id: 'a1',
      number: 1,
      reason: 'More hours for phase 2',
      effectiveDate: '2027-01-01T00:00:00.000Z',
      status: 'sent' as const,
      document: { url: '/api/uploads/k-a1.pdf?e=1&s=x', originalName: 'amendment-1.pdf', sha256: 'b'.repeat(64) },
      yourTurn: true,
      youSigned: null,
      signers: waiting.signers,
      signedCopyUrl: null,
    };
    const signedMain = { ...waiting, status: 'signed' as const, yourTurn: false, amendments: [amendment] };
    (customerContractsApi.list as jest.Mock).mockResolvedValue({ success: true, data: [signedMain] });
    (customerContractsApi.signAmendment as jest.Mock).mockResolvedValue({ success: true, data: { ...amendment, status: 'partially_signed', yourTurn: false, youSigned: '2027-01-02T09:00:00.000Z' } });
    show();
    expect(await screen.findByText('Waiting for your signature')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open the amendment: amendment-1.pdf/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Your full name for amendment 1'), { target: { value: 'Omar Haddad' } });
    fireEvent.click(screen.getByLabelText('Agree to sign amendment 1 electronically'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign amendment 1' }));
    await waitFor(() => expect(customerContractsApi.signAmendment).toHaveBeenCalledWith('c1', 'a1', { typedName: 'Omar Haddad', consent: true }, 't'));
    expect(await screen.findByText(/You signed this on/)).toBeInTheDocument();
  });
});
