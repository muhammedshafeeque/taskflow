import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { portalKbApi, type PortalAnswer } from '../../lib/api';

const PAUSE_MS = 1500;
const ENOUGH = 15;
/** Asks again only when clearly more was written, or the title changed. */
const ASK_AGAIN = 40;

/**
 * Answers the customer while they write a request (AUT-112): from help articles and their own earlier tickets. Shows
 * nothing when there is no good answer, and never stands in the way of sending the request.
 */
export default function RequestAnswer({ title, description, projectId, token, onAnswer, onOpenArticle, onSolved }: {
  title: string;
  description: string;
  projectId: string;
  token: string;
  /** The answer on screen, so that the request can say it was not enough. */
  onAnswer: (id: string) => void;
  onOpenArticle: (id: string) => void;
  onSolved: () => void;
}) {
  const [answer, setAnswer] = useState<PortalAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const asked = useRef({ title: '', length: 0 });
  const shown = useRef<string | undefined>(undefined);
  const latest = useRef(0);
  useEffect(() => () => {
    latest.current = -1;
  }, []);

  useEffect(() => {
    const [t, d] = [title.trim(), description.trim()];
    const last = asked.current;
    if (t.length + d.length < ENOUGH || (t === last.title && Math.abs(d.length - last.length) < ASK_AGAIN)) return;
    const timer = setTimeout(() => {
      asked.current = { title: t, length: d.length };
      // Typing on does not cancel a question that was sent; only a newer question does.
      const mine = ++latest.current;
      void portalKbApi.answer({ title: t, description: d, projectId: projectId || undefined, answerId: shown.current }, token).then((r) => {
        if (mine !== latest.current || !r.success) return;
        setAnswer(r.data ?? null);
        if (!r.data) return;
        shown.current = r.data.id;
        onAnswer(r.data.id);
      });
    }, PAUSE_MS);
    return () => clearTimeout(timer);
  }, [title, description, projectId, token, onAnswer]);

  if (!answer) return null;
  const solved = async () => {
    setBusy(true);
    const r = await portalKbApi.solved(answer.id, token);
    setBusy(false);
    if (r.success) onSolved();
    else setError(r.message ?? 'That did not work. Try again.');
  };
  return (
    <section aria-label="Possible answer" aria-live="polite" className="space-y-3 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-4">
      <p className="text-sm font-semibold text-[color:var(--text-primary)]">This may already answer it</p>
      <p className="whitespace-pre-wrap text-sm text-[color:var(--text-primary)]">{answer.answer}</p>
      <p className="text-xs text-[color:var(--text-muted)]">
        From:{' '}
        {answer.sources.map((s, i) => (
          <span key={s.id}>
            {i > 0 && ', '}
            {s.type === 'article' ? (
              <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => onOpenArticle(s.id)}>{s.title}</button>
            ) : (
              <Link to={`/portal/tickets/${s.id}`} target="_blank" className="text-[color:var(--accent)] hover:underline">your ticket “{s.title}”</Link>
            )}
          </span>
        ))}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn-primary min-h-11" disabled={busy} onClick={() => void solved()}>That solved it</button>
        <span className="text-xs text-[color:var(--text-muted)]">Not solved? Just finish your request below.</span>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      <p className="text-[11px] text-[color:var(--text-muted)]">Written by AI from these sources. It can be wrong.{answer.regionNote ? ` ${answer.regionNote}.` : ''}</p>
    </section>
  );
}
