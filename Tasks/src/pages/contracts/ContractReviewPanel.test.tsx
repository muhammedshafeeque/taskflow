import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContractReviewPanel } from './ContractReviewPanel';
import { toggleKind } from './contractFormTerms';
import { contractsApi, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  approvalsApi: { people: jest.fn().mockResolvedValue({ success: true, data: [] }) },
  contractsApi: {
    get: jest.fn(),
    reviews: jest.fn(),
    review: jest.fn(),
    reviewPlaybook: jest.fn(),
    saveReviewPlaybook: jest.fn(),
    applyReviewTerms: jest.fn(),
    obligations: jest.fn(),
    setObligations: jest.fn(),
  },
}));
jest.mock('../../components/people', () => ({
  PersonMultiSelect: () => null,
  toPeople: () => [],
}));

const contract = {
  _id: 'c1',
  title: 'Acme MSA',
  currentDocumentId: 'd2',
  documents: [
    { _id: 'd1', version: 1, originalName: 'msa-v1.docx', source: 'upload' },
    { _id: 'd2', version: 2, originalName: 'msa-v2.docx', source: 'upload' },
  ],
} as unknown as CrmContract;

const review = {
  _id: 'r1',
  documentId: 'd2',
  documentVersion: 2,
  comparedVersion: 1,
  summary: 'The redline raises the fee.',
  terms: [
    { field: 'value', label: 'Value', value: 120000, quote: 'Fees: USD 120,000.', page: 1, verified: true, applicable: true },
    { field: 'noticePeriodDays', label: 'Notice period (days)', value: 30, quote: 'Either party may give 30 days notice.', page: null, verified: false, applicable: true },
    { field: 'paymentTermsDays', label: 'Payment terms (days)', value: 60, quote: 'Invoices are payable within 60 days.', page: null, verified: true, applicable: false },
  ],
  flags: [{ ruleId: 'p1', ruleTitle: 'Payment terms', level: 'red', clause: 'Invoices are payable within 60 days.', page: null, explanation: '60 days is more than the 45 allowed.', fallback: 'Invoices are payable within 30 days.' }],
  obligations: [{ title: 'Monthly status report', party: 'us', recurrence: 'monthly', due: null, quote: '' }],
  changes: [{ summary: 'Fees go up from 100,000 to 120,000.', before: '', after: '' }],
  createdAt: '2026-12-25T00:00:00.000Z',
};

describe('AI contract review panel (AUT-144)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (contractsApi.reviews as jest.Mock).mockResolvedValue({ success: true, data: [] });
    (contractsApi.reviewPlaybook as jest.Mock).mockResolvedValue({ success: true, data: { rules: [], redFlagApproverIds: [] } });
  });

  it('reviews the chosen version against an earlier one and shows terms, flags and changes', async () => {
    (contractsApi.review as jest.Mock).mockResolvedValue({ success: true, data: review });
    render(<ContractReviewPanel contract={contract} token="t" canManage onChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText('Compare with'), { target: { value: 'd1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review with AI' }));
    await waitFor(() => expect(contractsApi.review).toHaveBeenCalledWith('c1', { documentId: 'd2', compareToDocumentId: 'd1' }, 't'));
    expect(await screen.findByText('Red: Payment terms')).toBeInTheDocument();
    expect(screen.getByText('Suggested wording: Invoices are payable within 30 days.')).toBeInTheDocument();
    expect(screen.getByText('Fees go up from 100,000 to 120,000.')).toBeInTheDocument();
    expect(screen.getByText(/weren't found in the file/)).toBeInTheDocument();
    // Payment terms have no contract field, so there is nothing to tick.
    expect(screen.queryByLabelText('Use Payment terms (days)')).not.toBeInTheDocument();
  });

  it('puts only the ticked terms into the contract and reloads it', async () => {
    (contractsApi.reviews as jest.Mock).mockResolvedValue({ success: true, data: [review] });
    (contractsApi.applyReviewTerms as jest.Mock).mockResolvedValue({ success: true, data: { ...contract, value: 120000 } });
    (contractsApi.get as jest.Mock).mockResolvedValue({ success: true, data: { ...contract, value: 120000, billing: null } });
    const onChange = jest.fn();
    render(<ContractReviewPanel contract={contract} token="t" canManage onChange={onChange} />);
    const apply = await screen.findByRole('button', { name: 'Put chosen terms into the contract' });
    expect(apply).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Use Value'));
    fireEvent.click(apply);
    await waitFor(() => expect(contractsApi.applyReviewTerms).toHaveBeenCalledWith('c1', 'r1', ['value'], 't'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ value: 120000, billing: null })));
    expect(await screen.findByText('1 term put into the contract.')).toBeInTheDocument();
  });

  it('adds a suggested obligation to the list', async () => {
    (contractsApi.reviews as jest.Mock).mockResolvedValue({ success: true, data: [review] });
    (contractsApi.obligations as jest.Mock).mockResolvedValue({ success: true, data: { obligations: [] } });
    (contractsApi.setObligations as jest.Mock).mockResolvedValue({ success: true, data: { obligations: [] } });
    render(<ContractReviewPanel contract={contract} token="t" canManage onChange={jest.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add to obligations' }));
    await waitFor(() => expect(contractsApi.setObligations).toHaveBeenCalled());
    const list = (contractsApi.setObligations as jest.Mock).mock.calls[0][1];
    expect(list).toEqual([expect.objectContaining({ title: 'Monthly status report', party: 'us', recurrence: 'monthly' })]);
  });

  it('limits a playbook rule to the contract kinds ticked (AUT-304)', async () => {
    expect(toggleKind(undefined, 'msa', true)).toEqual(['msa']);
    expect(toggleKind(['msa', 'amc'], 'msa', false)).toEqual(['amc']);
    (contractsApi.reviewPlaybook as jest.Mock).mockResolvedValue({
      success: true,
      data: { rules: [{ _id: 'p1', title: 'Payment terms', rule: 'Within 45 days', severity: 'red', fallback: '', kinds: [] }], redFlagApproverIds: [] },
    });
    (contractsApi.saveReviewPlaybook as jest.Mock).mockResolvedValue({ success: true, data: { rules: [], redFlagApproverIds: [] } });
    render(<ContractReviewPanel contract={contract} token="t" canManage onChange={jest.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Playbook (1 rules)' }));
    expect(screen.getByText('(none ticked: every kind)')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('MSA'));
    fireEvent.click(screen.getByRole('button', { name: 'Save playbook' }));
    await waitFor(() => expect(contractsApi.saveReviewPlaybook).toHaveBeenCalled());
    expect((contractsApi.saveReviewPlaybook as jest.Mock).mock.calls[0][0].rules[0].kinds).toEqual(['msa']);
  });

  it('shows the review without changes to people who can only read', async () => {
    (contractsApi.reviews as jest.Mock).mockResolvedValue({ success: true, data: [review] });
    render(<ContractReviewPanel contract={contract} token="t" canManage={false} onChange={jest.fn()} />);
    expect(await screen.findByText('Red: Payment terms')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review with AI' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Put chosen terms into the contract' })).not.toBeInTheDocument();
  });
});
