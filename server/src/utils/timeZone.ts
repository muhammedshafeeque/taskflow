/**
 * Time zone names (AUT-253): an IANA name such as Asia/Karachi, or UTC. Checked with the runtime's own time zone data,
 * so any zone it knows is accepted and a misspelt one is refused.
 */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  // A name, not an offset like +05:30, which has no daylight saving rules.
  if (!/^(UTC|GMT|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
