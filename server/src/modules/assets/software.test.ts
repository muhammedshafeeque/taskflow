import { cleanSoftware, cycleFor, softwareCatalog, softwareProduct, softwareSummary, supportOf, worstState } from './software';

const DAY = 86_400_000;
const ubuntu = softwareProduct('ubuntu')!;
const eolOf = (cycle: string) => ubuntu.cycles.find((c) => c.cycle === cycle)!.eol as string;

describe('software end of support (AUT-272)', () => {
  it('ships common operating systems, databases and runtimes with their release lines', () => {
    const ids = softwareCatalog().map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['ubuntu', 'windows-server', 'postgresql', 'mssqlserver', 'nodejs', 'rhel']));
    expect(typeof eolOf('20.04')).toBe('string');
    expect(softwareCatalog('postgres').map((p) => p.id)).toEqual(['postgresql']);
  });

  it('finds the release line a version belongs to', () => {
    expect(cycleFor(ubuntu, '22.04.3')?.cycle).toBe('22.04');
    expect(cycleFor(ubuntu, '22.04')?.cycle).toBe('22.04');
    expect(cycleFor(softwareProduct('nodejs')!, 'v20.11.1')?.cycle).toBe('20');
    expect(cycleFor(ubuntu, '9.99')).toBeUndefined();
  });

  it('says supported, ending within the window, or ended, from the list or a typed date', () => {
    const end = new Date(`${eolOf('22.04')}T00:00:00Z`).getTime();
    const entry = { product: 'ubuntu', name: 'Ubuntu', version: '22.04.4' };
    expect(supportOf(entry, 90, new Date(end - 200 * DAY))).toMatchObject({ state: 'supported', cycle: '22.04' });
    expect(supportOf(entry, 90, new Date(end - 30 * DAY))).toMatchObject({ state: 'ending', endsOn: eolOf('22.04') });
    expect(supportOf(entry, 10, new Date(end - 30 * DAY)).state).toBe('supported');
    expect(supportOf(entry, 90, new Date(end + DAY))).toMatchObject({ state: 'ended' });
    // Software the list doesn't have can still be recorded, with or without its own date.
    expect(supportOf({ name: 'In-house ERP', version: '3' }).state).toBe('unknown');
    expect(supportOf({ name: 'In-house ERP', eolOn: new Date('2020-01-01') }).state).toBe('ended');
    expect(worstState(['supported', 'ending', 'ended'])).toBe('ended');
  });

  it('cleans form rows and keeps the earliest end date for filters', () => {
    const rows = cleanSoftware([{ product: 'ubuntu', version: ' 20.04 ' }, { name: 'In-house ERP', eolOn: '2040-01-01' }, { name: '' }]);
    expect(rows).toEqual([
      { product: 'ubuntu', name: 'Ubuntu', version: '20.04' },
      { name: 'In-house ERP', eolOn: new Date('2040-01-01') },
    ]);
    expect(softwareSummary(rows)).toEqual({ softwareEndsOn: new Date(`${eolOf('20.04')}T00:00:00Z`), softwareEnded: false });
    expect(() => cleanSoftware([{ name: 'X', eolOn: 'soon' }])).toThrow(/not a date/);
  });
});
