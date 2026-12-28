import { isValidTimeZone } from './timeZone';

describe('isValidTimeZone (AUT-253)', () => {
  it('accepts any zone the runtime knows', () => {
    for (const tz of ['UTC', 'Asia/Karachi', 'Africa/Johannesburg', 'America/Toronto', 'Asia/Riyadh', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5']) expect(isValidTimeZone(tz)).toBe(true);
  });
  it('refuses unknown names and bare offsets', () => {
    for (const tz of ['', 'Asia/Atlantis', 'Mars/Olympus', '+05:30', 'IST', 'Asia/Kolkata; drop']) expect(isValidTimeZone(tz)).toBe(false);
  });
});
