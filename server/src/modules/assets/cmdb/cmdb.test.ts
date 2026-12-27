import { downstreamOf, makesCycle, upstreamOf, type Edge } from './cmdbGraph';
import { cleanAttributes, cleanFieldDefs, expiryFrom, keyFromName, STARTER_CI_TYPES } from './cmdbFields';

describe('CMDB impact graph (AUT-207)', () => {
  // portal runs on web-01 and depends on db-01; web-01 is part of the Northwind service; db-01 runs on host-1.
  const edges: Edge[] = [
    { from: 'portal', to: 'web01', kind: 'runs_on' },
    { from: 'portal', to: 'db01', kind: 'depends_on' },
    { from: 'web01', to: 'svc', kind: 'part_of' },
    { from: 'db01', to: 'host1', kind: 'runs_on' },
    { from: 'web01', to: 'lb', kind: 'connects_to' },
  ];

  it('finds what fails when a CI fails, through several steps', () => {
    expect(downstreamOf('host1', edges).map((n) => n.id).sort()).toEqual(['db01', 'portal']);
    expect(downstreamOf('web01', edges).map((n) => n.id).sort()).toEqual(['portal', 'svc']);
    expect(downstreamOf('lb', edges)).toEqual([]);
    expect(downstreamOf('host1', edges).find((n) => n.id === 'portal')).toEqual({ id: 'portal', depth: 2, via: 'db01' });
  });

  it('finds what a CI relies on', () => {
    expect(upstreamOf('portal', edges).map((n) => n.id).sort()).toEqual(['db01', 'host1', 'web01']);
    expect(upstreamOf('svc', edges).map((n) => n.id).sort()).toEqual(['web01']);
  });

  it('refuses relations that would make a loop', () => {
    expect(makesCycle(edges, { from: 'host1', to: 'portal', kind: 'depends_on' })).toBe(true);
    expect(makesCycle(edges, { from: 'portal', to: 'web01', kind: 'part_of' })).toBe(true);
    expect(makesCycle(edges, { from: 'a', to: 'a', kind: 'runs_on' })).toBe(true);
    expect(makesCycle(edges, { from: 'portal', to: 'host1', kind: 'depends_on' })).toBe(false);
    expect(makesCycle(edges, { from: 'host1', to: 'portal', kind: 'connects_to' })).toBe(false);
    // Loops in existing data do not hang the walk.
    expect(downstreamOf('a', [{ from: 'a', to: 'b', kind: 'depends_on' }, { from: 'b', to: 'a', kind: 'depends_on' }]).map((n) => n.id)).toEqual(['b']);
  });
});

describe('CMDB type fields and values (AUT-207)', () => {
  it('cleans field definitions', () => {
    expect(cleanFieldDefs([{ label: 'Expires on', type: 'date' }, { label: 'Tier', type: 'list', options: 'gold, silver' }])).toEqual([
      { key: 'expiresOn', label: 'Expires on', type: 'date', required: false },
      { key: 'tier', label: 'Tier', type: 'list', required: false, options: ['gold', 'silver'] },
    ]);
    expect(() => cleanFieldDefs([{ label: 'A', key: 'a' }, { label: 'B', key: 'a' }])).toThrow('used twice');
    expect(() => cleanFieldDefs([{ label: 'L', type: 'list' }])).toThrow('at least one choice');
    expect(() => cleanFieldDefs([{ label: 'X', type: 'blob' }])).toThrow('unknown type');
    expect(keyFromName('SSL certificate')).toBe('ssl_certificate');
  });

  it('checks values against the type', () => {
    const cert = STARTER_CI_TYPES.find((t) => t.key === 'certificate')!;
    expect(cleanAttributes(cert.fields, { commonName: 'portal.example.com', expiresOn: '2027-03-01', junk: 1 })).toEqual({
      values: { commonName: 'portal.example.com', expiresOn: '2027-03-01' },
      errors: [],
    });
    expect(cleanAttributes(cert.fields, {}).errors).toEqual(['Common name is required', 'Expires on is required']);
    const db = STARTER_CI_TYPES.find((t) => t.key === 'database')!;
    expect(cleanAttributes(db.fields, { engine: 'nosuch' }).errors[0]).toMatch(/must be one of/);
    expect(cleanAttributes(db.fields, { credentials: 'vault://prod/db01' }).values.credentials).toBe('vault://prod/db01');
    expect(cleanAttributes(db.fields, { credentials: 'x'.repeat(80) }).errors[0]).toMatch(/not the secret/);
    expect(expiryFrom('expiresOn', { expiresOn: '2027-03-01' })).toEqual(new Date('2027-03-01'));
    expect(expiryFrom(undefined, { expiresOn: '2027-03-01' })).toBeUndefined();
  });
});

