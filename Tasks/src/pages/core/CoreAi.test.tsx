import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { aiApi, coreApi, type AiActivityRow, type AiSettings } from '../../lib/api';
import { CoreAi } from './CoreAi';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { role: 'user', permissions: ['taskflow.ai.manage'] } }) }));
jest.mock('../../lib/api', () => ({ aiApi: { settings: jest.fn(), saveSettings: jest.fn(), usage: jest.fn(), activity: jest.fn(), activityBody: jest.fn() }, coreApi: { people: jest.fn() } }));
jest.mock('../../components/people', () => ({ PersonSelect: () => null }));
const m = aiApi as jest.Mocked<typeof aiApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const settings: AiSettings = {
  enabled: true, provider: null, model: '', apiKeyLast4: null, regionNote: '', monthlyTokens: 10000, warnPercent: 80, extraFields: [], logBodies: false, keepDays: 180, active: { provider: 'claude', model: 'm1' }, serverProvider: { provider: 'claude', model: 'm1' },
  providers: [{ id: 'claude', onServer: true, defaultModel: 'm1' }, { id: 'openai', onServer: false, defaultModel: 'g1' }], used: 8500, neverSent: ['Pay', 'Bank details'],
  features: [{ key: 'issue_summary', label: 'Issue summary', description: 'd', sends: 's', enabled: true, monthlyTokens: null, used: 10 }],
};
const row: AiActivityRow = { id: 'a1', at: '2026-12-19T08:00:00Z', person: 'Dev', feature: 'Issue summary', records: [{ type: 'issue', title: null, link: null }], provider: 'claude', model: 'm1', ownKey: false, tokensIn: 10, tokensOut: 5, masked: { contact: 1 }, status: 'done', error: null, outcome: 'edited', hasBody: true };
const show = (path = '/core/ai') => render(<MemoryRouter initialEntries={[path]}><CoreAi /></MemoryRouter>);
beforeEach(() => {
  jest.clearAllMocks();
  m.settings.mockImplementation(() => ok(settings));
  (coreApi.people as jest.Mock).mockImplementation(() => ok([]));
});

describe('Core → AI (AUT-111)', () => {
  it('turns a feature off and saves a key for another provider', async () => {
    m.saveSettings.mockImplementation(() => ok({ ...settings, provider: 'openai', apiKeyLast4: 'wxyz' }));
    show();
    fireEvent.click(await screen.findByLabelText('Issue summary'));
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('Your own openai key'), { target: { value: 'k-123456' } });
    fireEvent.click(screen.getByText('Save'));
    expect((await screen.findByRole('status')).textContent).toBe('Saved');
    expect(m.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', apiKey: 'k-123456', monthlyTokens: '10000', features: [{ key: 'issue_summary', enabled: false, monthlyTokens: '' }] }), 't');
    expect((screen.getByLabelText('Your own openai key') as HTMLInputElement).value).toBe('');
    expect(screen.getByPlaceholderText('Saved, ends in wxyz')).toBeTruthy();
  });
  it('shows usage against the limit and the log', async () => {
    m.usage.mockImplementation(() => ok({ months: [{ month: '2026-12', tokens: 8500 }], features: [{ label: 'Issue summary', calls: 2, tokens: 8500 }], people: [] }));
    const { unmount } = show('/core/ai?tab=usage');
    expect((await screen.findByRole('meter')).getAttribute('aria-valuenow')).toBe('85');
    unmount();
    m.activity.mockImplementation(() => ok({ total: 1, page: 1, pages: 1, rows: [row] }));
    m.activityBody.mockImplementation(() => ok({ prompt: 'sent [email-1]', reply: 'got' }));
    show('/core/ai?tab=activity');
    expect(await screen.findByText("issue you can't open")).toBeTruthy();
    expect(screen.getByText('1 contact details')).toBeTruthy();
    fireEvent.click(screen.getByText('Read'));
    await waitFor(() => expect(screen.getByText('sent [email-1]')).toBeTruthy());
  });
});
