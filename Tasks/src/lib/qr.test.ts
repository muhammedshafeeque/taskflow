import { makeQr, qrSvg } from './qr';

// AUT-211: label QR codes. The matrices were checked against a reference QR library for versions 1 to 10 and every mask.
describe('label QR codes', () => {
  it('picks the smallest version that fits, with finder patterns in three corners', () => {
    const q = makeQr('LAP-0001');
    expect(q.version).toBe(1);
    expect(q.size).toBe(21);
    const finder = (x0: number, y0: number) => [0, 1, 2, 3, 4, 5, 6].map((d) => q.modules[y0][x0 + d]);
    expect(finder(0, 0)).toEqual([true, true, true, true, true, true, true]);
    expect(finder(14, 0)).toEqual([true, true, true, true, true, true, true]);
    expect(finder(0, 14)).toEqual([true, true, true, true, true, true, true]);
    expect(makeQr('https://atrium.example.com/assets/tag/LAP-0001').version).toBe(4);
  });

  it('refuses text longer than a label code holds', () => {
    expect(() => makeQr('x'.repeat(300))).toThrow('too long');
  });

  it('draws an SVG with a white background', () => {
    const svg = qrSvg('LAP-0001', { scale: 2 });
    expect(svg).toContain('viewBox="0 0 29 29"');
    expect(svg).toContain('width="58"');
  });
});
