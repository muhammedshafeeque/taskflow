import { clockTime, localInputValue, minutesText } from './punchFormat';

describe('punch formatting (AUT-58)', () => {
  it('writes worked time', () => {
    expect(minutesText(470)).toBe('7h 50m');
    expect(minutesText(60)).toBe('1h');
    expect(minutesText(0)).toBe('0m');
  });
  it('shows instants in the workspace zone', () => {
    expect(clockTime('2026-11-02T03:40:00Z', 'Asia/Kolkata')).toBe('09:10');
    expect(localInputValue('2026-11-02T03:40:00Z', 'Asia/Kolkata')).toBe('2026-11-02T09:10');
    expect(clockTime(null)).toBe('—');
  });
});
