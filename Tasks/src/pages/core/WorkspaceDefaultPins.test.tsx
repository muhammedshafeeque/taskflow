import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { bookmarksApi, type BookmarkItem } from '../../lib/api';
import WorkspaceDefaultPins from './WorkspaceDefaultPins';

jest.mock('../../lib/api', () => ({ bookmarksApi: { defaults: jest.fn(), list: jest.fn(), setDefaults: jest.fn() } }));
jest.mock('../../contexts/useAuth', () => ({
  useAuth: () => ({ token: 't', user: { id: 'ana', role: 'user', permissions: [], activeOrganizationId: 'w1', organizations: [{ id: 'w1', role: 'org_admin', name: 'Studio', slug: 'studio' }] } }),
}));
const m = bookmarksApi as jest.Mocked<typeof bookmarksApi>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const pin = (id: string, label: string, more: Partial<BookmarkItem> = {}): BookmarkItem => ({
  id, kind: 'record', label, title: label, link: `/projects/${id}`, recordType: 'project', recordId: `r-${id}`, position: 0, customLabel: false, ...more,
});

beforeEach(() => jest.clearAllMocks());

describe('Core → Company: Default Quick access (AUT-394)', () => {
  it('adds an admin’s own pin, reorders and saves the list', async () => {
    const app = pin('d1', 'App');
    m.defaults.mockImplementation(() => ok({ items: [app], hiddenCount: 0, limit: 10 }));
    m.list.mockImplementation(() => ok({
      items: [pin('b1', 'App', { recordId: 'r-d1' }), pin('b2', 'Web'), pin('b3', 'My bugs', { recordType: 'saved_filter' }), pin('b4', 'New leads', { kind: 'screen', link: '/crm/leads?status=new', recordType: undefined, recordId: undefined, customLabel: true })],
      hiddenCount: 0, limit: 50,
    }));
    m.setDefaults.mockImplementation((items) => ok({ items: items.map((_, i) => pin(`s${i}`, ['Web', 'App', 'New leads'][i])), hiddenCount: 0, limit: 10 }));
    render(<WorkspaceDefaultPins />);
    expect(await screen.findByText('Default Quick access')).toBeTruthy();
    const select = screen.getByLabelText('Add from your pins') as HTMLSelectElement;
    // App is already a default and a saved filter is personal, so neither is offered.
    expect([...select.options].map((o) => o.textContent)).toEqual(['Choose a pin', 'Web', 'New leads']);
    fireEvent.change(select, { target: { value: 'b2' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByLabelText('Move Web up'));
    fireEvent.change(screen.getByLabelText('Add from your pins'), { target: { value: 'b4' } });
    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText('Save default pins'));
    expect(await screen.findByText(/People who join from now on/)).toBeTruthy();
    expect(m.setDefaults).toHaveBeenCalledWith(
      [
        { kind: 'record', recordType: 'project', recordId: 'r-b2', label: undefined },
        { kind: 'record', recordType: 'project', recordId: 'r-d1', label: undefined },
        { kind: 'screen', path: '/crm/leads?status=new', label: 'New leads' },
      ],
      't'
    );
  });

  it('shows nothing when the server says the person is not a workspace admin', async () => {
    m.defaults.mockImplementation(() => Promise.resolve({ success: false, message: 'Workspace admin access required' }) as never);
    m.list.mockImplementation(() => ok({ items: [], hiddenCount: 0, limit: 50 }));
    const { container } = render(<WorkspaceDefaultPins />);
    await waitFor(() => expect(m.defaults).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
