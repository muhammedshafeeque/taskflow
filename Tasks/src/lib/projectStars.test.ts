import { importProjectStars, OLD_STAR_KEY } from './projectStars';

const a = 'a'.repeat(24);
const b = 'b'.repeat(24);
const other = 'c'.repeat(24);

describe('importProjectStars (AUT-391)', () => {
  beforeEach(() => localStorage.clear());

  it('pins the old stars the server accepts, drops the rest and removes the old key', async () => {
    localStorage.setItem(OLD_STAR_KEY, JSON.stringify([a, 'not-an-id', b, a, other, 42]));
    // The server answers "not found" for a project of another workspace.
    const pin = jest.fn(async (p: { recordId?: string }) => ({ ok: p.recordId !== other }));
    expect(await importProjectStars(pin as never)).toBe(2);
    expect(pin.mock.calls.map(([p]) => (p as { recordId: string }).recordId)).toEqual([a, b, other]);
    expect(localStorage.getItem(OLD_STAR_KEY)).toBeNull();
  });

  it('does nothing without old stars, and copes with a broken value', async () => {
    const pin = jest.fn(async () => ({ ok: true }));
    expect(await importProjectStars(pin)).toBe(0);
    localStorage.setItem(OLD_STAR_KEY, '{broken');
    expect(await importProjectStars(pin)).toBe(0);
    expect(pin).not.toHaveBeenCalled();
    expect(localStorage.getItem(OLD_STAR_KEY)).toBeNull();
  });
});
