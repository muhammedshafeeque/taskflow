/** AUT-366: server side of the tax ID check (the check itself, in taxIds.ts, is shared with the web app). */
import { ApiError } from '../utils/ApiError';
import { cleanTaxId, type TaxIdProblem } from './taxIds';

/**
 * Refuse new or changed tax IDs that look wrong, unless the person chose "Save anyway". IDs that were saved before
 * and are sent back unchanged are never blocked, only marked where they are shown.
 */
export function assertTaxIdsLookRight(problems: TaxIdProblem[], opts: { confirmed?: unknown; before?: string[]; field: string }): void {
  const before = new Set((opts.before ?? []).map((n) => cleanTaxId(n)));
  const fresh = problems.filter((p) => !before.has(p.number));
  if (!fresh.length || opts.confirmed === true) return;
  const p = fresh[0];
  throw new ApiError(400, `${p.number}: ${p.problem} Check it, or choose Save anyway if it is right.`, { field: opts.field, reason: 'tax_id_format', label: p.label });
}
