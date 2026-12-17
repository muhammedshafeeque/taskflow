import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import EmployeeImportModal from './EmployeeImportModal';
import { employeeImportApi } from '../../lib/api';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('../../lib/api', () => ({ employeeImportApi: { preview: jest.fn(), import: jest.fn(), history: jest.fn() } }));

const row = { email: 'a@x.test', employeeCode: '', department: '', designation: '', joinedDate: '2026-01-05', manager: '', annualCtc: null, currency: 'INR', teams: [], account: 'none', accountRole: '', problems: [] };

it('shows every row with its problem, then imports the ready ones (AUT-102)', async () => {
  (employeeImportApi.history as jest.Mock).mockResolvedValue({ success: true, data: [] });
  (employeeImportApi.preview as jest.Mock).mockResolvedValue({
    success: true,
    data: { total: 2, ready: 1, exists: 0, errors: 1, invites: 0, ignoredColumns: [], newDepartments: ['Sales'], rows: [{ ...row, row: 2, status: 'ready', name: 'Ana' }, { ...row, row: 3, status: 'error', name: 'Bo', problems: ['Unknown team "X"'] }] },
  });
  (employeeImportApi.import as jest.Mock).mockResolvedValue({ success: true, data: { importId: 'i', rows: 2, created: 1, skipped: 0, failed: 1, problems: [{ row: 3, name: 'Bo', reason: 'Unknown team "X"', created: false }] } });
  const onDone = jest.fn();
  render(<EmployeeImportModal onClose={() => undefined} onDone={onDone} />);
  const file = new File(['Name'], 'staff.csv');
  Object.defineProperty(file, 'text', { value: async () => 'Name' });
  fireEvent.change(screen.getByLabelText('Employee CSV file'), { target: { files: [file] } });
  expect(await screen.findByText('Unknown team "X"')).toBeTruthy();
  fireEvent.click(screen.getByText('Import 1 person'));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Added 1 person. 1 person not added.'));
  expect(employeeImportApi.import).toHaveBeenCalledWith('Name', 'DMY', 'staff.csv', 't');
  expect(onDone).toHaveBeenCalled();
});
