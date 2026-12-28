/**
 * What every signed-in person's browser needs to fill in new records the way the workspace works, loaded once after
 * sign-in. AUT-240: the base currency, so forms start in it instead of USD.
 */
import { baseCurrencyOf } from './baseCurrency';
import { hoursPerDayOf } from './workDay';

export async function workspaceDefaults(orgId: string | undefined) {
  const [baseCurrencyCode, hoursPerDay] = await Promise.all([baseCurrencyOf(orgId), hoursPerDayOf(orgId)]);
  // AUT-244: hours in a working day, for "1d" in work logs and estimates.
  return { baseCurrencyCode, hoursPerDay };
}
