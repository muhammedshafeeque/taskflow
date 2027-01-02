import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { attendanceRequestsApi, type AttendanceRequest, type AttendanceRequestDraft, type MyAttendanceRequests } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { REQUEST_TONE, datesText, draftProblem, requestText } from './attendanceRequestFormat';

/**
 * Attendance corrections for past days and work from home ahead (AUT-183). People ask in Me → Attendance, their
 * manager decides in Me → My team, then HR when the workspace asks for it or the month's payroll is closed.
 */

type Draft = { kind: 'correction' | 'wfh'; date: string; from: string; to: string; status: string; inTime: string; outTime: string; reason: string; file: File | null };
const blank = (kind: Draft['kind'], date = ''): Draft => ({ kind, date, from: '', to: '', status: 'present', inTime: '', outTime: '', reason: '', file: null });

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function RequestTable({ list, who, act, busy, token }: { list: AttendanceRequest[]; who: 'me' | 'team' | 'hr' | 'view'; act: (r: AttendanceRequest, s: 'approved' | 'rejected' | 'cancelled') => void; busy: string; token: string }) {
  const button = (r: AttendanceRequest, s: 'approved' | 'rejected' | 'cancelled', label: string, cls: string) => (
    <button key={s} type="button" disabled={busy === r._id} onClick={() => act(r, s)} className={`text-xs hover:underline mr-3 last:mr-0 ${cls}`}>
      {label}
    </button>
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            {who !== 'me' && <th className="px-3 py-2 font-medium">Employee</th>}
            <th className="px-3 py-2 font-medium">Asked for</th>
            <th className="px-3 py-2 font-medium">Days</th>
            <th className="px-3 py-2 font-medium">Reason</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {list.map((r) => (
            <tr key={r._id} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
              {who !== 'me' && <td className="px-3 py-2">{nameOf(r.employeeId, 'Employee')}</td>}
              <td className="px-3 py-2">{requestText(r)}</td>
              <td className="px-3 py-2 whitespace-nowrap">{datesText(r.dates)}</td>
              <td className="px-3 py-2 text-[color:var(--text-muted)] max-w-[260px]">
                {r.reason}
                {r.attachment && (
                  <button type="button" className="block text-xs text-[color:var(--accent)] hover:underline" onClick={() => void attendanceRequestsApi.openFile(r._id, who === 'hr', token)}>
                    {r.attachment.originalName ?? 'Attachment'}
                  </button>
                )}
                {r.closedMonths.length > 0 && <span className="block text-xs text-amber-600">Closed payroll month: settled in the next run</span>}
              </td>
              <td className="px-3 py-2">
                <StatusPill label={r.state === 'pending' && r.stage === 'hr' ? 'waiting for HR' : r.state} tone={REQUEST_TONE[r.state]} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {r.state === 'pending' && who === 'me' && button(r, 'cancelled', 'Cancel', 'text-rose-500')}
                {r.state === 'pending' && (who === 'hr' || (who === 'team' && r.stage === 'manager')) && [button(r, 'approved', 'Approve', 'text-emerald-600'), button(r, 'rejected', 'Reject', 'text-rose-500')]}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Me → Attendance: ask for a correction or work from home; `askFor` opens a correction for that day. */
export function MyAttendanceRequestsCard({ askFor, openKind }: { askFor?: string | null; openKind?: Draft['kind'] | null }) {
  const { token } = useAuth();
  const [data, setData] = useState<MyAttendanceRequests | null>(null);
  // Remounted (by key) when a day's "Request correction" is pressed, so the form opens for that day; a link from
  // search (AUT-406) opens an empty correction or work-from-home form.
  const [draft, setDraft] = useState<Draft | null>(() => (askFor ? blank('correction', askFor) : openKind ? blank(openKind) : null));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await attendanceRequestsApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!data || !token) return null;
  const submit = async () => {
    if (!draft) return;
    const problem = draftProblem(draft);
    if (problem) return setError(problem);
    setBusy('new');
    const body: AttendanceRequestDraft =
      draft.kind === 'correction'
        ? { kind: 'correction', date: draft.date, status: draft.status, inTime: draft.inTime || undefined, outTime: draft.outTime || undefined, reason: draft.reason.trim() }
        : { kind: 'wfh', from: draft.from, to: draft.to || draft.from, reason: draft.reason.trim() };
    const r = await attendanceRequestsApi.create(body, draft.file, token);
    setBusy('');
    if (!r.success) return setError(r.message ?? 'Could not send the request');
    setDraft(null);
    reload();
  };
  const act = async (r: AttendanceRequest) => {
    setBusy(r._id);
    const res = await attendanceRequestsApi.cancel(r._id, token);
    setBusy('');
    setError(res.success ? '' : (res.message ?? 'Could not cancel'));
    reload();
  };
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Corrections and work from home</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            Correct a day up to {data.rules.correctionWindowDays} days back, or ask to work from home ahead{data.rules.wfhDaysPerMonth !== null ? ` (up to ${data.rules.wfhDaysPerMonth} days a month)` : ''}. Your manager approves it.
          </p>
        </div>
        <div className="flex gap-2">
          <GhostButton onClick={() => (setError(''), setDraft(blank('correction')))}>Request correction</GhostButton>
          <PrimaryButton onClick={() => (setError(''), setDraft(blank('wfh')))}>Work from home</PrimaryButton>
        </div>
      </div>
      {!draft && <ErrorLine text={error} />}
      {data.requests.length > 0 && <RequestTable list={data.requests} who="me" act={act} busy={busy} token={token} />}
      {draft && (
        <Modal
          title={draft.kind === 'wfh' ? 'Work from home' : 'Request a correction'}
          onClose={() => setDraft(null)}
          footer={
            <>
              <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={submit} disabled={busy === 'new'}>
                {busy === 'new' ? 'Sending…' : 'Send for approval'}
              </PrimaryButton>
            </>
          }
        >
          <ErrorLine text={error} />
          {draft.kind === 'correction' ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Day">
                  <TextInput type="date" aria-label="Day" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
                </Field>
                <Field label="It should say">
                  <Select aria-label="It should say" value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
                    <option value="present">Present</option>
                    <option value="remote">Remote</option>
                    <option value="half_day">Half day</option>
                  </Select>
                </Field>
                <Field label="In (optional)">
                  <TextInput type="time" aria-label="In" value={draft.inTime} onChange={(e) => setDraft({ ...draft, inTime: e.target.value })} />
                </Field>
                <Field label="Out (optional)">
                  <TextInput type="time" aria-label="Out" value={draft.outTime} onChange={(e) => setDraft({ ...draft, outTime: e.target.value })} />
                </Field>
              </div>
            </>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Field label="From">
                <TextInput type="date" aria-label="From" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
              </Field>
              <Field label="To (optional)">
                <TextInput type="date" aria-label="To" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
              </Field>
            </div>
          )}
          <Field label="Why">
            <TextArea rows={2} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
          </Field>
          {draft.kind === 'correction' && (
            <Field label="Attachment (optional)">
              <input type="file" aria-label="Attachment" className="text-sm" onChange={(e) => setDraft({ ...draft, file: e.target.files?.[0] ?? null })} />
            </Field>
          )}
        </Modal>
      )}
    </div>
  );
}

/** Me → My team: corrections and work from home waiting for me. */
export function TeamAttendanceRequests({ list, reload }: { list: AttendanceRequest[]; reload: () => void }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  if (!list.length || !token) return null;
  const act = async (r: AttendanceRequest, status: 'approved' | 'rejected' | 'cancelled') => {
    if (status === 'cancelled') return;
    setBusy(r._id);
    const res = await attendanceRequestsApi.decideForTeam(r._id, status, token);
    setBusy('');
    setError(res.success ? '' : (res.message ?? 'Could not save the decision'));
    reload();
  };
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <h2 className="text-sm font-semibold">Attendance corrections and work from home</h2>
      <ErrorLine text={error} />
      <RequestTable list={list} who="team" act={act} busy={busy} token={token} />
    </div>
  );
}

/** HR → Attendance → Requests: everyone's, within reach. */
export function HrAttendanceRequests({ canManage }: { canManage: boolean }) {
  const { token } = useAuth();
  const [list, setList] = useState<AttendanceRequest[]>([]);
  const [state, setState] = useState('pending');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { reload } = useLoad(token ? `${token}|${state}` : null, async (active) => {
    const r = await attendanceRequestsApi.list(token!, state || undefined);
    if (active() && r.success && r.data) setList(r.data);
  });
  const act = async (r: AttendanceRequest, status: 'approved' | 'rejected' | 'cancelled') => {
    if (!token || status === 'cancelled' || !canManage) return;
    setBusy(r._id);
    const res = await attendanceRequestsApi.decide(r._id, status, token);
    setBusy('');
    setError(res.success ? '' : (res.message ?? 'Could not save the decision'));
    reload();
  };
  return (
    <section className="space-y-3" aria-label="Attendance requests">
      <div className="flex items-end justify-between gap-2">
        <p className="text-xs text-[color:var(--text-muted)]">Corrections and work from home asked for in Me. Approving one changes those days and keeps what they said before.</p>
        <Field label="Status">
          <Select value={state} onChange={(e) => setState(e.target.value)} aria-label="Status">
            <option value="">All</option>
            {['pending', 'approved', 'rejected', 'cancelled'].map((s) => (
              <option key={s} value={s}>
                {s[0].toUpperCase() + s.slice(1)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <ErrorLine text={error} />
      {list.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No requests{state ? ` ${state}` : ''}.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">{token && <RequestTable list={list} who={canManage ? 'hr' : 'view'} act={act} busy={busy} token={token} />}</div>
      )}
    </section>
  );
}
