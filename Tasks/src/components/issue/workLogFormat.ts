/**
 * Durations typed and shown as "1d 2h 30m". A day is the workspace's working day (AUT-244), sent with the workspace
 * defaults after sign-in; the rules themselves live in the shared file so the server's exports read the same.
 */
import { dayMeaning as sharedDayMeaning, formatMinutes as sharedFormat, parseDuration as sharedParse } from '@shared/workDuration';
import { workspaceDefaults } from '../../lib/workspaceDefaults';

const hours = () => workspaceDefaults().hoursPerDay;

export function parseDuration(input: string, hoursPerDay: number = hours()): number | null {
  return sharedParse(input, hoursPerDay);
}

export function formatMinutes(totalMinutes: number, hoursPerDay: number = hours()): string {
  return sharedFormat(totalMinutes, hoursPerDay);
}

/** "1d = 7h 30m", for the hint beside a time field. */
export function dayMeaning(hoursPerDay: number = hours()): string {
  return sharedDayMeaning(hoursPerDay);
}
