import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { searchApi, type BookmarkItem, type SearchHit } from '../lib/api';
import { useBookmarks } from '../contexts/useBookmarks';
import { useI18n } from '../i18n/context';
import { useAsk } from './ask/useAsk';
import { APP_NAME } from '../brand';
import { matchMyCommands, type MyCommand } from '../pages/me/myWorkspaceCommands';

const TYPE_LABELS: Record<string, string> = {
  issue: 'Issue', project: 'Project', account: 'Account', contact: 'Contact', lead: 'Lead', deal: 'Deal',
  quote: 'Quote', contract: 'Contract', invoice: 'Invoice', ticket: 'Ticket', kb: 'Article',
  employee: 'Employee', document: 'Document',
  doc_page: 'Doc page', doc_space: 'Doc space', board: 'Board', sprint: 'Sprint', saved_filter: 'Saved filter', campaign: 'Campaign',
  customer: 'Customer', asset: 'Asset', purchase_order: 'PO', ci: 'CI',
};

const TYPE_TONES: Record<string, string> = {
  issue: 'text-blue-500', project: 'text-teal-500', account: 'text-sky-500', contact: 'text-violet-500',
  lead: 'text-fuchsia-500', deal: 'text-emerald-500', quote: 'text-lime-600', contract: 'text-amber-500',
  invoice: 'text-indigo-500', ticket: 'text-rose-500', kb: 'text-cyan-500', employee: 'text-orange-500',
  document: 'text-slate-500',
};

