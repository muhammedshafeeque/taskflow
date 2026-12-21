import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { hrAssistantApi, type AssistantDraft, type AssistantTurn, type HrQuestionRow } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { GhostButton, PrimaryButton, StatusPill, TextArea } from '../../components/moduleKit';
import { fmtDate } from '../../components/crudFormat';
import { ExpenseClaimModal, LeaveRequestModal } from './MeForms';
import { ASSISTANT_STARTERS, answerParts, draftTitle } from './assistantFormat';

const panel = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4';

/**
 * The HR assistant in Me (AUT-116): ask about your own leave, pay, shifts, policies, probation and trainings.
 * It answers from your records with where each fact comes from, and fills in forms you check and send.
 */
export function HrAssistant() {
  const { token } = useAuth();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [turns, setTurns] = useState<AssistantTurn[]>([]);
  const [questions, setQuestions] = useState<HrQuestionRow[]>([]);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState('');
  /** Drafts sent or dropped in this visit, by turn and draft id. */
  const [handled, setHandled] = useState<Record<string, 'sent' | 'dropped'>>({});
  const [open, setOpen] = useState<{ turnId: string; draft: AssistantDraft } | null>(null);
  const [hrText, setHrText] = useState<Record<string, string>>({});

  const { reload } = useLoad(token ?? null, async (active) => {
    const [a, q] = await Promise.all([hrAssistantApi.get(token!), hrAssistantApi.myQuestions(token!)]);
    if (!active()) return;
    if (a.success && a.data) {
      setEnabled(a.data.enabled);
      setTurns(a.data.turns);
    } else setError(a.message ?? 'Could not open the assistant');
    if (q.success && q.data) setQuestions(q.data);
  });

  const ask = async (text: string) => {
    const q = text.trim();
    if (!token || !q || asking) return;
    setAsking(q);
    setError('');
    setQuestion('');
    const r = await hrAssistantApi.ask(q, token);
    setAsking(null);
    if (r.success && r.data) setTurns((t) => [...t, r.data!]);
    else {
      setError(r.message ?? 'Could not answer that');
      setQuestion(q);
    }
  };
  const clear = async () => {
    if (!token || !confirm('Clear this conversation?')) return;
    await hrAssistantApi.clear(token);
    setTurns([]);
  };
  const mark = async (turnId: string, draftId: string, used: boolean) => {
    setHandled((h) => ({ ...h, [`${turnId}:${draftId}`]: used ? 'sent' : 'dropped' }));
    setOpen(null);
    if (token) await hrAssistantApi.outcome(turnId, used, token);
  };
  const sendToHr = async (turnId: string | null, draftId: string | null, text: string) => {
    if (!token || !text.trim()) return;
    const r = await hrAssistantApi.sendQuestion(text.trim(), Boolean(turnId), token);
    if (!r.success) return alert(r.message);
    if (turnId && draftId) await mark(turnId, draftId, true);
    reload();
  };

  if (enabled === null) return error ? <p className="text-sm text-rose-500">{error}</p> : <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;

  const renderDraft = (turn: AssistantTurn, d: AssistantDraft) => {
    const key = `${turn.id}:${d.id}`;
    const done = handled[key];
    return (
      <div key={d.id} className="mt-3 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-3 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">{draftTitle(d)}</span>
          {done ? <StatusPill label={done === 'sent' ? 'Sent' : 'Not sent'} tone={done === 'sent' ? 'green' : 'slate'} /> : <span className="text-[11px] text-[color:var(--text-muted)]">Not sent yet</span>}
        </div>
        {d.kind === 'leave' && d.warning && <p className="mt-1 text-xs text-amber-600">{d.warning}</p>}
        {d.kind === 'hr_question' && !done && (
          <TextArea className="mt-2" rows={3} value={hrText[key] ?? d.question} onChange={(e) => setHrText({ ...hrText, [key]: e.target.value })} />
        )}
        {!done && (
          <div className="mt-2 flex gap-2">
            {d.kind === 'hr_question' ? (
              <PrimaryButton onClick={() => sendToHr(turn.id, d.id, hrText[key] ?? d.question)}>Send to HR</PrimaryButton>
            ) : (
              <PrimaryButton onClick={() => setOpen({ turnId: turn.id, draft: d })}>Check and send</PrimaryButton>
            )}
            <GhostButton onClick={() => mark(turn.id, d.id, false)}>Not now</GhostButton>
          </div>
        )}
      </div>
    );
  };

  const renderTurn = (t: AssistantTurn) => {
    const askHr = t.unsure && !t.drafts.some((d) => d.kind === 'hr_question');
    const key = `${t.id}:ask`;
    return (
      <div key={t.id} className="space-y-2">
        <div className="ml-auto w-fit max-w-[80%] rounded-2xl bg-[color:var(--accent)]/10 px-4 py-2 text-sm">{t.question}</div>
        <div className={panel}>
          <p className="text-sm leading-relaxed whitespace-pre-wrap">
            {answerParts(t.answer, t.sources).map((p, i) =>
              'text' in p ? (
                <span key={i}>{p.text}</span>
              ) : p.source.link ? (
                <Link key={i} to={p.source.link} className="mx-0.5 rounded bg-[color:var(--bg-muted)] px-1.5 py-0.5 text-[11px] text-[color:var(--accent)] hover:underline">
                  {p.source.label}
                </Link>
              ) : (
                <span key={i} className="mx-0.5 rounded bg-[color:var(--bg-muted)] px-1.5 py-0.5 text-[11px]">{p.source.label}</span>
              )
            )}
          </p>
          {t.drafts.map((d) => renderDraft(t, d))}
          {askHr && !handled[key] && (
            <div className="mt-3 text-sm">
              <p className="text-xs text-[color:var(--text-muted)]">Your records don't answer this. You can ask HR:</p>
              <TextArea className="mt-1" rows={2} value={hrText[key] ?? t.question} onChange={(e) => setHrText({ ...hrText, [key]: e.target.value })} />
              <PrimaryButton
                className="mt-2"
                onClick={async () => {
                  await sendToHr(null, null, hrText[key] ?? t.question);
                  setHandled((h) => ({ ...h, [key]: 'sent' }));
                }}
              >
                Send to HR
              </PrimaryButton>
            </div>
          )}
          <details className="mt-2 text-[11px] text-[color:var(--text-muted)]">
            <summary className="cursor-pointer">Answered by AI from your own records. It can be wrong. How?</summary>
            <p className="mt-1">Looked at: {t.steps.length ? t.steps.join(', ') : 'nothing'}. Pay amounts and leave reasons are never sent to the AI; you see your own figures here.</p>
          </details>
        </div>
      </div>
    );
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <div className="space-y-4">
        {!enabled ? (
          <div className={panel}>
            <p className="text-sm text-[color:var(--text-muted)]">The HR assistant is off in this workspace, or your role cannot use AI. You can still send a question to HR on the right.</p>
          </div>
        ) : (
          <>
            {turns.length === 0 && !asking && (
              <div className={panel}>
                <h2 className="text-sm font-semibold">Ask about your leave, pay, shifts, policies, probation or trainings</h2>
                <p className="mt-1 text-xs text-[color:var(--text-muted)]">Answers come from your own records and the policies you accepted. It never answers about anyone else, and nothing is sent until you send it.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {ASSISTANT_STARTERS.map((s) => (
                    <button key={s} type="button" onClick={() => ask(s)} className="rounded-full border border-[color:var(--border-subtle)] px-3 py-1 text-xs hover:border-[color:var(--accent)]">
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {turns.map(renderTurn)}
            {asking && (
              <div className="space-y-2">
                <div className="ml-auto w-fit max-w-[80%] rounded-2xl bg-[color:var(--accent)]/10 px-4 py-2 text-sm">{asking}</div>
                <div className={`${panel} text-sm text-[color:var(--text-muted)]`}>Looking at your records…</div>
              </div>
            )}
            {error && <p className="text-sm text-rose-500">{error}</p>}
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void ask(question);
              }}
            >
              <input
                className="flex-1 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm"
                placeholder="Ask about your leave, pay, policies…"
                maxLength={1000}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                disabled={Boolean(asking)}
              />
              <PrimaryButton type="submit" disabled={!question.trim() || Boolean(asking)}>
                Ask
              </PrimaryButton>
              {turns.length > 0 && <GhostButton type="button" onClick={clear}>Clear</GhostButton>}
            </form>
          </>
        )}
      </div>
      <div className={`${panel} h-fit space-y-3`}>
        <h2 className="text-sm font-semibold">My questions to HR</h2>
        {!enabled && (
          <div>
            <TextArea rows={3} placeholder="Write your question" value={hrText.own ?? ''} onChange={(e) => setHrText({ ...hrText, own: e.target.value })} />
            <PrimaryButton
              className="mt-2"
              disabled={!(hrText.own ?? '').trim()}
              onClick={async () => {
                await sendToHr(null, null, hrText.own ?? '');
                setHrText({ ...hrText, own: '' });
              }}
            >
              Send to HR
            </PrimaryButton>
          </div>
        )}
        {questions.length === 0 && <p className="text-xs text-[color:var(--text-muted)]">None yet.</p>}
        {questions.map((q) => (
          <div key={q.id} className="border-t border-[color:var(--border-subtle)] pt-2 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[color:var(--text-muted)]">{fmtDate(q.askedAt)}</span>
              <StatusPill label={q.status} tone={q.status === 'answered' ? 'green' : q.status === 'open' ? 'amber' : 'slate'} />
            </div>
            <p className="mt-1">{q.question}</p>
            {q.answer && <p className="mt-1 rounded-lg bg-[color:var(--bg-muted)] px-2 py-1 text-xs">HR: {q.answer}</p>}
          </div>
        ))}
      </div>
      {open?.draft.kind === 'leave' && (
        <LeaveRequestModal
          initial={{ leaveTypeId: open.draft.leaveTypeId, startDate: open.draft.startDate, endDate: open.draft.endDate, halfDay: open.draft.halfDay, reason: open.draft.reason }}
          onClose={() => setOpen(null)}
          onSent={() => mark(open.turnId, open.draft.id, true)}
        />
      )}
      {open?.draft.kind === 'expense' && (
        <ExpenseClaimModal
          initial={{ category: open.draft.category, description: open.draft.description, amount: open.draft.amount ?? '', currency: open.draft.currency, expenseDate: open.draft.expenseDate, receiptUrls: [] }}
          onClose={() => setOpen(null)}
          onSent={() => mark(open.turnId, open.draft.id, true)}
        />
      )}
    </div>
  );
}
