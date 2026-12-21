import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { hrAssistantApi, type HrQuestionRow } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea } from '../../components/moduleKit';
import { fmtDate } from '../../components/crudFormat';

const TONE = { open: 'amber', answered: 'green', closed: 'slate' } as const;

/** Questions people sent to HR from Me (AUT-116), often when the HR assistant could not answer. Within your HR reach. */
export function HrmsQuestions() {
  const { token } = useAuth();
  const [status, setStatus] = useState('open');
  const [rows, setRows] = useState<HrQuestionRow[]>([]);
  const [error, setError] = useState('');
  const [answering, setAnswering] = useState<HrQuestionRow | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const { loading, reload } = useLoad(token ? `${token}:${status}` : null, async (active) => {
    const r = await hrAssistantApi.list(token!, status === 'all' ? undefined : status);
    if (!active()) return;
    if (r.success && r.data) setRows(r.data);
    else setError(r.message ?? 'Could not load questions');
  });
  const decide = async (close: boolean) => {
    if (!token || !answering) return;
    setBusy(true);
    const r = await hrAssistantApi.answer(answering.id, close && !answer.trim() ? { close: true } : { answer, close }, token);
    setBusy(false);
    if (!r.success) return alert(r.message);
    setAnswering(null);
    reload();
  };
  return (
    <SectionPage title="Questions to HR" subtitle="What people asked from Me, often when the HR assistant could not answer from their records.">
      <div className="flex items-center gap-2">
        <Select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option>
          <option value="answered">Answered</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </Select>
        {loading && <span className="text-xs text-[color:var(--text-muted)]">Loading…</span>}
      </div>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] divide-y divide-[color:var(--border-subtle)]">
        {rows.length === 0 && !loading && <p className="p-4 text-sm text-[color:var(--text-muted)]">No questions here.</p>}
        {rows.map((q) => (
          <div key={q.id} className="p-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{q.employee?.name ?? 'Former employee'}</span>
              {q.employee?.department && <span className="text-xs text-[color:var(--text-muted)]">{q.employee.department}</span>}
              <span className="text-xs text-[color:var(--text-muted)]">{fmtDate(q.askedAt)}</span>
              {q.fromAssistant && <span className="text-[11px] text-[color:var(--text-muted)]">from the assistant</span>}
              <span className="ml-auto">
                <StatusPill label={q.status} tone={TONE[q.status]} />
              </span>
            </div>
            <p className="mt-1 whitespace-pre-wrap">{q.question}</p>
            {q.answer && (
              <p className="mt-2 rounded-lg bg-[color:var(--bg-muted)] px-3 py-2 text-xs">
                {q.answeredBy ? `${q.answeredBy}: ` : ''}
                {q.answer}
              </p>
            )}
            {q.status === 'open' && (
              <PrimaryButton
                className="mt-2"
                onClick={() => {
                  setAnswering(q);
                  setAnswer('');
                }}
              >
                Answer
              </PrimaryButton>
            )}
          </div>
        ))}
      </div>
      {answering && (
        <Modal
          title={`Answer ${answering.employee?.name ?? ''}`}
          onClose={() => setAnswering(null)}
          footer={
            <>
              <GhostButton disabled={busy} onClick={() => decide(true)}>
                Close without answer
              </GhostButton>
              <PrimaryButton disabled={busy || !answer.trim()} onClick={() => decide(false)}>
                Send answer
              </PrimaryButton>
            </>
          }
        >
          <p className="text-sm whitespace-pre-wrap">{answering.question}</p>
          <TextArea rows={5} value={answer} maxLength={5000} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer. They are told when you send it." />
        </Modal>
      )}
    </SectionPage>
  );
}
