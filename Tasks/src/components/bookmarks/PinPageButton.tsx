import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { BsPin, BsPinFill } from 'react-icons/bs';
import { useBookmarks } from '../../contexts/useBookmarks';
import { useI18n } from '../../i18n/context';
import { usePageTitleValue } from '../../lib/pageTitle';
import { pinTargetFor } from '../../lib/pinTarget';
import PinButton from './PinButton';

const LABEL_MAX = 80;

/**
 * "Pin this page" in the app header (AUT-387). On a record's own page it pins the record (the same as that
 * page's Pin button); anywhere else it pins the screen with its filters, under a name the person can change.
 */
export default function PinPageButton() {
  const location = useLocation();
  const target = pinTargetFor(location.pathname, location.search);
  if (target.kind === 'none') return null;
  if (target.kind === 'record') return <PinButton type={target.recordType} id={target.recordId} />;
  return <PinScreen key={target.path} path={target.path} />;
}

function PinScreen({ path }: { path: string }) {
  const { t } = useI18n();
  const title = usePageTitleValue();
  const { findScreen, pin, unpin } = useBookmarks();
  const existing = findScreen(path);
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(null), message.tone === 'error' ? 8000 : 4000);
    return () => clearTimeout(timer);
  }, [message]);

  const start = () => {
    setLabel((title ?? '').slice(0, LABEL_MAX));
    setOpen(true);
  };

  const save = async () => {
    setBusy(true);
    const res = await pin({ kind: 'screen', path, label: label.trim() || undefined });
    setBusy(false);
    if (!res.ok) return setMessage({ tone: 'error', text: res.error });
    setOpen(false);
    setMessage({ tone: 'ok', text: t('Pinned to Home') });
  };

  const remove = async () => {
    if (!existing) return;
    setBusy(true);
    const res = await unpin(existing.id);
    setBusy(false);
    setMessage(res.ok ? { tone: 'ok', text: t('Unpinned from Home') } : { tone: 'error', text: res.error ?? t('Couldn’t unpin this. Try again.') });
  };

  const text = existing ? t('Unpin this page') : t('Pin this page');
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => (existing ? void remove() : open ? setOpen(false) : start())}
        aria-pressed={Boolean(existing)}
        aria-expanded={existing ? undefined : open}
        aria-label={text}
        title={text}
        disabled={busy}
        className={`inline-flex h-8 w-8 items-center justify-center rounded-full border border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40 disabled:opacity-60 ${existing ? 'text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}
      >
        {existing ? <BsPinFill className="w-3.5 h-3.5" aria-hidden /> : <BsPin className="w-3.5 h-3.5" aria-hidden />}
      </button>
      {open && !existing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          className="absolute right-0 z-40 mt-2 w-72 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-3 shadow-lg"
        >
          <label className="block text-[11px] font-medium text-[color:var(--text-muted)]" htmlFor="pin-page-name">
            {t('Name on Home')}
          </label>
          <input
            id="pin-page-name"
            ref={inputRef}
            value={label}
            maxLength={LABEL_MAX}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
            className="mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1.5 text-[13px] outline-none focus:border-[color:var(--accent)]"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="rounded-md px-2.5 py-1 text-[12px] text-[color:var(--text-muted)]">
              {t('Cancel')}
            </button>
            <button type="submit" disabled={busy} className="rounded-md bg-[color:var(--accent)] px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-60">
              {t('Pin to Home')}
            </button>
          </div>
        </form>
      )}
      {message && (
        <div
          role={message.tone === 'error' ? 'alert' : 'status'}
          className="fixed bottom-5 left-1/2 z-[70] max-w-[92vw] -translate-x-1/2 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-2.5 text-[13px] shadow-lg"
        >
          {message.text}
        </div>
      )}
    </div>
  );
}
