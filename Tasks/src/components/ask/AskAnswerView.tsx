import Markdown from 'react-markdown';
import { Link } from 'react-router-dom';
import type { AskAction, AskQuestion } from '../../lib/api';
import { GhostButton, PrimaryButton } from '../moduleKit';

const linkClass = 'text-[color:var(--accent)] hover:underline';
const LIMITED = {
  blocked: 'Some records are outside your access, so this may not be the whole picture.',
  scope: 'This covers only the records you can open. Others may exist outside your access.',
};
const label = (key: string) => key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
const shown = (v: unknown) => (Array.isArray(v) ? v.join(', ') : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? 'None'));

/** What was asked and what came back: progress, the answer with its sources, and changes to confirm. */
export function AskAnswerView({ q, busy, onDecide, onAsk }: { q: AskQuestion; busy: boolean; onDecide: (a: AskAction, d: 'confirm' | 'dismiss') => void; onAsk: (question: string) => void }) {
  const a = q.answer;
  return (
    <article className="space-y-4">
      <h2 className="text-lg font-semibold">{q.question}</h2>
      {q.status === 'running' && (
        <div role="status" className="space-y-1 text-sm text-[color:var(--text-muted)]">
          <p className="animate-pulse">Looking this up…</p>
          {q.steps.length > 0 && <p className="text-xs">Checked: {q.steps.join(', ')}</p>}
        </div>
      )}
      {q.status === 'failed' && <p role="alert" className="text-sm text-rose-500">{q.error}</p>}
      {q.hidden && <p className="text-sm text-[color:var(--text-muted)]">Your access has changed since this was answered, so the answer is no longer shown. Ask again to see what you can open now.</p>}
      {a && (
        <>
          <div className="space-y-2 text-sm leading-relaxed [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5">
            <Markdown disallowedElements={['img']} components={{ a: ({ href, children }) => (href?.startsWith('/') ? <Link to={href} className={linkClass}>{children}</Link> : <>{children}</>) }}>
              {a.text}
            </Markdown>
          </div>
          {a.rows.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-[color:var(--border-subtle)]">
              <table className="w-full text-sm">
                <thead className="bg-[color:var(--bg-elevated)] text-left text-xs text-[color:var(--text-muted)]">
                  <tr>{a.columns.map((c, i) => <th key={i} className="px-3 py-2 font-medium">{c}</th>)}</tr>
                </thead>
                <tbody>
                  {a.rows.map((r, i) => (
                    <tr key={i} className="border-t border-[color:var(--border-subtle)]">
                      {r.cells.map((cell, n) => (
                        <td key={n} className="px-3 py-2">{n === 0 && r.link ? <Link to={r.link} className={linkClass}>{cell || 'Open'}</Link> : cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {a.limited && <p className="text-xs text-amber-600">{LIMITED[a.limited]}</p>}
          {a.unsourced && <p className="text-xs text-amber-600">Some of this could not be tied to a record. Check it before you rely on it.</p>}
          {a.sources.length > 0 && (
            <p className="text-xs text-[color:var(--text-muted)]">
              Sources:{' '}
              {a.sources.map((s, i) => {
                const text = `${s.label}${s.count === undefined ? '' : ` (${s.count})`}`;
                return <span key={s.id}>{i > 0 && ', '}{s.link ? <Link to={s.link} className={linkClass}>{text}</Link> : text}</span>;
              })}
            </p>
          )}
        </>
      )}
      {q.actions.filter((x) => x.status !== 'dismissed').map((x) => (
        <section key={x.id} aria-label={`Suggested change: ${x.title}`} className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-4 text-sm">
          <p className="font-semibold">{x.title}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {Object.entries(x.input).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-[color:var(--text-muted)]">{label(k)}</dt>
                <dd className="whitespace-pre-wrap break-words">{shown(v)}</dd>
              </div>
            ))}
          </dl>
          {x.status === 'done' && <p className="text-emerald-600">Done</p>}
          {x.status === 'failed' && <p role="alert" className="text-rose-500">{x.result || 'This did not work'}</p>}
          {(x.status === 'pending' || x.status === 'failed') && (
            <div className="flex gap-2">
              <PrimaryButton disabled={busy} onClick={() => onDecide(x, 'confirm')}>{x.status === 'failed' ? 'Try again' : 'Confirm'}</PrimaryButton>
              <GhostButton disabled={busy} onClick={() => onDecide(x, 'dismiss')}>Dismiss</GhostButton>
            </div>
          )}
        </section>
      ))}
      {a && a.followUps.length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs">
          {a.followUps.map((f) => (
            <button key={f} type="button" disabled={busy} onClick={() => onAsk(f)} className="rounded-full border border-[color:var(--border-subtle)] px-3 py-1.5 text-left hover:border-[color:var(--accent)]/40 disabled:opacity-50">
              {f}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}
