import { humanizeSegment, joinTitle, shortTitle, titleFromNav } from './pageTitle';

describe('tab titles (AUT-276)', () => {
  const nav = [
    { to: '/projects/p1/issues', label: 'Issues' },
    { to: '/projects/p1/boards', label: 'Boards' },
    { to: '/projects/p1/estimate-approvals', label: 'Estimate approvals' },
  ];

  it('names a page from its navigation item, the most specific one first', () => {
    expect(titleFromNav('/projects/p1/boards', nav)).toBe('Boards');
    expect(titleFromNav('/projects/p1/issues/AUT-1', nav)).toBe('Issues');
    expect(titleFromNav('/projects/p1/boards/', nav)).toBe('Boards');
    expect(titleFromNav('/crm/leads', [{ to: '/crm', label: 'CRM' }, { to: '/crm/leads', label: 'Leads' }])).toBe('Leads');
  });

  it('falls back to the first path part when no item names it', () => {
    expect(titleFromNav('/projects', [])).toBe('Projects');
    expect(titleFromNav('/time-off/requests', [])).toBe('Time off');
    expect(humanizeSegment('estimate-approvals')).toBe('Estimate approvals');
  });

  it('joins parts with a dot and leaves out empty ones', () => {
    expect(joinTitle('Boards', 'Autrium', 'INFAZAIT')).toBe('Boards · Autrium · INFAZAIT');
    expect(joinTitle('Projects', null, undefined, '', 'INFAZAIT')).toBe('Projects · INFAZAIT');
  });

  it('cuts a long record title at a word', () => {
    expect(shortTitle('Short one')).toBe('Short one');
    const t = shortTitle('Shared AI layer per workspace with redaction, quotas and audit for every module and tool', 40);
    expect(t.endsWith('…')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(41);
    expect(t.startsWith('Shared AI layer per workspace')).toBe(true);
  });
});
