import {
  DEFAULT_SESSION_IDLE_MINUTES,
  LAST_ACTIVITY_STORAGE_KEY,
  SESSION_IDLE_STORAGE_KEY,
  isIdleExpired,
  lastActivity,
  markActivity,
  sessionIdleMinutes,
} from './sessionIdle';

function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('sign out after inactivity (AUT-76)', () => {
  it('uses the server timeout, or 24 hours until it is known', () => {
    expect(sessionIdleMinutes(memoryStorage())).toBe(DEFAULT_SESSION_IDLE_MINUTES);
    expect(DEFAULT_SESSION_IDLE_MINUTES).toBe(24 * 60);
    expect(sessionIdleMinutes(memoryStorage({ [SESSION_IDLE_STORAGE_KEY]: '120' }))).toBe(120);
    expect(sessionIdleMinutes(memoryStorage({ [SESSION_IDLE_STORAGE_KEY]: 'junk' }))).toBe(DEFAULT_SESSION_IDLE_MINUTES);
  });

  it('expires only after more than the timeout without activity', () => {
    const now = Date.UTC(2026, 11, 6, 12);
    const h = 3600_000;
    expect(isIdleExpired(now - 23 * h, 24 * 60, now)).toBe(false);
    expect(isIdleExpired(now - 24 * h - 1, 24 * 60, now)).toBe(true);
    expect(isIdleExpired(null, 24 * 60, now)).toBe(false);
  });

  it('records activity at most every 30 seconds unless forced', () => {
    const s = memoryStorage();
    markActivity(false, s, 1_000_000);
    expect(lastActivity(s)).toBe(1_000_000);
    markActivity(false, s, 1_010_000);
    expect(lastActivity(s)).toBe(1_000_000);
    markActivity(false, s, 1_031_000);
    expect(lastActivity(s)).toBe(1_031_000);
    markActivity(true, s, 1_032_000);
    expect(s.getItem(LAST_ACTIVITY_STORAGE_KEY)).toBe('1032000');
  });
});
