import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import HandoverModal from './HandoverModal';
import { HeldAssets } from './HeldAssets';
import { hrmsApi, type HrmsEmployee } from '../../lib/api';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('../../lib/api', () => ({ hrmsApi: { openWork: jest.fn(), returnItems: jest.fn(), reassignWork: jest.fn() } }));

const work = { leads: 1, assets: 1, licences: 0, licenceList: [], assetList: [{ _id: 'a1', name: 'Laptop', assetTag: 'A1', category: 'laptop' }] };
const sam = { _id: 'e1', name: 'Sam' } as HrmsEmployee;

it('lists the assets to give back, unticked for hand-over, and marks one returned (AUT-100)', async () => {
  (hrmsApi.openWork as jest.Mock).mockResolvedValue({ success: true, data: work });
  (hrmsApi.returnItems as jest.Mock).mockResolvedValue({ success: true, data: { returned: { assets: 1, licences: 0 }, remaining: { ...work, assets: 0, assetList: [] } } });
  render(<HandoverModal employee={sam} employees={[]} onClose={() => undefined} />);
  expect(await screen.findByText('Laptop (A1)')).toBeTruthy();
  expect((screen.getByRole('checkbox', { name: /Open leads/ }) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole('checkbox', { name: /Company assets/ }) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByText('Mark returned'));
  await waitFor(() => expect(screen.queryByText('Laptop (A1)')).toBeNull());
  expect(hrmsApi.returnItems).toHaveBeenCalledWith('e1', { assetIds: ['a1'] }, 't');
});

it('warns on the exit form while assets are out', async () => {
  (hrmsApi.openWork as jest.Mock).mockResolvedValue({ success: true, data: work });
  render(<HeldAssets employeeId="e1" />);
  expect((await screen.findByRole('alert')).textContent).toContain('Laptop (A1)');
});
