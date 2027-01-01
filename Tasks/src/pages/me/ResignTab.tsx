import { useCallback, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { Field, GhostButton, PrimaryButton, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { useLoad } from '../../lib/useLoad';

/** AUT-181: resign from Me, withdraw before HR accepts, and answer the exit interview. */

export type Resignation = {
  _id: string;
  status: 'submitted' | 'accepted' | 'withdrawn' | 'retained';
  reason: string;
  comments?: string;
  submittedAt: string;
  requestedLastDay: string;
  noticePeriodDays: number;
  noticeLastDay: string;
  manager?: { decision: 'accept' | 'discuss' | 'retain'; note?: string } | null;
  /** With a resignation approval chain (AUT-325). */
  approval?: { status: 'pending' | 'approved' | 'rejected'; note?: string } | null;
  hr?: { lastWorkingDay: string; shortfallDays: number; shortfallAction: 'none' | 'recover' | 'waive'; shortfallAmount: number; note?: string } | null;
  exitInterview?: { opensOn?: string; submittedAt?: string | null; answers?: Array<{ question: string; answer: string }> } | null;
  employeeId?: { _id: string; name: string; employeeCode?: string; department?: string } | string;
};
type Mine = { resignation: Resignation | null; reasons: string[]; noticePeriodDays: number; defaultLastDay: string; exitInterviewQuestions: string[] };

const d = (s?: string | null) => (s ? new Date(s).toISOString().slice(0, 10) : '');
const MANAGER = { accept: 'Your manager accepted it.', discuss: 'Your manager would like to talk about it.', retain: 'You agreed with your manager to stay.' };

export function ResignTab() {
  // The time this page opened, for the exit interview check (kept out of render).
  const [now] = useState(() => Date.now());
  const { token } = useAuth();
  const [mine, setMine] = useState<Mine | null>(null);
  const [reason, setReason] = useState('');
  const [comments, setComments] = useState('');
  const [lastDay, setLastDay] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    const r = await api.get<Mine>('/me/hr/resignation', token);
    if (r.success && r.data) {
      setMine(r.data);
      setLastDay((v) => v || r.data!.defaultLastDay);
    } else setError(r.message ?? 'Could not load');
  }, [token]);
  useLoad(token ? `my-resignation|${token}` : null, () => load());

  async function send(path: string, body: unknown) {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await api.post(path, body, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'That did not work');
    setConfirming(false);
    await load();
  }

  if (!mine) return error ? <p className="text-sm text-rose-500">{error}</p> : null;
  const r = mine.resignation;
  const interviewOpen = r?.status === 'accepted' && r.exitInterview && !r.exitInterview.submittedAt && (!r.exitInterview.opensOn || new Date(r.exitInterview.opensOn).getTime() <= now + 86_400_000);

  return (
    <div className="max-w-2xl space-y-4">
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {!r ? (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-5 space-y-3">
          <h2 className="text-base font-medium">Resign</h2>
          <p className="text-sm text-[color:var(--text-muted)]">
            Your notice period is {mine.noticePeriodDays} days, so your last day would be {mine.defaultLastDay}. You can ask for another day; HR agrees the final one with you.
          </p>
          <Field label="Reason">
            <Select value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">Choose…</option>
              {mine.reasons.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
          </Field>
          <Field label="Last day you'd like">
            <TextInput type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
          </Field>
          <Field label="Comments (optional)">
            <TextArea rows={3} value={comments} onChange={(e) => setComments(e.target.value)} />
          </Field>
          {!confirming ? (
            <PrimaryButton disabled={!reason || !lastDay} onClick={() => setConfirming(true)}>
              Resign
            </PrimaryButton>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>Your manager and HR will be told. You can withdraw until HR accepts.</span>
              <PrimaryButton disabled={busy} onClick={() => send('/me/hr/resignation', { reason, comments, requestedLastDay: lastDay })}>
                Send resignation
              </PrimaryButton>
              <GhostButton onClick={() => setConfirming(false)}>Cancel</GhostButton>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-5 space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-medium">Your resignation</h2>
            <StatusPill label={r.status === 'submitted' ? 'Waiting for HR' : 'Accepted'} tone={r.status === 'submitted' ? 'amber' : 'green'} />
          </div>
          <p>
            Sent on {d(r.submittedAt)} · {r.reason} · you asked to leave on {d(r.requestedLastDay)}
          </p>
          {r.manager && <p className="text-[color:var(--text-muted)]">{MANAGER[r.manager.decision]}{r.manager.note ? ` "${r.manager.note}"` : ''}</p>}
          {r.hr && (
            <p>
              Your last working day is <strong>{d(r.hr.lastWorkingDay)}</strong>.
              {r.hr.shortfallDays > 0 &&
                (r.hr.shortfallAction === 'waive' ? ` The ${r.hr.shortfallDays} days of notice left are waived.` : ` ${r.hr.shortfallDays} days of notice left are recovered from your final pay.`)}
            </p>
          )}
          {r.status === 'submitted' && (
            <GhostButton disabled={busy} onClick={() => send('/me/hr/resignation/withdraw', {})}>
              Withdraw resignation
            </GhostButton>
          )}
        </div>
      )}
      {r?.status === 'accepted' && r.exitInterview?.submittedAt && <p className="text-sm text-[color:var(--text-muted)]">Thank you for your exit interview. Only HR reads it.</p>}
      {r?.status === 'accepted' && !r.exitInterview?.submittedAt && !interviewOpen && r.exitInterview?.opensOn && (
        <p className="text-sm text-[color:var(--text-muted)]">Your exit interview opens on {d(r.exitInterview.opensOn)}.</p>
      )}
      {interviewOpen && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-5 space-y-3">
          <h2 className="text-base font-medium">Exit interview</h2>
          <p className="text-sm text-[color:var(--text-muted)]">Only HR reads your answers. Answer as many as you like.</p>
          {mine.exitInterviewQuestions.map((q) => (
            <Field key={q} label={q}>
              <TextArea rows={2} value={answers[q] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [q]: e.target.value }))} />
            </Field>
          ))}
          <PrimaryButton disabled={busy || !Object.values(answers).some((x) => x.trim())} onClick={() => send('/me/hr/resignation/exit-interview', { answers: Object.entries(answers).map(([question, answer]) => ({ question, answer })) })}>
            Send exit interview
          </PrimaryButton>
        </div>
      )}
    </div>
  );
}

