import { pickChoices } from '../../lib/pickLists';

export const UNIT_LIST = 'billing.unit';
/** "10 hours", "1 licence"; null for a line without a unit, so the caller keeps its old wording. */
export function quantityWithUnit(qty: number | undefined, unit: string | undefined | null): string | null {
  if (!unit) return null;
  const q = qty ?? 1;
  const hit = pickChoices(UNIT_LIST, []).find((c) => c.id === unit);
  const label = (hit?.label ?? unit.replace(/_/g, ' ')).toLowerCase();
  const word = Math.abs(q - 1) < 1e-9 ? label : String(hit?.props?.plural || label);
  return `${Math.round(q * 100) / 100} ${word}`;
}
