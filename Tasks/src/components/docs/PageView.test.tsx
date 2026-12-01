import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { DocPage } from '../../lib/docsApi';
import PageView from './PageView';

const mockStarPage = jest.fn();
jest.mock('../../lib/docsApi', () => ({ docsApi: { starPage: (...a: unknown[]) => mockStarPage(...a) } }));
jest.mock('../../lib/api', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : jest.fn(() => Promise.resolve({ success: true, data: [] }))) }));
jest.mock('../richText/RichTextContent', () => ({ __esModule: true, default: () => null }));
jest.mock('./PageComments', () => ({ __esModule: true, default: () => null }));
jest.mock('./DocsModals', () => ({ HistoryDrawer: () => null, MovePageModal: () => null }));
jest.mock('./docsPdfExport', () => ({ exportPagePdf: jest.fn() }));

const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1',
  space: { id: 's1', key: 'ENG', name: 'Engineering' },
  isHome: false,
  parentId: null,
  breadcrumbs: [],
  title: 'Runbook',
  content: '<p>Steps</p>',
  status: 'published',
  locked: false,
  narrow: false,
  labels: [],
  version: 1,
  starred: false,
  issues: [],
  mentionedIssues: [],
  projects: [],
  children: [],
  commentCount: 0,
  createdBy: { id: 'u1', name: 'Ana' },
  updatedBy: { id: 'u1', name: 'Ana' },
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  deletedAt: null,
  myRole: 'editor',
  canEdit: true,
  ...over,
});

const noop = () => undefined;
const view = (p: DocPage) => <MemoryRouter><PageView page={p} token="tok" onEdit={noop} onChanged={noop} onAddChild={noop} onTrashed={noop} /></MemoryRouter>;
const starButton = () => screen.getByTitle(/^(Star|Unstar)$/);

describe('PageView star (AUT-68)', () => {
  beforeEach(() => mockStarPage.mockReset());

  it('stars at once and keeps it when the server agrees', async () => {
    mockStarPage.mockResolvedValue({ success: true });
    render(view(page()));
    await userEvent.click(starButton());
    expect(screen.getByTitle('Unstar')).toBeInTheDocument();
    expect(mockStarPage).toHaveBeenCalledWith('p1', true, 'tok');
  });

  it('rolls back when starring fails', async () => {
    let fail: (v: unknown) => void = noop;
    mockStarPage.mockReturnValue(new Promise((r) => (fail = r)));
    render(view(page()));
    await userEvent.click(starButton());
    expect(screen.getByTitle('Unstar')).toBeInTheDocument();
    fail({ success: false });
    await waitFor(() => expect(screen.getByTitle('Star')).toBeInTheDocument());
  });

  it('shows the value of a refreshed or different page', async () => {
    mockStarPage.mockResolvedValue({ success: true });
    const { rerender } = render(view(page()));
    await userEvent.click(starButton());
    expect(screen.getByTitle('Unstar')).toBeInTheDocument();
    // Someone unstarred it elsewhere and the page was reloaded with a new value.
    rerender(view(page({ starred: true })));
    expect(screen.getByTitle('Unstar')).toBeInTheDocument();
    rerender(view(page({ id: 'p2', title: 'Other', starred: false })));
    expect(screen.getByTitle('Star')).toBeInTheDocument();
  });
});
