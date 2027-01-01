import { pinTargetFor } from './pinTarget';

const id = 'a'.repeat(24);

describe('pinTargetFor (AUT-387)', () => {
  it('pins the record on a record page', () => {
    expect(pinTargetFor(`/crm/leads/${id}`)).toEqual({ kind: 'record', recordType: 'lead', recordId: id });
    expect(pinTargetFor(`/crm/quotes/${id}/`)).toEqual({ kind: 'record', recordType: 'quote', recordId: id });
    expect(pinTargetFor(`/projects/${id}`)).toEqual({ kind: 'record', recordType: 'project', recordId: id });
    expect(pinTargetFor('/service/tickets', `?queue=l1&ticket=${id}`)).toEqual({ kind: 'record', recordType: 'ticket', recordId: id });
    expect(pinTargetFor('/procurement/pos', `?po=${id}`)).toEqual({ kind: 'record', recordType: 'purchase_order', recordId: id });
  });

  it('pins a screen with its filters, leaving out one-visit state and secrets', () => {
    expect(pinTargetFor('/crm/leads', '?status=new&owner=me')).toEqual({ kind: 'screen', path: '/crm/leads?owner=me&status=new' });
    expect(pinTargetFor(`/projects/${id}/board`, '?modal=create&sprint=3')).toEqual({ kind: 'screen', path: `/projects/${id}/board?sprint=3` });
    expect(pinTargetFor('/service/tickets', '?queue=l1&ticket=bad')).toEqual({ kind: 'screen', path: '/service/tickets?queue=l1' });
    expect(pinTargetFor('/reports', '?token=abc')).toEqual({ kind: 'screen', path: '/reports' });
  });

  it('pins campaigns, sprints and boards as items (AUT-393)', () => {
    expect(pinTargetFor(`/crm/campaigns/${id}`)).toEqual({ kind: 'record', recordType: 'campaign', recordId: id });
    expect(pinTargetFor(`/projects/${id}/sprints/${'b'.repeat(24)}/report`)).toEqual({ kind: 'record', recordType: 'sprint', recordId: 'b'.repeat(24) });
    expect(pinTargetFor(`/projects/${id}/boards`, `?board=${'c'.repeat(24)}`)).toEqual({ kind: 'record', recordType: 'board', recordId: 'c'.repeat(24) });
    expect(pinTargetFor(`/projects/${id}/issues`, '?savedFilter=abc&status=open')).toEqual({ kind: 'screen', path: `/projects/${id}/issues?status=open` });
  });

  it('offers nothing on Home, issue pages and pages that can’t be pinned', () => {
    expect(pinTargetFor('/')).toEqual({ kind: 'none' });
    expect(pinTargetFor(`/projects/${id}/issues/APP-1`)).toEqual({ kind: 'none' });
    expect(pinTargetFor('/login')).toEqual({ kind: 'none' });
    expect(pinTargetFor('/portal/requests')).toEqual({ kind: 'none' });
  });
});
