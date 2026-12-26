/** AUT-181: calendar days of notice not served if someone leaves on lastDay (the server works it out the same way). */
export function shortfallFor(r: { submittedAt: string; noticePeriodDays: number }, lastDay: string): number {
  if (!lastDay) return 0;
  const submitted = new Date(r.submittedAt).toISOString().slice(0, 10);
  const served = Math.round((new Date(`${lastDay}T00:00:00Z`).getTime() - new Date(`${submitted}T00:00:00Z`).getTime()) / 86_400_000);
  return Math.max(0, r.noticePeriodDays - served);
}
