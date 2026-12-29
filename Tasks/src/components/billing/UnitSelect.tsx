/**
 * Units for quotation, invoice and purchase order lines (AUT-269), from the workspace's Units pick list. A line
 * without a unit keeps its old look; a unit switched off stays on lines that already use it.
 */
import { useEffect, useState } from 'react';
import { activeChoices, onPickListsChange, pickChoices } from '../../lib/pickLists';

export const UNIT_LIST = 'billing.unit';

/** Shown before the pick lists load, so the field is never empty. */
const FALLBACK = [
  ['hour', 'Hour'],
  ['day', 'Day'],
  ['month', 'Month'],
  ['each', 'Each'],
  ['licence', 'Licence'],
] as const;

export function UnitSelect({ value, onChange, className, ariaLabel, disabled }: { value?: string; onChange: (v: string | undefined) => void; className?: string; ariaLabel?: string; disabled?: boolean }) {
  const [, bump] = useState(0);
  useEffect(() => onPickListsChange(() => bump((n) => n + 1)), []);
  const choices = activeChoices(UNIT_LIST, FALLBACK.map(([id, label]) => ({ id, label })), value ?? null);
  return (
    <select className={className} disabled={disabled} aria-label={ariaLabel ?? 'Unit'} value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">No unit</option>
      {choices.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
          {c.active ? '' : ' (switched off)'}
        </option>
      ))}
    </select>
  );
}

/** "10 hours", "1 licence"; null for a line without a unit, so the caller keeps its old wording. */
export function quantityWithUnit(qty: number | undefined, unit: string | undefined | null): string | null {
  if (!unit) return null;
  const q = qty ?? 1;
  const hit = pickChoices(UNIT_LIST, []).find((c) => c.id === unit);
  const label = (hit?.label ?? unit.replace(/_/g, ' ')).toLowerCase();
  const word = Math.abs(q - 1) < 1e-9 ? label : String(hit?.props?.plural || label);
  return `${Math.round(q * 100) / 100} ${word}`;
}
