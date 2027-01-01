import { fireEvent, render, screen } from '@testing-library/react';
import { UserAccess } from './UserAccess';
import { accessApi, projectsApi } from '../lib/api';

jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('../lib/api', () => ({ accessApi: { explain: jest.fn(), profile: jest.fn() }, projectsApi: { listAllSummary: jest.fn() } }));

it('groups permissions by source and answers "Can they…?" (AUT-98)', async () => {
  const source = { kind: 'role', label: 'Role "Sales"', because: [] };
  (projectsApi.listAllSummary as jest.Mock).mockResolvedValue({ success: true, data: { data: [{ _id: 'p1', name: 'Northwind' }] } });
  (accessApi.profile as jest.Mock).mockResolvedValue({
    success: true,
    data: { user: { _id: 'u', name: 'Jo', email: '', enabled: true }, project: null, revoked: [], permissions: [{ code: 'a', label: 'See leads', group: 'CRM', sources: [source] }] },
  });
  (accessApi.explain as jest.Mock).mockImplementation(async (_u: string, code: string) => ({
    success: true,
    data: { user: { _id: 'u', name: 'Jo' }, permission: { code, label: 'Edit issues', group: '' }, project: null, allowed: false, needsProject: true, sources: [], notes: ['Choose a project.'] },
  }));
  render(<UserAccess userId="u" />);
  expect(await screen.findByText('Role "Sales"')).toBeTruthy();

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'edit issues' } });
  fireEvent.click(screen.getByText('Edit issues'));
  expect(await screen.findByText('Depends on the project')).toBeTruthy();
  expect(accessApi.explain).toHaveBeenLastCalledWith('u', 'issue.issue.update', '', 't');

  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'p1' } });
  await screen.findByText('Choose a project.');
  expect(accessApi.explain).toHaveBeenLastCalledWith('u', 'issue.issue.update', 'p1', 't');
});
