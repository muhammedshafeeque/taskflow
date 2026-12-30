import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ContractLinkSign from './ContractLinkSign';
import { contractLinkSignApi } from '../lib/api';

jest.mock('../lib/api', () => ({
  absoluteApiUrl: (p: string) => `http://api.test/api${p}`,
  contractLinkSignApi: { get: jest.fn(), sign: jest.fn(), decline: jest.fn() },
}));

const waiting = {
  title: 'Master services agreement',
  company: 'Northwind Studio',
  signerName: 'Dana Director',
  status: 'sent' as const,
  document: { url: '/api/uploads/k-msa.pdf?e=1&s=x', originalName: 'msa.pdf', version: 2, sha256: 'a'.repeat(64) },
  yourTurn: true,
  youSigned: null,
  signers: [
    { name: 'Dana Director', side: 'customer' as const, signedAt: null },
    { name: 'Sam', side: 'company' as const, signedAt: null },
  ],
  signedCopyUrl: null,
};

function show() {
  render(
    <MemoryRouter initialEntries={['/contract-sign/tok123']}>
      <Routes>
        <Route path="/contract-sign/:token" element={<ContractLinkSign />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('signing a contract by personal link (AUT-295)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('signs only after the signer agrees, with the typed name', async () => {
    (contractLinkSignApi.get as jest.Mock).mockResolvedValue({ success: true, data: waiting });
    (contractLinkSignApi.sign as jest.Mock).mockResolvedValue({ success: true, data: { ...waiting, status: 'partially_signed', yourTurn: false, youSigned: '2027-01-02T10:00:00.000Z' } });
    show();
    expect(await screen.findByRole('link', { name: /Open the agreement: msa.pdf/ })).toHaveAttribute('href', 'http://api.test/api/uploads/k-msa.pdf?e=1&s=x');
    const sign = screen.getByRole('button', { name: 'Sign the agreement' });
    expect(sign).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(sign);
    await waitFor(() => expect(contractLinkSignApi.sign).toHaveBeenCalledWith('tok123', 'Dana Director'));
    expect(await screen.findByText(/You signed this on/)).toBeInTheDocument();
  });

  it('says when the link no longer works', async () => {
    (contractLinkSignApi.get as jest.Mock).mockResolvedValue({ success: false, message: 'This signing link has expired. Ask for it to be sent again' });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/);
  });
});