/** Workspace-wide command palette (⌘K on Apple devices, Ctrl+K elsewhere; either key works) that searches across every module. */
export default function CommandPalette({ startOpen = false }: { startOpen?: boolean } = {}) {
  const { token, user } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(startOpen);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ q: string; hits: SearchHit[] }>({ q: '', hits: [] });
  const [active, setActive] = useState(0);
  const { enabled: canAsk, ask, asking, error: askError } = useAsk(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim();
  const searching = open && Boolean(token) && q.length >= 2;
  // Results belong to the query they were for; while a newer one is pending, it is "Searching…" (AUT-69).
  const { items: pins, unpin } = useBookmarks();
  // Pins come first: all of them with an empty box, the matching ones while typing (AUT-392).
  const needle = q.toLowerCase();
  const pinned = open ? pins.filter((p) => !needle || [p.label, p.title, p.subtitle].some((x) => x?.toLowerCase().includes(needle))) : [];
  const pinnedKeys = new Set(pinned.filter((p) => p.recordId).map((p) => `${p.recordType}:${p.recordId}`));
  // My Workspace pages and actions that match, after the pins and above the records found (AUT-406).
  const commands = useMemo(() => (open ? matchMyCommands(q, user) : []), [open, q, user]);
  const hits = (searching && found.q === q ? found.hits : []).filter((h) => !pinnedKeys.has(`${h.type}:${h.id}`));
  const loading = searching && found.q !== q;
  const hitsAt = pinned.length + commands.length;
  const entries = hitsAt + hits.length;
  // "Ask" sits after the records found, so Enter still opens the best match (AUT-104).
  const askAt = canAsk && q.length >= 2 ? entries : -1;
  const last = askAt >= 0 ? askAt : entries - 1;

  // Closing clears the palette for next time (adjusted while rendering, not in an effect).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setQuery('');
      setActive(0);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
      if (e.key === 'Escape') setOpen(false);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('atrium:open-command-palette', onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('atrium:open-command-palette', onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 20);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!searching || !token) return;
    const t = setTimeout(() => {
      searchApi.query(q, token).then((res) => {
        setActive(0);
        setFound({ q, hits: res.success && res.data ? res.data.hits : [] });
      });
    }, 200);
    return () => clearTimeout(t);
  }, [q, token, searching]);

  const go = (hit: SearchHit | BookmarkItem | MyCommand) => {
    setOpen(false);
    navigate('link' in hit ? hit.link : hit.to);
  };

  const askNow = async () => {
    if (await ask(q)) setOpen(false);
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/40 p-4 pt-[12vh]" onClick={() => setOpen(false)}>
      <div
        className="w-full max-w-xl rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] shadow-2xl overflow-hidden animate-fade-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[color:var(--border-subtle)] px-4">
          <span className="text-[color:var(--text-muted)]">🔎</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, last)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
              if (e.key !== 'Enter') return;
              if (pinned[active]) go(pinned[active]);
              else if (commands[active - pinned.length]) go(commands[active - pinned.length]);
              else if (hits[active - hitsAt]) go(hits[active - hitsAt]);
              else if (askAt >= 0 && active === askAt && !loading) void askNow();
            }}
            placeholder={t('Search issues (APP-12), projects, CRM, invoices, tickets, KB, people…')}
            className="w-full bg-transparent py-3.5 text-sm outline-none placeholder-[color:var(--text-muted)]"
          />
          <kbd className="text-[10px] text-[color:var(--text-muted)] border border-[color:var(--border-subtle)] rounded px-1.5 py-0.5">ESC</kbd>
        </div>
        <div className="max-h-[50vh] overflow-y-auto">
          {loading && !commands.length && <p className="px-4 py-6 text-center text-sm text-[color:var(--text-muted)]">{t('Searching…')}</p>}
          {pinned.length > 0 && (
            <div role="group" aria-label={t('Pinned')}>
              <p className="px-4 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">{t('Pinned')}</p>
              {pinned.map((p, i) => (
                <div
                  key={p.id}
                  onMouseEnter={() => setActive(i)}
                  className={`flex w-full items-center justify-between gap-3 px-4 py-2 transition ${i === active ? 'bg-[color:var(--bg-page)]' : ''}`}
                >
                  <button type="button" onClick={() => go(p)} className="min-w-0 flex-1 text-left">
                    <p className="text-sm font-medium truncate">{p.label}</p>
                    {p.subtitle && <p className="text-[11px] text-[color:var(--text-muted)] truncate">{p.subtitle}</p>}
                  </button>
                  <span className={`text-[10px] font-semibold uppercase tracking-wide shrink-0 ${(p.recordType && TYPE_TONES[p.recordType]) ?? 'text-[color:var(--text-muted)]'}`}>
                    {p.recordType ? (TYPE_LABELS[p.recordType] ?? p.recordType) : t('Page')}
                  </span>
                  <button
                    type="button"
                    onClick={() => void unpin(p.id)}
                    aria-label={t('Unpin {name}', { name: p.label })}
                    title={t('Unpin from Home')}
                    className="shrink-0 rounded px-1.5 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          {commands.length > 0 && (
            <div role="group" aria-label={t('Pages & actions')} className={pinned.length ? 'border-t border-[color:var(--border-subtle)]' : ''}>
              <p className="px-4 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">{t('Pages & actions')}</p>
              {commands.map((c, idx) => {
                const i = idx + pinned.length;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onMouseEnter={() => setActive(i)}
                    onClick={() => go(c)}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-2 text-left transition ${i === active ? 'bg-[color:var(--bg-page)]' : ''}`}
                  >
                    <span className="min-w-0 truncate text-sm font-medium">{t(c.label)}</span>
                    <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">{c.kind === 'action' ? t('Action') : t('My Workspace')}</span>
                  </button>
                );
              })}
            </div>
          )}
          {loading && commands.length > 0 && <p className="px-4 py-3 text-center text-xs text-[color:var(--text-muted)]">{t('Searching…')}</p>}
          {!loading && query.trim().length >= 2 && hits.length === 0 && pinned.length === 0 && commands.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-[color:var(--text-muted)]">{t('No matches for “{q}”.', { q: query })}</p>
          )}
          {!loading && query.trim().length < 2 && pinned.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-[color:var(--text-muted)]">{t('Type at least 2 characters to search across all modules.')}</p>
          )}
          {pinned.length + commands.length > 0 && hits.length > 0 && (
            <p className="border-t border-[color:var(--border-subtle)] px-4 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">{t('Results')}</p>
          )}
          {hits.map((h, idx) => {
            const i = idx + hitsAt;
            return (
            <button
              key={`${h.type}-${h.id}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => go(h)}
              className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition ${i === active ? 'bg-[color:var(--bg-page)]' : ''}`}
            >
              <div className="min-w-0">
                <p className="text-sm font-medium truncate">{h.title}</p>
                {h.subtitle && <p className="text-[11px] text-[color:var(--text-muted)] capitalize truncate">{h.subtitle}</p>}
              </div>
              <span className={`text-[10px] font-semibold uppercase tracking-wide shrink-0 ${TYPE_TONES[h.type] ?? 'text-[color:var(--text-muted)]'}`}>
                {TYPE_LABELS[h.type] ?? h.type}
              </span>
            </button>
            );
          })}
          {askAt >= 0 && (
            <button
              onMouseEnter={() => setActive(askAt)}
              onClick={() => void askNow()}
              disabled={asking}
              className={`flex w-full items-center justify-between gap-3 border-t border-[color:var(--border-subtle)] px-4 py-2.5 text-left transition ${active === askAt ? 'bg-[color:var(--bg-page)]' : ''}`}
            >
              <span className="min-w-0 truncate text-sm font-medium">{t('Ask: {q}', { q })}</span>
              <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--accent)]">{asking ? t('Asking…') : t(`Ask ${APP_NAME}`)}</span>
            </button>
          )}
          {askError && <p role="alert" className="px-4 py-2 text-sm text-rose-500">{askError}</p>}
        </div>
      </div>
    </div>
  );
}
