import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CommandPalette from '../components/CommandPalette';
import AskPage from './Ask';
import { askApi, searchApi, type AskQuestion } from '../lib/api';

jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
// ESM only; the links it renders are checked on the server. Here: [text](/path) becomes the page's own link component.
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children, components }: { children: string; components: { a: (p: { href: string; children: string }) => React.ReactNode } }) => {
    const m = /^(.*)\[([^\]]+)\]\(([^)]+)\)(.*)$/.exec(children);
    return m ? <p>{m[1]}{components.a({ href: m[3], children: m[2] })}{m[4]}</p> : <p>{children}</p>;
  },
}));
jest.mock('../lib/api', () => ({
  askApi: { config: jest.fn(), list: jest.fn(), get: jest.fn(), ask: jest.fn(), again: jest.fn(), save: jest.fn(), remove: jest.fn(), decide: jest.fn() },
  searchApi: { query: jest.fn() },
}));

const mocked = askApi as jest.Mocked<typeof askApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const question = (over: Partial<AskQuestion> = {}): AskQuestion => ({
  id: 'q1', question: 'Wins?', status: 'done', steps: [], hidden: false, actions: [], savedAs: null, askedAt: '2026-12-17T10:00:00Z', answeredAt: '2026-12-17T10:00:00Z',
  answer: { text: 'You won [2 deals](/crm/deals).', columns: ['Deal'], rows: [{ link: '/crm/deals/d1', cells: ['Shop build'] }], sources: [{ id: 'S1', label: 'Deals', link: '/crm/deals', count: 2 }], followUps: [], limited: 'scope', unsourced: false },
  ...over,
});
const show = (path: string, palette = false) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      {palette && <CommandPalette />}
      <Routes>
        <Route path="/ask" element={<AskPage />} />
        <Route path="/ask/:id" element={<AskPage />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>
  );

beforeEach(() => {
  jest.clearAllMocks();
  mocked.config.mockImplementation(() => ok({ enabled: true, starters: [{ module: 'crm', text: 'Who owes us?' }] }));
  mocked.list.mockImplementation(() => ok({ saved: [], recent: [] }));
  mocked.get.mockImplementation(() => ok(question()));
  mocked.ask.mockImplementation(() => ok(question({ status: 'running', answer: null })));
  (searchApi.query as jest.Mock).mockImplementation(() => ok({ query: '', hits: [], groups: {} }));
});

describe('Ask Atrium (AUT-104)', () => {
  it('asks from the command bar and waits for the answer', async () => {
    mocked.get.mockImplementationOnce(() => ok(question({ status: 'running', answer: null, steps: ['Deals'] })));
    show('/', true);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByPlaceholderText(/Search issues/);
    fireEvent.change(input, { target: { value: 'Wins?' } });
    await screen.findByText(/No matches/);
    await screen.findByText('Ask: Wins?');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('Checked: Deals')).toBeTruthy();
    expect(mocked.ask).toHaveBeenCalledWith('Wins?', 't', undefined);
    expect((await screen.findByRole('link', { name: '2 deals' }, { timeout: 4000 })).getAttribute('href')).toBe('/crm/deals');
    expect(screen.getByRole('link', { name: 'Shop build' }).getAttribute('href')).toBe('/crm/deals/d1');
    expect(screen.getByText(/only the records you can open/)).toBeTruthy();
  });

  it('shows a suggested change, and makes it only when confirmed', async () => {
    const action = { id: 'a1', tool: 'create_issue', title: 'Create issue', input: { title: 'Chase them' }, status: 'pending' as const };
    mocked.get.mockImplementation(() => ok(question({ actions: [action] })));
    mocked.decide.mockImplementation(() => ok(question({ actions: [{ ...action, status: 'done' }] })));
    show('/ask/q1');
    expect(await screen.findByText('Chase them')).toBeTruthy();
    expect(mocked.decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Confirm'));
    expect(await screen.findByText('Done')).toBeTruthy();
    expect(mocked.decide).toHaveBeenCalledWith('q1', 'a1', 'confirm', 't');
  });

  it('saves a view, and says when it is turned off', async () => {
    mocked.save.mockImplementation(() => ok(question({ savedAs: 'Wins' })));
    const first = show('/ask/q1');
    fireEvent.click(await screen.findByText('Save as view'));
    fireEvent.change(screen.getByLabelText('Name of the saved view'), { target: { value: 'Wins' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Remove from saved views')).toBeTruthy();
    expect(mocked.save).toHaveBeenCalledWith('q1', 'Wins', 't');
    first.unmount();
    mocked.config.mockImplementation(() => ok({ enabled: false, starters: [] }));
    show('/ask');
    expect(await screen.findByText(/turned off in this workspace/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByLabelText('Your question')).toBeNull());
  });
});
