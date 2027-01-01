/**
 * Units for quotation, invoice and purchase order lines (AUT-269), from the workspace's Units pick list. A line
 * without a unit keeps its old look; a unit switched off stays on lines that already use it.
 */
import { useEffect, useState } from 'react';
import { activeChoices, onPickListsChange } from '../../lib/pickLists';
import { UNIT_LIST } from './units';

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

