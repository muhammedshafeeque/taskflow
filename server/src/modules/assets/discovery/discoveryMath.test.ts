import { ASSET_IMPORT_FIELDS, cleanAssetRow, decideMatch, installedCount, mapHeaders, matchKeyOf, normaliseMac, normaliseReport } from './discoveryMath';

describe('discovery reports (AUT-210)', () => {
  const now = new Date('2026-12-27T10:00:00Z');

  it('cleans a report and refuses one with nothing to match on', () => {
    const r = normaliseReport({ hostname: 'WEB-01', serial: 'ABC123', mac: '00-1A-2B-3C-4D-5E', ips: ['10.0.0.5', 'junk value'], software: ['Slack', { name: 'Figma', version: '125' }], cpu: '8' }, now);
    expect(r).toEqual(expect.objectContaining({ hostname: 'web-01', serial: 'ABC123', macs: ['00:1a:2b:3c:4d:5e'], ips: ['10.0.0.5'], cpu: 8, lastSeenAt: now }));
    expect(r.software).toEqual([{ name: 'Slack', version: undefined }, { name: 'Figma', version: '125' }]);
    expect(normaliseReport({ hostname: 'x', serial: 'To Be Filled By O.E.M.' }, now).serial).toBeUndefined();
    expect(() => normaliseReport({ os: 'Linux' }, now)).toThrow('hostname, serial number or MAC');
    expect(normaliseMac('00:00:00:00:00:00')).toBeNull();
    expect(matchKeyOf({ serial: 'AbC', hostname: 'h', macs: [] })).toBe('serial:abc');
    expect(matchKeyOf({ hostname: 'h', macs: [] })).toBe('host:h');
  });

  it('matches on serial, then hostname, then MAC, and never guesses between two assets', () => {
    const assets = [
      { id: 'a', serialNumber: 'S1', hostname: 'web-01' },
      { id: 'b', serialNumber: 'S2', hostname: 'db-01', macAddresses: ['00:1a:2b:3c:4d:5e'] },
      { id: 'c', hostname: 'lab-01' },
    ];
    expect(decideMatch({ serial: 'S1', hostname: 'web-01', macs: [] }, assets)).toEqual({ action: 'update', id: 'a', matchedOn: 'serial' });
    expect(decideMatch({ hostname: 'lab-01', macs: [] }, assets)).toEqual({ action: 'update', id: 'c', matchedOn: 'hostname' });
    expect(decideMatch({ hostname: 'new-01', macs: ['00:1a:2b:3c:4d:5e'] }, assets)).toEqual({ action: 'update', id: 'b', matchedOn: 'mac' });
    expect(decideMatch({ hostname: 'nobody', macs: [] }, assets)).toEqual({ action: 'unknown' });
    expect(decideMatch({ serial: 'S1', hostname: 'db-01', macs: [] }, assets).action).toBe('conflict');
    // The hostname is taken by a device with another serial.
    expect(decideMatch({ serial: 'S9', hostname: 'web-01', macs: [] }, assets).action).toBe('conflict');
  });

  it('counts installed copies of a licensed product', () => {
    expect(installedCount('figma', [{ software: [{ name: 'Figma Desktop' }] }, { software: [{ name: 'Slack' }] }, {}])).toBe(1);
    expect(installedCount('', [{ software: [{ name: 'Figma' }] }])).toBe(0);
  });
});

describe('asset CSV import (AUT-210)', () => {
  it('maps headers by label, key or alias, with explicit choices first', () => {
    expect(mapHeaders(['Serial', 'Asset Name', 'Cost', 'Owner'], ASSET_IMPORT_FIELDS, { 'Asset Name': 'name', Owner: '' })).toEqual({ Serial: 'serialNumber', 'Asset Name': 'name', Cost: 'purchaseCost' });
  });

  it('checks each row and says what is wrong', () => {
    expect(cleanAssetRow({ name: 'Laptop', category: 'Laptop', purchaseCost: '1,200', status: 'in stock', macAddresses: '00:1A:2B:3C:4D:5E' }).values).toEqual({ name: 'Laptop', category: 'laptop', purchaseCost: 1200, status: 'in_stock', macAddresses: ['00:1a:2b:3c:4d:5e'] });
    expect(cleanAssetRow({ name: 'X', category: 'toaster', purchaseCost: 'abc', warrantyExpiry: 'soon' }).errors).toHaveLength(3);
    expect(cleanAssetRow({ serialNumber: 'S1' }).errors).toEqual(['A row needs a name or an asset tag']);
  });
});
