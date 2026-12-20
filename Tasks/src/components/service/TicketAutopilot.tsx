import { useState } from 'react';
import { autopilotApi, type TicketAutopilotView, type TicketTriage, type TriageSuggestion } from '../../lib/api';
import { useAiFeature } from '../ai/aiStatus';
import { StatusPill } from '../moduleKit';
import { ArticleDraftCard } from './ArticleDraftCard';

const FIELD = { priority: 'Priority', queue: 'Queue', project: 'Project', level: 'Support level' };
const KIND = { how_to: 'How-to question', defect: 'Likely a defect', change: 'Asks for a change', other: 'Other' };
const MOOD: Record<TicketTriage['sentiment'], { label: string; tone: 'slate' | 'amber' | 'red' }> = { calm: { label: 'Calm', tone: 'slate' }, worried: { label: 'Worried', tone: 'amber' }, angry: { label: 'Angry', tone: 'red' } };
const STATE: Record<Exclude<TriageSuggestion['state'], 'open'>, string> = { auto: 'set automatically', accepted: 'accepted', changed: 'changed by someone', dismissed: 'dismissed' };
const link = 'text-xs text-[color:var(--accent)] hover:underline disabled:opacity-50';

/** On a ticket (AUT-112): triage, the answer the customer already saw, and a help article once it is resolved. */
export function TicketAutopilot({ ticketId, view, token, done, canUpdate, onView, onTicketChanged, onRaiseDefect, onMerge }: {
  ticketId: string;
  view: TicketAutopilotView;
  token: string;
  /** Resolved or closed. */
  done: boolean;
  canUpdate: boolean;
  onView: (v: TicketAutopilotView) => void;
  onTicketChanged: () => void;
  /** Opens the filled-in defect form; absent when the ticket has an issue already. */
  onRaiseDefect?: () => void;
  onMerge: (intoId: string) => void;
}) {
  const triageOn = useAiFeature(token, 'support_triage');
  const draftOn = useAiFeature(token, 'kb_draft');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { triage, article, seenAnswer } = view;

  const run = async (work: () => Promise<{ success: boolean; message?: string; data?: TicketAutopilotView }>, changesTicket = false) => {
    setBusy(true);
    setError('');
    const r = await work();
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'That did not work. Try again.');
    onView(r.data);
    if (changesTicket) onTicketChanged();
  };
  const decide = (s: TriageSuggestion, accept: boolean) => void run(() => autopilotApi.decide(ticketId, s.field, accept, token), accept);

  const canRun = canUpdate && triageOn && !done;
  const ready = triage?.status === 'done';
  return (
    <div className="mt-4 space-y-3">
      {seenAnswer && (
        <details className="rounded-xl border border-[color:var(--border-subtle)] p-3 text-sm">
          <summary className="cursor-pointer text-xs font-semibold">The customer already saw an answer that did not help</summary>
          <p className="mt-2 whitespace-pre-wrap text-[13px]">{seenAnswer.answer}</p>
          <p className="mt-1 text-xs text-[color:var(--text-muted)]">From: {seenAnswer.sources.map((s) => s.title).join(', ')}</p>
        </details>
      )}

      {(triage || canRun) && (
        <section aria-label="Triage" className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">Triage</h3>
            {ready && <StatusPill label={KIND[triage.kind]} tone={triage.kind === 'defect' ? 'red' : 'blue'} />}
            {ready && <StatusPill label={MOOD[triage.sentiment].label} tone={MOOD[triage.sentiment].tone} />}
            {canRun && triage?.status !== 'running' && (
              <button type="button" className={`ml-auto ${link}`} disabled={busy} onClick={() => void run(() => autopilotApi.triage(ticketId, token))}>{busy ? 'Working…' : triage ? 'Run again' : 'Suggest with AI'}</button>
            )}
          </div>
          {triage?.status === 'running' && <p className="text-xs text-[color:var(--text-muted)]">Reading the ticket…</p>}
          {triage?.status === 'failed' && <p className="text-xs text-[color:var(--text-muted)]">Triage did not work: {triage.error}</p>}
          {ready && triage.suggestions.length === 0 && <p className="text-xs text-[color:var(--text-muted)]">Priority, queue and level look right as they are.</p>}
          {ready && (
            <ul className="space-y-2">
              {triage.suggestions.map((s) => (
                <li key={s.field} className="text-[13px]">
                  <div className="flex flex-wrap items-baseline gap-x-3">
                    <span>{FIELD[s.field]}: <strong>{s.label}</strong></span>
                    {s.state !== 'open' ? (
                      <span className="text-xs text-[color:var(--text-muted)]">{STATE[s.state]}</span>
                    ) : canUpdate && !done ? (
                      <span className="flex gap-3">
                        <button type="button" className={link} disabled={busy} aria-label={`Accept ${FIELD[s.field]}`} onClick={() => decide(s, true)}>Accept</button>
                        <button type="button" className={link} disabled={busy} aria-label={`Dismiss ${FIELD[s.field]}`} onClick={() => decide(s, false)}>Dismiss</button>
                      </span>
                    ) : null}
                  </div>
                  {s.why && <p className="text-xs text-[color:var(--text-muted)]">{s.why}</p>}
                </li>
              ))}
            </ul>
          )}
          {ready && triage.defect && onRaiseDefect && canUpdate && !done && <button type="button" className={link} onClick={onRaiseDefect}>Raise the defect with a filled-in form</button>}
          {ready && triage.duplicates.length > 0 && (
            <div className="space-y-1 border-t border-[color:var(--border-subtle)] pt-2">
              <p className="text-xs font-semibold">Same problem as</p>
              {triage.duplicates.map((d) => (
                <div key={d.id} className="text-[13px]">
                  <a href={`/service/tickets?ticket=${d.id}`} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">{d.subject}</a>{' '}
                  <span className="text-xs text-[color:var(--text-muted)]">{d.status.replace('_', ' ')}{d.sameCustomer ? '' : ' · another customer'}</span>
                  {d.sameCustomer && canUpdate && !done && <button type="button" className={`ml-3 ${link}`} onClick={() => onMerge(d.id)}>Merge into it</button>}
                  {d.why && <p className="text-xs text-[color:var(--text-muted)]">{d.why}</p>}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {article?.status === 'waiting' && <ArticleDraftCard key={`${article.id}-${article.title}`} draft={article} token={token} onDone={() => void run(() => autopilotApi.ticket(ticketId, token))} />}
      {article?.status === 'published' && <p className="text-xs text-[color:var(--text-muted)]">A help article was published from this ticket.</p>}
      {article?.status === 'running' && <p className="text-xs text-[color:var(--text-muted)]">Writing a help article…</p>}
      {(article?.status === 'skipped' || article?.status === 'failed') && <p className="text-xs text-[color:var(--text-muted)]">No help article was written: {article.note ?? (article.similar ? `“${article.similar}” already covers it` : 'nothing new')}.</p>}
      {done && draftOn && view.canWriteArticles && !['running', 'waiting', 'published'].includes(article?.status ?? '') && (
        <button type="button" className={link} disabled={busy} onClick={() => void run(() => autopilotApi.draftArticle(ticketId, token))}>{busy ? 'Writing…' : 'Draft a help article from this ticket'}</button>
      )}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
    </div>
  );
}
