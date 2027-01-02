import { hasWorkModule, landingPath, pickWorkspace } from './postAuthRedirect';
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

describe('landing page after sign-in (AUT-407)', () => {
  const who = (permissions: string[], role = 'user') => ({ id: 'u', role, permissions }) as unknown as AuthUser;
  const selfOnly = who(['taskflow.self.leave.apply', 'taskflow.self.profile.read', 'inbox.inbox.read']);
  const no = async () => false;
  const yes = async () => true;

  it('opens Overview for someone who only uses self-service and manages no one', async () => {
    expect(hasWorkModule(selfOnly)).toBe(false);
    expect(await landingPath(selfOnly, no)).toBe('/me/overview');
  });

  it('opens Home for project members, HR, managers and admins', async () => {
    expect(await landingPath(who(['taskflow.self.leave.apply', 'project.project.list']), no)).toBe('/');
    expect(await landingPath(who(['taskflow.self.leave.apply', 'taskflow.hr.employee.list']), no)).toBe('/');
    expect(await landingPath(selfOnly, yes)).toBe('/');
    expect(await landingPath(who([], 'admin'), no)).toBe('/');
    // No self-service either: Home, as today.
    expect(await landingPath(who(['inbox.inbox.read']), no)).toBe('/');
  });

  it('opens Home when it can not tell whether they manage anyone', async () => {
    expect(await landingPath(selfOnly, async () => { throw new Error('offline'); })).toBe('/');
  });
});
