import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { overtimeApi, type HrmsEmployee, type HrmsOvertime, type MyOvertime, type OvertimeDraft } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { PersonSelect, toPeople } from '../../components/people';
import { OVERTIME_TONE, compensationText, hoursText, minutesFrom, overtimeDay } from './overtimeFormat';

/**
 * Overtime (AUT-57): extra time worked, recorded against that day's attendance. People record their own from
 * Me → Attendance, managers decide in Me → My team, HR sees, records and decides everyone's on the Attendance page.
 * Approved overtime is paid by the next payroll run, or becomes comp-off when the person chose that.
 */

/** me: my own; team: a manager deciding; hr: HR deciding and cancelling; view: read only. */
type Who = 'me' | 'team' | 'hr' | 'view';
type Draft = { employeeId: string; workDate: string; hours: string; reason: string; compensation: 'pay' | 'comp_off' };
type Act = (o: HrmsOvertime, status: 'approved' | 'rejected' | 'cancelled') => void;

const blank = (): Draft => ({ employeeId: '', workDate: '', hours: '', reason: '', compensation: 'pay' });

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function overtimeTable(who: Who, list: HrmsOvertime[], act: Act, busy: string) {
  const button = (o: HrmsOvertime, status: 'approved' | 'rejected' | 'cancelled', label: string, cls: string) => (
    <button key={status} type="button" disabled={busy === o._id} onClick={() => act(o, status)} className={`text-xs hover:underline mr-3 last:mr-0 ${cls}`}>
      {label}
    </button>
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            {who !== 'me' && <th className="px-3 py-2 font-medium">Employee</th>}
            <th className="px-3 py-2 font-medium">Day</th>
            <th className="px-3 py-2 font-medium text-right">Time</th>
            <th className="px-3 py-2 font-medium">Reason</th>
            <th className="px-3 py-2 font-medium">Compensation</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {list.map((o) => (
            <tr key={o._id} className="border-b border-[color:var(--border-subtle)] last:border-0">
              {who !== 'me' && <td className="px-3 py-2">{nameOf(o.employeeId, 'Employee')}</td>}
              <td className="px-3 py-2 whitespace-nowrap">
                {overtimeDay(o.workDate)}
                {o.dayLabel && <span className="ml-1 text-xs text-[color:var(--text-muted)]">({o.dayLabel})</span>}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{hoursText(o.minutes)}</td>
              <td className="px-3 py-2 text-[color:var(--text-muted)] max-w-[280px]">{o.reason}</td>
              <td className="px-3 py-2 text-[color:var(--text-muted)] whitespace-nowrap">{compensationText(o)}</td>
              <td className="px-3 py-2">
                <StatusPill label={o.status} tone={OVERTIME_TONE[o.status]} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {o.status === 'pending' && (who === 'team' || who === 'hr') && [button(o, 'approved', 'Approve', 'text-emerald-600'), button(o, 'rejected', 'Reject', 'text-rose-500')]}
                {o.status === 'pending' && who === 'me' && button(o, 'cancelled', 'Cancel', 'text-rose-500')}
                {who === 'hr' && o.status === 'approved' && button(o, 'cancelled', 'Cancel', 'text-rose-500')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecordModal({
  draft,
  setDraft,
  error,
  busy,
  onSubmit,
  allowCompOff,
  maxMinutes,
  employees,
}: {
  draft: Draft;
  setDraft: (d: Draft | null) => void;
  error: string;
  busy: boolean;
  onSubmit: () => void;
  allowCompOff: boolean;
  maxMinutes?: number;
  employees?: HrmsEmployee[];
}) {
  const minutes = minutesFrom(draft.hours);
  return (
    <Modal
      title="Record overtime"
      onClose={() => setDraft(null)}
      footer={
        <>
          <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSubmit} disabled={busy}>
            {busy ? 'Sending…' : 'Send for approval'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      <p className="text-xs text-[color:var(--text-muted)]">
        For extra time on a day already worked. The day needs attendance marked{maxMinutes ? `; at most ${hoursText(maxMinutes)} a day` : ''}.
      </p>
      {employees && (
        <Field label="Employee">
          <PersonSelect value={draft.employeeId} onChange={(v) => setDraft({ ...draft, employeeId: v })} people={toPeople(employees.filter((e) => e.status !== 'terminated'))} placeholder="Search employee…" aria-label="Employee" />
        </Field>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Day worked">
          <TextInput type="date" aria-label="Day worked" value={draft.workDate} onChange={(e) => setDraft({ ...draft, workDate: e.target.value })} />
        </Field>
        <Field label="Extra time (hours, or h:mm)">
          <TextInput aria-label="Extra time" placeholder="e.g. 2.5 or 2:30" value={draft.hours} onChange={(e) => setDraft({ ...draft, hours: e.target.value })} />
        </Field>
      </div>
      {draft.hours && <p className="text-xs text-[color:var(--text-muted)]">{Number.isFinite(minutes) ? hoursText(minutes) : 'Enter hours like 2.5 or 2:30'}</p>}
      <Field label="What was it for?">
        <TextArea rows={2} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
      </Field>
      {allowCompOff && (
        <Field label="Compensation">
          <Select value={draft.compensation} onChange={(e) => setDraft({ ...draft, compensation: e.target.value as Draft['compensation'] })} aria-label="Compensation">
            <option value="pay">Overtime pay</option>
            <option value="comp_off">Comp-off instead (half a working day or more)</option>
          </Select>
        </Field>
      )}
    </Modal>
  );
}

const toPayload = (d: Draft): OvertimeDraft | string => {
  const minutes = minutesFrom(d.hours);
  if (!d.workDate) return 'Choose the day worked';
  if (!Number.isFinite(minutes) || minutes <= 0) return 'Enter the extra time, like 2.5 or 2:30';
  if (!d.reason.trim()) return 'Say what the overtime was for';
  return { employeeId: d.employeeId || undefined, workDate: d.workDate, minutes, reason: d.reason.trim(), compensation: d.compensation };
};

/** Me → Attendance: my overtime. */
export function MyOvertimeCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyOvertime | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await overtimeApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  const submit = async () => {
    if (!token || !draft) return;
    const payload = toPayload(draft);
    if (typeof payload === 'string') return setError(payload);
    setBusy('new');
    const r = await overtimeApi.recordMine(payload, token);
    setBusy('');
    if (!r.success) return setError(r.message ?? 'Could not record the overtime');
    setDraft(null);
    reload();
  };
  const act: Act = async (o) => {
    if (!token) return;
    setBusy(o._id);
    const r = await overtimeApi.cancelMine(o._id, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not cancel'));
    reload();
  };
  if (!data) return null;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Overtime</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            Paid at {data.settings.rate}× on working days and {data.settings.offDayRate}× on days off and holidays, once approved.
          </p>
        </div>
        <PrimaryButton
          onClick={() => {
            setError('');
            setDraft(blank());
          }}
        >
          Record overtime
        </PrimaryButton>
      </div>
      {!draft && <ErrorLine text={error} />}
      {data.claims.length === 0 ? <p className="text-sm text-[color:var(--text-muted)]">Worked late or on a day off? Record it here for approval.</p> : overtimeTable('me', data.claims, act, busy)}
      {draft && <RecordModal draft={draft} setDraft={setDraft} error={error} busy={busy === 'new'} onSubmit={submit} allowCompOff={data.settings.allowCompOff} maxMinutes={data.settings.maxMinutesPerDay} />}
    </div>
  );
}

/** Me → My team: overtime of the people who report to me. */
export function TeamOvertime({ list, reload }: { list: HrmsOvertime[]; reload: () => void }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const act: Act = async (o, status) => {
    if (!token || status === 'cancelled') return;
    setBusy(o._id);
    const r = await overtimeApi.decideForTeam(o._id, status, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not save the decision'));
    reload();
  };
  if (!list.length) return null;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <h2 className="text-sm font-semibold">Overtime</h2>
      <ErrorLine text={error} />
      {overtimeTable('team', list, act, busy)}
    </div>
  );
}

/** HR → Attendance: everyone's overtime HR can reach; HR can record it for someone, decide and cancel. */
export function HrOvertime({ employees, canManage }: { employees: HrmsEmployee[]; canManage: boolean }) {
  const { token } = useAuth();
  const [list, setList] = useState<HrmsOvertime[]>([]);
  const [status, setStatus] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token ? `${token}|${status}` : null, async (active) => {
    const r = await overtimeApi.list(token!, status ? { status } : undefined);
    if (active() && r.success && r.data) setList(r.data);
  });
  const submit = async () => {
    if (!token || !draft) return;
    if (!draft.employeeId) return setError('Choose an employee');
    const payload = toPayload(draft);
    if (typeof payload === 'string') return setError(payload);
    setBusy('new');
    const r = await overtimeApi.record(payload, token);
    setBusy('');
    if (!r.success) return setError(r.message ?? 'Could not record the overtime');
    setDraft(null);
    reload();
  };
  const act: Act = async (o, next) => {
    if (!token || (next === 'cancelled' && !window.confirm('Cancel this overtime? It is taken out of unpaid payroll drafts, and comp-off earned from it is removed.'))) return;
    setBusy(o._id);
    const r = await overtimeApi.decide(o._id, next, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not save the decision'));
    reload();
  };
  const pendingMinutes = list.filter((o) => o.status === 'pending').reduce((s, o) => s + o.minutes, 0);
  return (
    <section className="space-y-3" aria-label="Overtime">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Overtime</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            Approved overtime is paid by the next payroll run at the rates in payroll settings, or becomes comp-off.
            {pendingMinutes > 0 && ` ${hoursText(pendingMinutes)} waiting for approval.`}
          </p>
        </div>
        <div className="flex items-end gap-2">
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
              <option value="">All</option>
              {['pending', 'approved', 'paid', 'rejected', 'cancelled'].map((s) => (
                <option key={s} value={s}>
                  {s[0].toUpperCase() + s.slice(1)}
                </option>
              ))}
            </Select>
          </Field>
          {canManage && (
            <GhostButton
              onClick={() => {
                setError('');
                setDraft(blank());
              }}
            >
              + Record for someone
            </GhostButton>
          )}
        </div>
      </div>
      {!draft && <ErrorLine text={error} />}
      {list.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No overtime{status ? ` ${status}` : ''}.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">{overtimeTable(canManage ? 'hr' : 'view', list, act, busy)}</div>
      )}
      {draft && <RecordModal draft={draft} setDraft={setDraft} error={error} busy={busy === 'new'} onSubmit={submit} allowCompOff employees={employees} />}
    </section>
  );
}
