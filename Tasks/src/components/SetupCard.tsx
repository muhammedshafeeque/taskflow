import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { coreApi, type SetupItem } from '../lib/api';
import { useLoad } from '../lib/useLoad';

const HIDDEN_KEY = 'setup-card-hidden';

/** Settings still missing in this workspace, for the people who can fix them (AUT-97). Nothing to fix = no card. */
export function SetupCard() {
  const { token } = useAuth();
  const [items, setItems] = useState<SetupItem[]>([]);
  const [hidden, setHidden] = useState(() => localStorage.getItem(HIDDEN_KEY));
  useLoad(token ?? null, async (active) => {
    const r = await coreApi.setupStatus(token!);
    if (active() && r.success && r.data) setItems(r.data.items);
  });

  const open = items.filter((i) => i.status !== 'ok').sort((a, b) => Number(a.status === 'warning') - Number(b.status === 'warning'));
  // Hidden until something else needs attention.
  const key = open.map((i) => `${i.id}:${i.status}`).sort().join(',');
  if (!open.length || hidden === key) return null;

  return (
    <section aria-label="Setup" className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-3">
      <div className="flex items-center gap-2 text-sm font-semibold">
        Setup
        <span className="text-[12px] font-normal text-[color:var(--text-muted)]">
          {items.length - open.length} of {items.length} done
        </span>
        <button
          type="button"
          className="ml-auto text-[12px] font-normal text-[color:var(--text-muted)] hover:underline"
          onClick={() => {
            localStorage.setItem(HIDDEN_KEY, key);
            setHidden(key);
          }}
        >
          Hide
        </button>
      </div>
      <ul className="mt-2 max-h-64 space-y-2 overflow-y-auto">
        {open.map((i) => (
          <li key={i.id} className="flex items-start gap-3 text-[13px]">
            <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${i.status === 'missing' ? 'bg-rose-500/10 text-rose-600' : 'bg-amber-500/10 text-amber-600'}`}>
              {i.status === 'missing' ? 'Missing' : 'Check'}
            </span>
            <span className="min-w-0 flex-1">
              <span className="font-medium">{i.label}</span>
              {i.message && <span className="block text-[12px] text-[color:var(--text-muted)]">{i.message}</span>}
            </span>
            {i.link && (
              <Link to={i.link} aria-label={`Set up: ${i.label}`} className="shrink-0 font-medium text-[color:var(--accent)] hover:underline">
                Set up
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
