import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PublicHolidaysList from './PublicHolidaysList';
import { coreApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  coreApi: {
    publicHolidayPlaces: jest.fn(),
    listPublicHolidays: jest.fn(),
    addPublicHoliday: jest.fn(),
    updatePublicHoliday: jest.fn(),
    deletePublicHoliday: jest.fn(),
    fillPublicHolidaysFromRules: jest.fn(),
    uploadPublicHolidays: jest.fn(),
  },
}));
const api = coreApi as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  jest.clearAllMocks();
  api.publicHolidayPlaces.mockResolvedValue({
    success: true,
    data: { saved: [{ code: 'IN', name: 'India', years: [2027], states: [{ code: 'KL', name: 'Kerala', years: [2027] }] }], rules: [{ code: 'IN', name: 'India', states: [{ code: 'KL', name: 'Kerala' }] }] },
  });
  api.listPublicHolidays.mockResolvedValue({ success: true, data: [{ id: 'h1', country: 'IN', state: '', year: 2027, date: '2027-01-26', name: 'Republic Day', type: 'public', substitute: false, origin: 'rules' }] });
  api.updatePublicHoliday.mockResolvedValue({ success: true, data: { id: 'h1' } });
  api.addPublicHoliday.mockResolvedValue({ success: true, data: { id: 'h2' } });
  api.fillPublicHolidaysFromRules.mockResolvedValue({ success: true, data: { added: 12, kept: 1 } });
  api.uploadPublicHolidays.mockResolvedValue({ success: true, data: { added: 0, updated: 0, errors: [{ line: 3, message: 'not a date' }] } });
});

describe('Public holidays list (AUT-417)', () => {
  it('lets a platform administrator edit a saved holiday and add one', async () => {
    render(<PublicHolidaysList token="t" isAdmin />);
    expect(await screen.findByText('Republic Day')).toBeTruthy();
    expect(screen.getByText('Saved years for India: 2027.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Republic Day' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Republic Day (office closed)' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.updatePublicHoliday).toHaveBeenCalledWith('t', 'h1', { date: '2027-01-26', name: 'Republic Day (office closed)', type: 'public' }));

    fireEvent.change(screen.getByLabelText('New holiday date'), { target: { value: '2027-09-14' } });
    fireEvent.change(screen.getByLabelText('New holiday name'), { target: { value: 'Thiruvonam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(api.addPublicHoliday).toHaveBeenCalledWith('t', { country: 'IN', state: '', date: '2027-09-14', name: 'Thiruvonam', type: 'public' }));
  });

  it('starts a year from the built-in rules and reports upload errors without saving', async () => {
    render(<PublicHolidaysList token="t" isAdmin />);
    await screen.findByText('Republic Day');
    fireEvent.click(screen.getByRole('button', { name: /from the built-in rules/ }));
    expect((await screen.findByRole('status')).textContent).toContain('12 holidays copied from the built-in rules, 1 already saved');

    const file = new File(['date,name'], 'list.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText(/Upload a list/), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Nothing was saved. Fix these lines and upload again: line 3: not a date'));
  });

  it('shows others what is saved but no way to change it', async () => {
    render(<PublicHolidaysList token="t" isAdmin={false} />);
    expect(await screen.findByText('Saved years for India: 2027.')).toBeTruthy();
    expect(screen.getByText(/only a platform administrator can change them/)).toBeTruthy();
    expect(api.listPublicHolidays).not.toHaveBeenCalled();
    expect(within(screen.getByRole('region', { name: 'Public holidays' })).queryByRole('button')).toBeNull();
  });
});
