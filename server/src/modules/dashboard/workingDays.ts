/** The calendar day (YYYY-MM-DD) that is `n` working days after `start`, skipping days that aren't working days (AUT-244). */
export function addWorkingDays(start: Date, n: number, isWorkingDay: (day: string) => boolean): string {
  const DAY = 86_400_000;
  let t = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  let left = Math.max(0, Math.ceil(n));
  // A year and a half of days off in a row would mean a broken calendar: stop counting there.
  for (let guard = 0; left > 0 && guard < 550; guard++) {
    t += DAY;
    if (isWorkingDay(new Date(t).toISOString().slice(0, 10))) left--;
  }
  return new Date(t).toISOString().slice(0, 10);
}
