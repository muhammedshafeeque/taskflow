import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../../lib/api';
import SsoSettings from './SsoSettings';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), patch: jest.fn() } }));
const m = api as jest.Mocked<typeof api>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const tenant = '72f988bf-86f1-41af-91ab-2d7cd011db47';

beforeEach(() => jest.clearAllMocks());

describe('Core → Security: Google and Microsoft sign-in (AUT-169, AUT-170)', () => {
  it('saves the allowed Microsoft directories and the two-factor choice', async () => {
    m.get.mockImplementation(() => ok({ microsoftAllowedTenants: [tenant], ssoTrustsProviderMfa: false }));
    m.patch.mockImplementation(() => ok({ microsoftAllowedTenants: [tenant, '11111111-2222-3333-4444-555555555555'], ssoTrustsProviderMfa: true }));
    render(<SsoSettings token="t" canManage />);
    const box = (await screen.findByLabelText('Microsoft organisations allowed to sign in')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe(tenant));
    fireEvent.change(box, { target: { value: `${tenant}\n11111111-2222-3333-4444-555555555555` } });
    fireEvent.click(screen.getByLabelText(/Trust Google and Microsoft/));
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(m.patch).toHaveBeenCalledWith('/core/preferences', { microsoftAllowedTenants: `${tenant}\n11111111-2222-3333-4444-555555555555`, ssoTrustsProviderMfa: true }, 't');
  });

  it('shows the server refusing a wrong id, and is read-only without the right to manage', async () => {
    m.get.mockImplementation(() => ok({ microsoftAllowedTenants: [], ssoTrustsProviderMfa: false }));
    m.patch.mockImplementation(() => Promise.resolve({ success: false, message: 'Not a Microsoft directory (tenant) id: contoso' }) as never);
    const { unmount } = render(<SsoSettings token="t" canManage />);
    fireEvent.change(await screen.findByLabelText('Microsoft organisations allowed to sign in'), { target: { value: 'contoso' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/Not a Microsoft directory/)).toBeTruthy();
    unmount();
    render(<SsoSettings token="t" canManage={false} />);
    await waitFor(() => expect(m.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Save')).toBeNull();
    expect((screen.getByLabelText('Microsoft organisations allowed to sign in') as HTMLTextAreaElement).disabled).toBe(true);
  });
});
