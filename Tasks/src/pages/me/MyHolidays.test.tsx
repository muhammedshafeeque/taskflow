import { render, screen } from '@testing-library/react';
import { api } from '../../lib/api';
import { MyHolidaysCard } from './SelfService';

jest.mock('../../lib/api', () => ({ api: { get: jest.fn() }, downloadProtectedFile: jest.fn() }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'jo', permissions: ['taskflow.self.profile.read'] } }) }));
const m = api as jest.Mocked<typeof api>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

beforeEach(() => jest.clearAllMocks());

describe('Me → Holidays (AUT-401)', () => {
  it('lists the holidays with optional ones marked', async () => {
    m.get.mockImplementation(() =>
      ok([
        { id: '1', date: '2027-01-26', name: 'Republic Day', optional: false, toBeConfirmed: false, location: null },
        { id: '2', date: '2027-03-10', name: 'Eid', optional: true, toBeConfirmed: true, location: 'Kochi' },
      ])
    );
    render(<MyHolidaysCard />);
    expect(await screen.findByText('Republic Day')).toBeTruthy();
    expect(screen.getByText('Eid')).toBeTruthy();
    expect(screen.getAllByText('Optional')).toHaveLength(1);
    expect(screen.getByText('Date to be confirmed')).toBeTruthy();
    expect(screen.getByText('Kochi')).toBeTruthy();
    expect(m.get).toHaveBeenCalledWith('/me/hr/holidays', 't');
  });

  it('says so when no holidays are set up', async () => {
    m.get.mockImplementation(() => ok([]));
    render(<MyHolidaysCard />);
    expect(await screen.findByText(/No holidays are set up/)).toBeTruthy();
  });
});