/** A manager's view of their direct reports' resignations. */
export function TeamResignations() {
  const { token } = useAuth();
  const [list, setList] = useState<Resignation[]>([]);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    if (!token) return;
    const r = await api.get<Resignation[]>('/me/hr/team/resignations', token);
    if (r.success) setList(r.data ?? []);
  }, [token]);
  useLoad(token ? `team-resignations|${token}` : null, () => load());
  async function respond(id: string, decision: 'accept' | 'discuss' | 'retain') {
    if (!token) return;
    const note = decision === 'accept' ? '' : prompt(decision === 'retain' ? 'What did you agree with them?' : 'What would you like to discuss?') ?? '';
    const r = await api.post(`/me/hr/team/resignations/${id}/respond`, { decision, note }, token);
    if (!r.success) setError(r.message ?? 'That did not work');
    await load();
  }
  if (!list.length) return null;
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] p-4 space-y-2">
      <h3 className="text-sm font-medium">Resignations</h3>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {list.map((r) => (
        <div key={r._id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>
            {typeof r.employeeId === 'object' ? r.employeeId.name : ''} · {r.reason} · asks to leave {d(r.requestedLastDay)}
            {r.manager ? ` · you chose ${r.manager.decision}` : ''}
          </span>
          {r.status === 'submitted' && !r.manager && (
            <span className="flex gap-2">
              <GhostButton onClick={() => respond(r._id, 'accept')}>Accept</GhostButton>
              <GhostButton onClick={() => respond(r._id, 'discuss')}>Discuss</GhostButton>
              <GhostButton onClick={() => respond(r._id, 'retain')}>Retained</GhostButton>
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
