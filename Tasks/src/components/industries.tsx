/**
 * Industries (AUT-263): one list for leads, customers, vendors, territories and assignment rules, from the workspace's
 * Industries pick list. Typing is still allowed; the server saves the industry when the text names one.
 */
import { useEffect, useState } from 'react';
import { activeChoices, onPickListsChange, pickChoices, type PickChoice } from '../lib/pickLists';

export const INDUSTRY_LIST = 'crm.industry';

function useChoices(keep?: string | readonly string[]): PickChoice[] {
  const [, bump] = useState(0);
  useEffect(() => onPickListsChange(() => bump((n) => n + 1)), []);
  return activeChoices(INDUSTRY_LIST, [], keep);
}

/** A text box that suggests the workspace's industries while typing. */
export function IndustryInput({ value, onChange, className, id }: { value: string; onChange: (v: string) => void; className?: string; id?: string }) {
  const choices = useChoices();
  const listId = `${id ?? 'industry'}-options`;
  return (
    <>
      <input id={id} value={value} onChange={(e) => onChange(e.target.value)} list={listId} className={className} placeholder="Start typing, e.g. SaaS or Fintech" autoComplete="off" />
      <datalist id={listId}>
        {choices.map((c) => (
          <option key={c.id} value={c.label} />
        ))}
      </datalist>
    </>
  );
}

/** Industries for a territory or assignment rule: picked from the list. Text saved before the list stays until removed. */
export function IndustryMultiSelect({ value, onChange, className }: { value: string[]; onChange: (next: string[]) => void; className?: string }) {
  const choices = useChoices(value);
  const all = pickChoices(INDUSTRY_LIST, []);
  const label = (v: string) => all.find((c) => c.id === v)?.label ?? v;
  return (
    <div className="space-y-1.5">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((v) => (
            <span key={v} className="inline-flex items-center gap-1 rounded-full border border-[color:var(--border-subtle)] px-2 py-0.5 text-[11px]">
              {label(v)}
              <button type="button" aria-label={`Remove ${label(v)}`} className="text-[color:var(--text-muted)] hover:text-rose-500" onClick={() => onChange(value.filter((x) => x !== v))}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <select
        className={className}
        value=""
        onChange={(e) => {
          if (e.target.value && !value.includes(e.target.value)) onChange([...value, e.target.value]);
        }}
      >
        <option value="">{value.length ? 'Add another industry…' : 'Any industry'}</option>
        {choices
          .filter((c) => c.active && !value.includes(c.id))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
      </select>
    </div>
  );
}
