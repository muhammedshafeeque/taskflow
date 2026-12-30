import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContractApprovalGate } from './ContractApprovalGate';
import { contractsApi, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({ contractsApi: { submitForApproval: jest.fn(), get: jest.fn() } }));
const api = contractsApi as unknown as Record<string, jest.Mock>;

const base: CrmContract = { _id: 'c1', title: 'MSA', kind: 'msa', status: 'draft', value: 1000, currency: 'USD', approvalGate: { needed: true, steps: ['Legal'], state: 'none' } };

describe('Submit for approval (AUT-302)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sends the terms and shows the contract as it is now', async () => {
    api.submitForApproval.mockResolvedValue({ success: true, data: { needed: true, steps: ['Legal'], state: 'pending' } });
    api.get.mockResolvedValue({ success: true, data: { ...base, approvalGate: { needed: true, steps: ['Legal'], state: 'pending' } } });
    const onChange = jest.fn();
    render(<ContractApprovalGate contract={base} token="t" canManage onChange={onChange} />);
    expect(screen.getByText(/Legal/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ approvalGate: expect.objectContaining({ state: 'pending' }) })));
    expect(api.submitForApproval).toHaveBeenCalledWith('c1', 't');
  });

  it('shows nothing when no step applies, the terms wait already, or the contract is active', () => {
    const { container, rerender } = render(<ContractApprovalGate contract={{ ...base, approvalGate: { needed: false, steps: [], state: 'none' } }} token="t" canManage onChange={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ContractApprovalGate contract={{ ...base, approvalGate: { needed: true, steps: ['Legal'], state: 'pending' } }} token="t" canManage onChange={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ContractApprovalGate contract={{ ...base, status: 'active' }} token="t" canManage onChange={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
