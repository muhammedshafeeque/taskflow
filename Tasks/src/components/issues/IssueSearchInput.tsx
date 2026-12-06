import { useEffect, useRef, useState } from 'react';
import { FiSearch, FiX } from 'react-icons/fi';

/** Wait after the last key before searching, so each keystroke doesn't reload the list. */
const SEARCH_DELAY_MS = 350;

interface IssueSearchInputProps {
  /** The search in effect (from the URL). */
  value: string;
  /** Called with the new text once typing pauses, on Enter, or with '' when cleared. */
  onSearch: (text: string) => void;
  placeholder?: string;
  className?: string;
}

/**
 * Search box for issue lists and boards (AUT-74): finds issues by ticket number, title, description and comments.
 * Searches as you type (after a short pause); Enter searches straight away and Escape clears.
 */
export function IssueSearchInput({
  value,
  onSearch,
  placeholder = 'Search ticket #, title, description, comments…',
  className = '',
}: IssueSearchInputProps) {
  const [text, setText] = useState(value);
  const timer = useRef<number | undefined>(undefined);

  // A search changed elsewhere (chip removed, view loaded, back button) shows in the box (adjusted while rendering).
  const [shownValue, setShownValue] = useState(value);
  if (shownValue !== value) {
    setShownValue(value);
    setText(value);
  }

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function apply(next: string) {
    window.clearTimeout(timer.current);
    if (next.trim() !== value.trim()) onSearch(next.trim());
  }

  function change(next: string) {
    setText(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => apply(next), SEARCH_DELAY_MS);
  }

  return (
    <div className={`relative flex h-8 min-w-0 items-center ${className}`}>
      <FiSearch className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[color:var(--text-muted)]" aria-hidden />
      <input
        type="search"
        value={text}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            apply(text);
          } else if (e.key === 'Escape' && text) {
            e.preventDefault();
            setText('');
            apply('');
          }
        }}
        placeholder={placeholder}
        aria-label="Search issues"
        maxLength={200}
        className="h-8 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] pl-8 pr-7 text-[12px] text-[color:var(--text-primary)] placeholder:text-[color:var(--text-muted)] focus:border-[color:var(--accent)] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {text && (
        <button
          type="button"
          onClick={() => {
            setText('');
            apply('');
          }}
          className="absolute right-1.5 rounded p-0.5 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
          aria-label="Clear search"
        >
          <FiX className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
