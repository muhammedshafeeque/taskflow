import { act, fireEvent, render, screen } from '@testing-library/react';
import { IssueSearchInput } from './IssueSearchInput';
import { applyFiltersToListParams, buildSearchParams, countActiveFilters, DEFAULT_FILTERS, parseFiltersFromSearchParams } from './constants';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('IssueSearchInput (AUT-74)', () => {
  it('searches once typing pauses, not on every key', () => {
    const onSearch = jest.fn();
    render(<IssueSearchInput value="" onSearch={onSearch} />);
    const box = screen.getByRole('searchbox', { name: 'Search issues' });
    fireEvent.change(box, { target: { value: 'log' } });
    fireEvent.change(box, { target: { value: 'login' } });
    expect(onSearch).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(400));
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith('login');
  });

  it('searches straight away on Enter and clears on Escape', () => {
    const onSearch = jest.fn();
    const { rerender } = render(<IssueSearchInput value="" onSearch={onSearch} />);
    const box = screen.getByRole('searchbox');
    fireEvent.change(box, { target: { value: 'TSKF-42' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSearch).toHaveBeenLastCalledWith('TSKF-42');

    rerender(<IssueSearchInput value="TSKF-42" onSearch={onSearch} />);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onSearch).toHaveBeenLastCalledWith('');
    expect(box).toHaveValue('');
  });

  it('shows a search changed elsewhere, such as a removed filter chip', () => {
    const { rerender } = render(<IssueSearchInput value="invoice" onSearch={jest.fn()} />);
    expect(screen.getByRole('searchbox')).toHaveValue('invoice');
    rerender(<IssueSearchInput value="" onSearch={jest.fn()} />);
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });
});

describe('search in the issue filters (AUT-74)', () => {
  it('keeps the search in the URL and sends it to the API', () => {
    const filters = { ...DEFAULT_FILTERS, q: 'invoice total', type: ['Bug'] };
    const url = buildSearchParams({ filters, quickFilter: 'all', viewMode: 'kanban', page: 1 });
    expect(url.get('q')).toBe('invoice total');
    const parsed = parseFiltersFromSearchParams(url).filters;
    expect(parsed.q).toBe('invoice total');

    const params: Record<string, string | number> = {};
    applyFiltersToListParams(params, parsed);
    expect(params).toMatchObject({ q: 'invoice total', type: 'Bug' });
    expect(countActiveFilters(parsed)).toBe(2);
  });

  it('leaves blank searches out', () => {
    const url = buildSearchParams({ filters: { ...DEFAULT_FILTERS, q: '   ' }, quickFilter: 'all', viewMode: 'table', page: 1 });
    expect(url.has('q')).toBe(false);
  });
});
