import { pickWorkspace } from './postAuthRedirect';
import type { AuthUser } from './api';

jest.mock('./api', () => ({ TASKFLOW_ACTIVE_ORG_STORAGE_KEY: 'k' }));

const user = (orgs: Array<[string, string?]>, active?: string) =>
  ({ id: 'u', userType: 'taskflow', activeOrganizationId: active, organizations: orgs.map(([id, status]) => ({ id, name: id, slug: id, role: 'org_member', status })) }) as unknown as AuthUser;

describe('pickWorkspace (AUT-342)', () => {
  it('opens the one last used on this device while still a member', () => {
    expect(pickWorkspace(user([['a'], ['b']], 'a'), 'b')).toBe('b');
  });
  it('else the one the server remembers, else the oldest', () => {
    expect(pickWorkspace(user([['a'], ['b']], 'b'), 'gone')).toBe('b');
    expect(pickWorkspace(user([['a'], ['b']]), null)).toBe('a');
  });
  it('never an archived one, and none when there is no workspace', () => {
    expect(pickWorkspace(user([['a', 'archived'], ['b']]), 'a')).toBe('b');
    expect(pickWorkspace(user([]), null)).toBeUndefined();
  });
});
