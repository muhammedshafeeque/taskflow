import type { CrmTerritory, CrmTerritoryRef } from '../../lib/api';
import { territoryIdOf } from './territoryHooks';

/** A small coloured chip with the territory name; nothing when the record has no territory. */
export function TerritoryBadge({ territory, list }: { territory?: CrmTerritoryRef; list?: CrmTerritory[] }) {
  if (!territory) return null;
  const ref = typeof territory === 'object' ? territory : list?.find((t) => t._id === territory);
  if (!ref?.name) return null;
  const color = ref.color || 'var(--accent)';
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
      style={{ background: `color-mix(in srgb, ${color} 15%, transparent)`, color }}
      title="Sales territory"
    >
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      {ref.name}
    </span>
  );
}

/** Filter select for lists: any, a territory, or none. */
export function TerritoryFilter({ value, onChange, list, className }: { value: string; onChange: (v: string) => void; list: CrmTerritory[]; className?: string }) {
  if (!list.length) return null;
  return (
    <select className={className} value={value} onChange={(e) => onChange(e.target.value)} aria-label="Territory">
      <option value="">All territories</option>
      {list.map((t) => (
        <option key={t._id} value={t._id}>
          {t.name}
        </option>
      ))}
      <option value="none">No territory</option>
    </select>
  );
}

/**
 * Change a record's territory. "Match automatically" sends an empty value, which clears a hand-set
 * territory and lets the territory rules decide again.
 */
export function TerritoryPicker({
  territory,
  manual,
  list,
  disabled,
  onChange,
  className,
}: {
  territory?: CrmTerritoryRef;
  manual?: boolean;
  list: CrmTerritory[];
  disabled?: boolean;
  onChange: (territoryId: string) => void;
  className?: string;
}) {
  const current = manual ? territoryIdOf(territory) : '';
  return (
    <select className={className} value={current} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label="Territory">
      <option value="">Match automatically{!manual && territory && typeof territory === 'object' && territory.name ? ` (${territory.name})` : ''}</option>
      {list.map((t) => (
        <option key={t._id} value={t._id}>
          {t.name} (set by hand)
        </option>
      ))}
    </select>
  );
}