import { hostnamesInText, keysInText, reliability } from './cmdbReliability';

describe('CMDB tickets and reliability (AUT-208)', () => {
  it('works out MTTR and MTBF from incidents', () => {
    const r = reliability([
      { createdAt: '2026-12-01T00:00:00Z', resolvedAt: '2026-12-01T02:00:00Z' },
      { createdAt: '2026-12-03T00:00:00Z', resolvedAt: '2026-12-03T04:00:00Z' },
      { createdAt: '2026-12-05T00:00:00Z', resolvedAt: null },
    ]);
    expect(r).toEqual({ incidents: 3, resolved: 2, mttrHours: 3, mtbfHours: 48 });
    expect(reliability([])).toEqual({ incidents: 0, resolved: 0, mttrHours: null, mtbfHours: null });
  });

  it('finds item keys, asset tags and hostnames in a message', () => {
    expect(keysInText('Laptop ast-0012 and CI-0003 broke; CI-0003 again')).toEqual({ ciKeys: ['CI-0003'], assetTags: ['AST-0012'] });
    expect(hostnamesInText('web-01 is down since 9am', ['web-01', 'db-01', 'ab'])).toEqual(['web-01']);
    expect(hostnamesInText('web-010 is fine', ['web-01'])).toEqual([]);
  });
});

import { freezeHits, incidentWindow, overlaps, riskAmount, suggestRisk } from './changeMath';

describe('change rules (AUT-209)', () => {
  it('finds overlaps and freeze periods', () => {
    const w = { start: '2026-12-24T22:00:00Z', end: '2026-12-25T02:00:00Z' };
    expect(overlaps(w, { start: '2026-12-25T01:00:00Z', end: '2026-12-25T03:00:00Z' })).toBe(true);
    expect(overlaps(w, { start: '2026-12-25T02:00:00Z', end: '2026-12-25T03:00:00Z' })).toBe(false);
    expect(freezeHits(w, [{ name: 'Holiday freeze', start: '2026-12-20', end: '2027-01-02' }, { name: 'Q1 close', start: '2027-03-25', end: '2027-04-02' }])).toEqual(['Holiday freeze']);
  });

  it('turns risk into the amount the approval chain judges, and suggests risk from impact', () => {
    expect([riskAmount('low'), riskAmount('medium'), riskAmount('high')]).toEqual([1, 2, 3]);
    expect(suggestRisk({ items: 0, customers: 0, openTickets: 0 })).toBe('low');
    expect(suggestRisk({ items: 2, customers: 1, openTickets: 0 })).toBe('medium');
    expect(suggestRisk({ items: 1, customers: 4, openTickets: 2 })).toBe('high');
  });

  it('works out when an incident counts as possibly caused by a change', () => {
    const w = incidentWindow({ startedAt: new Date('2026-12-10T01:00:00Z'), closedAt: new Date('2026-12-10T03:00:00Z') }, 24);
    expect(w).toEqual({ from: new Date('2026-12-10T01:00:00Z'), to: new Date('2026-12-11T03:00:00Z') });
    expect(incidentWindow({}, 24)).toBeNull();
  });
});
