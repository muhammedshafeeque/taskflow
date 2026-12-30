import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import ServiceDesk from './ServiceDesk';

const tickets = [
  { _id: 't1', subject: 'Login broken', status: 'open', priority: 'high', queue: 'general' },
  { _id: 't2', subject: 'Invoice wrong', status: 'open', priority: 'low', queue: 'billing' },
];

const mockGetTicket = jest.fn((id: string) => Promise.resolve({ success: true, data: { ...tickets.find((t) => t._id === id), comments: [], escalations: [] } }));
const mockListTickets = jest.fn(() => Promise.resolve({ success: true, data: tickets }));

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 'tok', user: { id: 'u1', permissions: [] } }) }));
jest.mock('../../lib/api', () => ({
  api: { get: jest.fn(() => Promise.resolve({ success: true, data: [] })), post: jest.fn() },
  autopilotApi: { ticket: jest.fn(() => Promise.resolve({ success: true, data: { triage: null, article: null, canWriteArticles: false, seenAnswer: null } })) },
  projectsApi: { listAll: jest.fn(() => Promise.resolve({ success: true, data: { data: [] } })) },
  serviceApi: {
    listTickets: () => mockListTickets(),
    getTicket: (id: string) => mockGetTicket(id),
    supportLevels: jest.fn(() => Promise.resolve({ success: true, data: { escalation: { levels: [] } } })),
    ticketContacts: jest.fn(() => Promise.resolve({ success: true, data: [] })),
    createTicket: jest.fn(),
    updateTicket: jest.fn(),
    addComment: jest.fn(),
  },
}));
jest.mock('../../components/ai/AiPanels', () => ({ TicketReplySuggest: () => null }));
jest.mock('../../components/service/TicketAutopilot', () => ({ TicketAutopilot: () => null }));
jest.mock('../../components/RecordLinksPanel', () => ({ __esModule: true, default: () => null }));

function Where() {
  return <span data-testid="search">{useLocation().search}</span>;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route
          path="/service/tickets"
          element={
            <>
              <ServiceDesk />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

describe('ServiceDesk ticket selection (AUT-67)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('opens the ticket named in ?ticket= and closing it removes the parameter', async () => {
    renderAt('/service/tickets?ticket=t2&status=open');
    expect(await screen.findByRole('heading', { name: 'Invoice wrong' })).toBeInTheDocument();
    expect(mockGetTicket).toHaveBeenCalledWith('t2');
    await userEvent.click(screen.getByRole('button', { name: '✕' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Invoice wrong' })).not.toBeInTheDocument());
    expect(screen.getByTestId('search')).toHaveTextContent('?status=open');
  });

  it('clicking a ticket in the list opens it and puts it in the URL', async () => {
    renderAt('/service/tickets');
    await userEvent.click(await screen.findByText('Login broken'));
    expect(await screen.findByRole('heading', { name: 'Login broken' })).toBeInTheDocument();
    expect(screen.getByTestId('search')).toHaveTextContent('?ticket=t1');
    expect(mockListTickets).toHaveBeenCalledTimes(1);
  });
});
