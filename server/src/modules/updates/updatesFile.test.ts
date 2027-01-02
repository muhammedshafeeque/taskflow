import fs from 'fs';
import path from 'path';
import { parseUpdatesContent } from './updates.sync';

/** AUT-435: every line of the real server/updates.txt reaches What's New, so a wrong TYPE or a stray pipe fails CI. */
describe('server/updates.txt', () => {
  it('has no line the changelog sync would skip', () => {
    const file = path.resolve(__dirname, '../../../updates.txt');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { entries, skipped } = parseUpdatesContent(fs.readFileSync(file, 'utf8'));
      const reasons = warn.mock.calls.map((c) => String(c[0]));
      expect(reasons).toEqual([]);
      expect(skipped).toBe(0);
      expect(entries.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });
});
