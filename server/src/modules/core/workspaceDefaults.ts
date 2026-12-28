/**
 * What every signed-in person's browser needs to fill in new records the way the workspace works, loaded once after
 * sign-in. AUT-240: the base currency, so forms start in it instead of USD.
 */
import { baseCurrencyOf } from './baseCurrency';

export async function workspaceDefaults(orgId: string | undefined) {
  return { baseCurrencyCode: await baseCurrencyOf(orgId) };
}
