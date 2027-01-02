import { buildInboxNav, buildMyWorkspaceNav } from './moduleNavigation';
import { canUseSelfService } from '../pages/me/myWorkspacePages';

const self = { permissions: ['taskflow.self.leave.apply'], role: 'user' };
const none = { permissions: ['taskflow.crm.lead.read'], role: 'user' };
const labels = (items: Array<{ label: string }>) => items.map((i) => i.label);

describe('My Workspace module (AUT-403)', () => {
  it('is there for anyone with a self-service permission, and for no one else', () => {
    expect(canUseSelfService(self)).toBe(true);
    expect(canUseSelfService(none)).toBe(false);
    expect(buildMyWorkspaceNav(none)).toEqual([]);
    expect(labels(buildMyWorkspaceNav(self))).toContain('Leave');
  });

  it('leaves the Inbox sidebar with one link to it and the profile pages', () => {
    expect(labels(buildInboxNav(self))).toEqual(['Inbox', 'Approvals', 'Handovers', 'My Workspace', 'My 360', 'Profile & security', 'Preferences']);
    expect(labels(buildInboxNav(none))).not.toContain('My Workspace');
    expect(labels(buildInboxNav(self))).not.toContain('Me (HR self-service)');
  });
});
