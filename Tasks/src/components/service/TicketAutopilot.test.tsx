import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { autopilotApi, type TicketAutopilotView } from '../../lib/api';
import { TicketAutopilot } from './TicketAutopilot';

jest.mock('../../lib/api', () => ({ autopilotApi: { decide: jest.fn(), publishDraft: jest.fn(), ticket: jest.fn() } }));
jest.mock('../ai/aiStatus', () => ({ useAiFeature: () => true }));
const base: TicketAutopilotView = {
  triage: {
    status: 'done', error: null, kind: 'defect', sentiment: 'angry', defect: { title: 'x', description: 'y' },
    suggestions: [{ field: 'priority', value: 'urgent', label: 'urgent', why: 'They cannot sell', state: 'open' }, { field: 'queue', value: 'dev', label: 'dev', why: '', state: 'auto' }],
    duplicates: [{ id: 'a', subject: 'Same shop', status: 'open', why: '', sameCustomer: true }, { id: 'b', subject: 'Other shop', status: 'open', why: '', sameCustomer: false }],
  },
  article: null, canWriteArticles: true, seenAnswer: null,
};
const props = { ticketId: 't', token: 'tok', canUpdate: true, done: false, onView: jest.fn(), onTicketChanged: jest.fn(), onRaiseDefect: jest.fn(), onMerge: jest.fn() };
const show = (view: TicketAutopilotView, more = {}) => render(<MemoryRouter><TicketAutopilot {...props} view={view} {...more} /></MemoryRouter>);

it('accepts a suggestion, and merges only within one customer', async () => {
  (autopilotApi.decide as jest.Mock).mockResolvedValue({ success: true, data: base });
  show(base);
  expect(screen.getByText('set automatically')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Accept Priority' }));
  await waitFor(() => expect(props.onTicketChanged).toHaveBeenCalled());
  expect(autopilotApi.decide).toHaveBeenCalledWith('t', 'priority', true, 'tok');
  expect(screen.getAllByRole('button', { name: 'Merge into it' })).toHaveLength(1);
});

it('shows suggestions without buttons to someone who may not change the ticket', () => {
  show(base, { canUpdate: false });
  expect(screen.getByText('They cannot sell')).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('publishes a draft as it was edited', async () => {
  (autopilotApi.publishDraft as jest.Mock).mockResolvedValue({ success: true });
  (autopilotApi.ticket as jest.Mock).mockResolvedValue({ success: true, data: base });
  show({ ...base, article: { id: 'd', ticketId: 't', ticket: null, status: 'waiting', title: 'PDF empty', category: 'billing', problem: 'Empty', cause: '', steps: ['One'], note: null, similar: null } }, { done: true });
  fireEvent.change(screen.getByLabelText('What to do, one step per line'), { target: { value: 'One\n\nTwo ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }));
  await waitFor(() => expect(autopilotApi.publishDraft).toHaveBeenCalledWith('d', expect.objectContaining({ title: 'PDF empty', steps: ['One', 'Two'] }), 'tok'));
});
