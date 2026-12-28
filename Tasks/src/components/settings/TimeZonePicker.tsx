import { useMemo, useState } from 'react';
import { allTimeZones, browserTimeZone, filterTimeZones, timeZoneLabel } from '../../lib/timeZones';

/**
 * Pick any time zone the browser knows, by searching its name or offset (AUT-253). The saved value is always listed,
 * and the browser's own zone is offered when none is set.
 */
export default function TimeZonePicker({
  value,
  onChange,
  disabled,
  className = '',
}: {
  value: string;
  onChange: (tz: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [query, setQuery] = useState('');
  const zones = useMemo(() => allTimeZones(value), [value]);
  const shown = useMemo(() => {
    const hits = filterTimeZones(zones, query);
    // Keep the chosen zone in the list while searching, so the select doesn't jump to another value.
    return value && !hits.includes(value) ? [value, ...hits] : hits;
  }, [zones, query, value]);
  const suggestion = !value ? browserTimeZone() : '';

  return (
    <div className="space-y-1">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search a city or offset, e.g. Karachi or UTC+3"
        disabled={disabled}
        className={className}
        aria-label="Search time zones"
      />
      <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className={className} aria-label="Time zone">
        <option value="">Select time zone</option>
        {shown.map((tz) => (
          <option key={tz} value={tz}>
            {timeZoneLabel(tz)}
          </option>
        ))}
      </select>
      {suggestion && !disabled && (
        <button type="button" onClick={() => onChange(suggestion)} className="text-xs text-[color:var(--accent)] hover:underline">
          Use {timeZoneLabel(suggestion)}, this browser’s time zone
        </button>
      )}
    </div>
  );
}
