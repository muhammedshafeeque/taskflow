import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BsPin, BsPinFill } from 'react-icons/bs';
import type { PinType } from '../../lib/api';
import { useBookmarks } from '../../contexts/useBookmarks';
import { useI18n } from '../../i18n/context';

type Notice = { tone: 'ok' | 'error'; text: string; undo?: () => void; manageLink?: boolean };

/**
 * Pin a record to Quick Access on Home (AUT-386). Pins and unpins at once, says so with Undo, and puts the
 * button back if the server says no. Shown only on pages of records the person can already open.
 */
/** `compact`: a small icon inside a chip, such as a saved view (AUT-393). */
export default function PinButton({ type, id, className = '', compact = false }: { type: PinType; id: string; className?: string; compact?: boolean }) {
  const { t } = useI18n();
  const { findRecord, pin, unpin } = useBookmarks();
  const existing = findRecord(type, id);
  // What the button shows while the server answers.
  const [optimistic, setOptimistic] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinned = optimistic ?? Boolean(existing);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const show = (n: Notice) => {
    setNotice(n);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(null), n.tone === 'error' ? 8000 : 5000);
  };

  const doPin = async () => {
    setOptimistic(true);
    const res = await pin({ kind: 'record', recordType: type, recordId: id });
    setOptimistic(null);
    if (!res.ok) {
      show({ tone: 'error', text: res.error, manageLink: res.atLimit });
      return;
    }
    show({
      tone: 'ok',
      text: t('Pinned to Home'),
      undo: () => {
        setNotice(null);
        void doUnpin(res.item.id, false);
      },
    });
  };

  const doUnpin = async (pinId: string, offerUndo = true) => {
    setOptimistic(false);
    const res = await unpin(pinId);
    setOptimistic(null);
    if (!res.ok) {
      show({ tone: 'error', text: res.error ?? t('Couldn’t unpin this. Try again.') });
      return;
    }
    if (offerUndo) {
      show({
        tone: 'ok',
        text: t('Unpinned from Home'),
        undo: () => {
          setNotice(null);
          void doPin();
        },
      });
    }
  };

  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (pinned && existing) await doUnpin(existing.id);
      else if (!pinned) await doPin();
    } finally {
      setBusy(false);
    }
  };

  const text = pinned ? t('Unpin from Home') : t('Pin to Home');
  return (
    <>
      <button
        type="button"
        onClick={() => void onClick()}
        aria-pressed={pinned}
        aria-label={text}
        title={text}
        disabled={busy}
        className={
          compact
            ? `inline-flex items-center rounded p-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 ${pinned ? 'text-[color:var(--accent)]' : 'text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]'} ${className}`
            : `inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-md border focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 sm:min-h-0 sm:min-w-0 border-[color:var(--border-subtle)] px-2.5 py-1.5 text-[12px] font-medium transition-colors hover:bg-[color:var(--bg-elevated)] disabled:opacity-60 ${pinned ? 'text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'} ${className}`
        }
      >
        {pinned ? <BsPinFill aria-hidden /> : <BsPin aria-hidden />}
        {!compact && <span className="hidden sm:inline">{pinned ? t('Pinned') : t('Pin')}</span>}
      </button>
      {notice && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={`fixed bottom-5 left-1/2 z-[70] flex max-w-[92vw] -translate-x-1/2 items-center gap-3 rounded-lg border px-4 py-2.5 text-[13px] shadow-lg ${notice.tone === 'error' ? 'border-[color:var(--danger,#ef4444)] bg-[color:var(--bg-surface)] text-[color:var(--text-primary)]' : 'border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] text-[color:var(--text-primary)]'}`}
        >
          <span>{notice.text}</span>
          {notice.manageLink && (
            <Link to="/?manage=pins" className="font-medium text-[color:var(--accent)] hover:underline">
              {t('Manage pins')}
            </Link>
          )}
          {notice.undo && (
            <button type="button" onClick={notice.undo} className="font-medium text-[color:var(--accent)] hover:underline">
              {t('Undo')}
            </button>
          )}
        </div>
      )}
    </>
  );
}
