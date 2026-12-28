import { setWorkspaceDefaults } from '../../lib/workspaceDefaults';
import { dayMeaning, formatMinutes, parseDuration } from './workLogFormat';

describe('work log durations use the workspace working day (AUT-244)', () => {
  afterEach(() => setWorkspaceDefaults(null));

  it('keeps 8 hours until the workspace says otherwise', () => {
    expect(parseDuration('1d')).toBe(480);
    expect(formatMinutes(480)).toBe('1d');
  });

  it.each([
    [7.5, 450, '1d = 7h 30m'],
    [9, 540, '1d = 9h'],
  ])('with a %s hour day', (hoursPerDay, minutes, meaning) => {
    setWorkspaceDefaults({ hoursPerDay });
    expect(parseDuration('1d')).toBe(minutes);
    expect(formatMinutes(minutes)).toBe('1d');
    expect(dayMeaning()).toBe(meaning);
  });
});
