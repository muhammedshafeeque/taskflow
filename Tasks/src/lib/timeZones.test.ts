import { allTimeZones, filterTimeZones, timeZoneLabel, utcOffsetLabel } from './timeZones';

describe('time zones (AUT-253)', () => {
  it('lists every zone the runtime knows, with UTC and the saved one', () => {
    const list = allTimeZones('Mars/Olympus');
    expect(list.length).toBeGreaterThan(100);
    for (const tz of ['UTC', 'Asia/Karachi', 'Africa/Johannesburg', 'America/Toronto', 'Asia/Riyadh', 'Mars/Olympus']) expect(list).toContain(tz);
  });

  it('shows the offset', () => {
    const jan = new Date('2026-01-15T12:00:00Z');
    expect(utcOffsetLabel('Asia/Karachi', jan)).toBe('UTC+5');
    expect(utcOffsetLabel('Asia/Kolkata', jan)).toBe('UTC+5:30');
    expect(utcOffsetLabel('America/Toronto', jan)).toBe('UTC-5');
    expect(utcOffsetLabel('UTC', jan)).toBe('UTC');
    expect(timeZoneLabel('Asia/Riyadh', jan)).toBe('Asia/Riyadh (UTC+3)');
    expect(utcOffsetLabel('Mars/Olympus', jan)).toBe('');
  });

  it('finds zones by city or offset', () => {
    const list = allTimeZones();
    expect(filterTimeZones(list, 'karachi')).toEqual(['Asia/Karachi']);
    expect(filterTimeZones(list, 'buenos aires').some((tz) => tz.endsWith('Buenos_Aires'))).toBe(true);
  });
});
