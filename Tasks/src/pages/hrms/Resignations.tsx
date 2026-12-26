import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import type { Resignation } from '../me/ResignTab';

/** AUT-181: HR's resignations: accept with the last working day and notice shortfall, and read exit interviews. */

const d = (s?: string | null) => (s ? new Date(s).toISOString().slice(0, 10) : '');
const tones = { submitted: 'amber', accepted: 'green', withdrawn: 'slate', retained: 'blue' } as const;
const nameOf = (r: Resignation) => (typeof r.employeeId === 'object' ? r.employeeId.name : '');

/** Calendar days of notice not served if they leave on lastDay (the server works it out the same way). */
export function shortfallFor(r: Pick<Resignation, 'submittedAt' | 'noticePeriodDays'>, lastDay: string) {
  if (!lastDay) return 0;
  const served = Math.round((new Date(`${lastDay}T00:00:00Z`).getTime() - new Date(`${d(r.submittedAt)}T00:00:00Z`).getTime()) / 86_400_000);
  return Math.max(0, r.noticePeriodDays - served);
}

export function HrmsResignations() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.employee.update');
  const [status, setStatus] = useState('submitted');
  const [list, setList] = useState<Resignation[]>([]);
  const [accepting, setAccepting] = useState<Resignation | null>(null);
  const [viewing, setViewing] = useState<Resignation | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    const r = await api.get<Resignation[]>(`/hrms/resignations${status ? `?status=${status}` : ''}`, token);
    if (r.success) setList(r.data ?? []);
    else setError(r.message ?? 'Could not load');
  }, [token, status]);
  useEffect(() => {
    void load();
  }, [load]);

  async function open(r: Resignation) {
    if (!token || !canManage) return setViewing(r);
    const full = await api.get<Resignation>(`/hrms/resignations/${r._id}`, token);
    setViewing(full.success && full.data ? full.data : r);
  }

  if (!token) return null;
  return (
    <SectionPage
      title="Resignations"
      subtitle="People who resigned from Me. Accept with the agreed last day; offboarding starts and their sign-in closes after that day."
      toolbar={
        <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="submitted">Waiting for HR</option>
          <option value="accepted">Accepted</option>
          <option value="withdrawn">Withdrawn</option>
          <option value="retained">Retained</option>
          <option value="">All</option>
        </Select>
      }
    >
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {list.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">Nothing here.</p>
      ) : (
        <div className="divide-y divide-[color:var(--border-subtle)] rounded-xl border border-[color:var(--border-subtle)]">
          {list.map((r) => (
            <div key={r._id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
              <button type="button" className="text-left" onClick={() => open(r)}>
                <div className="font-medium">{nameOf(r)}</div>
                <div className="text-xs text-[color:var(--text-muted)]">
                  {r.reason} · sent {d(r.submittedAt)} · asks {d(r.requestedLastDay)} · notice {r.noticePeriodDays} days
                  {r.manager ? ` · manager: ${r.manager.decision}` : ' · manager has not responded'}
                </div>
              </button>
              <span className="flex items-center gap-2">
                <StatusPill label={r.status} tone={tones[r.status]} />
                {canManage && r.status === 'submitted' && <PrimaryButton onClick={() => setAccepting(r)}>Accept</PrimaryButton>}
              </span>
            </div>
          ))}
        </div>
      )}
      {accepting && <AcceptModal r={accepting} token={token} onClose={() => setAccepting(null)} onDone={() => (setAccepting(null), void load())} />}
      {viewing && (
        <Modal title={`Resignation: ${nameOf(viewing)}`} onClose={() => setViewing(null)} wide>
          <p className="text-sm">{viewing.reason}{viewing.comments ? ` · "${viewing.comments}"` : ''}</p>
          {viewing.hr && (
            <p className="text-sm">
              Last working day {d(viewing.hr.lastWorkingDay)}
              {viewing.hr.shortfallDays ? ` · ${viewing.hr.shortfallDays} days short, ${viewing.hr.shortfallAction === 'waive' ? 'waived' : `recovering ${viewing.hr.shortfallAmount}`}` : ''}
            </p>
          )}
          {viewing.exitInterview?.answers?.length ? (
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Exit interview</h3>
              {viewing.exitInterview.answers.filter((a) => a.answer).map((a) => (
                <div key={a.question} className="text-sm">
                  <div className="text-[color:var(--text-muted)]">{a.question}</div>
                  <div>{a.answer}</div>
                </div>
              ))}
            </div>
          ) : viewing.status === 'accepted' ? (
            <p className="text-sm text-[color:var(--text-muted)]">No exit interview yet{viewing.exitInterview?.opensOn ? `; it opens on ${d(viewing.exitInterview.opensOn)}` : ''}.</p>
          ) : null}
        </Modal>
      )}
    </SectionPage>
  );
}

function AcceptModal({ r, token, onClose, onDone }: { r: Resignation; token: string; onClose: () => void; onDone: () => void }) {
  const [lastDay, setLastDay] = useState(d(r.requestedLastDay));
  const [action, setAction] = useState<'recover' | 'waive'>('recover');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const short = shortfallFor(r, lastDay);
  async function accept() {
    setBusy(true);
    setError('');
    const res = await api.post(`/hrms/resignations/${r._id}/accept`, { lastWorkingDay: lastDay, shortfallAction: short ? action : undefined, note }, token);
    setBusy(false);
    if (!res.success) return setError(res.message ?? 'Could not accept');
    onDone();
  }
  return (
    <Modal
      title={`Accept ${nameOf(r)}'s resignation`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton disabled={busy || !lastDay} onClick={accept}>
            Accept
          </PrimaryButton>
        </>
      }
    >
      <Field label="Agreed last working day">
        <TextInput type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
      </Field>
      <p className="text-sm text-[color:var(--text-muted)]">
        Notice is {r.noticePeriodDays} days, to {d(r.noticeLastDay)}. {short ? `This leaves ${short} days unserved.` : 'Notice is served in full.'}
      </p>
      {short > 0 && (
        <Field label="Unserved notice">
          <Select value={action} onChange={(e) => setAction(e.target.value as 'recover' | 'waive')}>
            <option value="recover">Recover from the final pay</option>
            <option value="waive">Waive</option>
          </Select>
        </Field>
      )}
      <Field label="Note (optional)">
        <TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {error && <p className="text-sm text-rose-500">{error}</p>}
    </Modal>
  );
}
