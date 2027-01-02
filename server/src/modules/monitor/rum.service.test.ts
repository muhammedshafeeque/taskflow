import { browserFromUserAgent, deviceFromUserAgent, pageRoute, rate, summarizePages, vitalContext } from './rum.service';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

describe('real user monitoring (AUT-429)', () => {
  it('groups pages by route without ids or query', () => {
    expect(pageRoute('/courses/6b3869ec91ddbc797134fe96/videos?tab=2#top')).toBe('/courses/:id/videos');
    expect(pageRoute('https://app.example.com/orders/42')).toBe('/orders/:id');
    expect(pageRoute('')).toBeUndefined();
  });

  it('reads device and browser from the user agent', () => {
    expect(deviceFromUserAgent(IPHONE)).toBe('mobile');
    expect(deviceFromUserAgent(DESKTOP_CHROME)).toBe('desktop');
    expect(deviceFromUserAgent(ANDROID_TABLET)).toBe('tablet');
    expect(browserFromUserAgent(IPHONE)).toBe('Safari');
    expect(browserFromUserAgent(DESKTOP_CHROME)).toBe('Chrome');
    expect(vitalContext({ page: '/a/1', userAgent: IPHONE, connection: '4g' })).toEqual({ page: '/a/:id', device: 'mobile', browser: 'Safari', connection: '4g' });
  });

  it('rates values with the usual thresholds', () => {
    expect(rate('lcp', 2000)).toBe('good');
    expect(rate('lcp', 3000)).toBe('needs_improvement');
    expect(rate('cls', 0.3)).toBe('poor');
  });

  it('lists pages by p75 load time with rating shares', () => {
    const rows = [
      ...[1000, 2000, 3000, 7000].map((value) => ({ name: 'load' as const, value, page: '/slow' })),
      ...[500, 600].map((value) => ({ name: 'load' as const, value, page: '/fast' })),
      { name: 'lcp' as const, value: 1200, page: '/fast' },
    ];
    const [slow, fast] = summarizePages(rows);
    expect(slow.page).toBe('/slow');
    expect(slow.vitals.load).toMatchObject({ p75: 3000, count: 4, good: 75, needsImprovement: 0, poor: 25 });
    expect(fast.vitals.lcp).toMatchObject({ p75: 1200, good: 100 });
    expect(fast.samples).toBe(2);
  });
});
