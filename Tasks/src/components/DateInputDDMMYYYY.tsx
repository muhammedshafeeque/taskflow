import { useRef, useState } from 'react';
import { parseToLocalDate, toIsoDatePart } from '../lib/dateFormat';
import { formatDateAs, parseDateAs, regional } from '../lib/regional';

interface DateInputDDMMYYYYProps {
  value: string;
  onChange: (iso: string) => void;
  className?: string;
  id?: string;
  disabled?: boolean;
  /** When true, blur with empty text clears the value (emits ''). */
  allowEmpty?: boolean;
  /** Called after blur once the value is parsed and applied (or reverted). */
  onCommit?: () => void;
}

const shown = (iso: string) => {
  const d = iso ? parseToLocalDate(iso) : null;
  return d ? formatDateAs(d) : '';
};

/**
 * A date field that shows and takes the person's date format (AUT-214), with a calendar button for the browser's
 * picker. The value in and out stays `YYYY-MM-DD`.
 */
export default function DateInputDDMMYYYY({
  value,
  onChange,
  className = '',
  id,
  disabled,
  allowEmpty = false,
  onCommit,
}: DateInputDDMMYYYYProps) {
  const isoValue = toIsoDatePart(value);
  const [text, setText] = useState(() => shown(isoValue));
  const [bad, setBad] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  // A new value from outside replaces what is in the field (set while rendering, as React advises, not in an effect).
  const [lastIso, setLastIso] = useState(isoValue);
  if (lastIso !== isoValue) {
    setLastIso(isoValue);
    setText(shown(isoValue));
    setBad(false);
  }

  function commit() {
    const typed = text.trim();
    if (!typed) {
      if (allowEmpty) {
        if (isoValue) onChange('');
      } else setText(shown(isoValue));
      setBad(false);
      onCommit?.();
      return;
    }
    const iso = parseDateAs(typed);
    if (iso) {
      setBad(false);
      setText(shown(iso));
      if (iso !== isoValue) onChange(iso);
    } else {
      // Not a real day in the chosen format: go back to what was there.
      setBad(true);
      setText(shown(isoValue));
    }
    onCommit?.();
  }

  return (
    <span className={`relative inline-flex items-center${/\bw-full\b/.test(className) ? ' w-full' : ''}`}>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        disabled={disabled}
        className={`${className} pr-8`}
        value={text}
        placeholder={regional().dateFormat}
        aria-invalid={bad || undefined}
        title={bad ? `Type the date as ${regional().dateFormat}` : undefined}
        onChange={(e) => {
          setText(e.target.value);
          setBad(false);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
      <input
        ref={picker}
        type="date"
        tabIndex={-1}
        aria-hidden
        disabled={disabled}
        className="absolute right-0 bottom-0 h-0 w-0 opacity-0 pointer-events-none"
        value={isoValue}
        onChange={(e) => {
          const next = e.target.value;
          if (!next && !allowEmpty) return;
          onChange(next);
          onCommit?.();
        }}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label="Pick a date"
        className="absolute right-1.5 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] disabled:opacity-40"
        onClick={() => {
          const el = picker.current as (HTMLInputElement & { showPicker?: () => void }) | null;
          if (!el) return;
          try {
            el.showPicker?.();
          } catch {
            el.focus();
          }
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <rect x="3" y="5" width="18" height="16" rx="2" />
          <path d="M16 3v4M8 3v4M3 10h18" />
        </svg>
      </button>
    </span>
  );
}
