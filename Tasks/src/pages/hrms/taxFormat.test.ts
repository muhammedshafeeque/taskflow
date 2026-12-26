import { bandsToText, textToBands, windowText } from './taxFormat';

describe('tax planning helpers (AUT-186)', () => {
  it('reads and writes bands as text', () => {
    const { bands, error } = textToBands('0-250000: 0\n250,000-500,000: 5%\n500000-: 30');
    expect(error).toBeUndefined();
    expect(bands).toEqual([{ from: 0, to: 250000, rate: 0 }, { from: 250000, to: 500000, rate: 5 }, { from: 500000, to: null, rate: 30 }]);
    expect(bandsToText(bands)).toBe('0-250000: 0\n250000-500000: 5\n500000-: 30');
    expect(textToBands('ten percent').error).toContain('Line 1');
  });

  it('describes a window', () => {
    expect(windowText(null, null)).toBe('not set');
    expect(windowText('2026-04-01', null)).toMatch(/^from /);
  });
});
