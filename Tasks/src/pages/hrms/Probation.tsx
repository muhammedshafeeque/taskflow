import { useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { probationApi, type ProbationAction, type ProbationRow } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { ACTION_TITLE, STATE_LABEL, STATE_TONE, dayFromToday, daysText, suggestedExtension } from './probationFormat';

/**
 * Probation (AUT-61): who is on it and until when, overdue first. The manager or HR confirms it (a job change, so
 * it is approved like one and shows in the person's history), extends it with a new date and a reason, or ends the
 * employment.
 */

const muted = 'text-xs text-[color:var(--text-muted)]';

/** Confirm, extend or end one person's probation, as their manager (`asManager`) or as HR. */
export function ProbationActionModal({ row, action, asManager, onDone, onClose }: {
  row: ProbationRow;
  action: ProbationAction;
  asManager: boolean;
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const { token } = useAuth();
  const [effectiveDate, setEffectiveDate] = useState(() => dayFromToday());
  const [until, setUntil] = useState(() => suggestedExtension(row.probationEndDate));
  const [exitDate, setExitDate] = useState(() => dayFromToday());
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!token) return;
    if (action !== 'confirm' && !text.trim()) return setError(action === 'extend' ? 'Say why the probation is extended' : 'Say why the employment ends');
    if (action === 'end' && !window.confirm(`End ${row.name}'s employment? Their last day is ${exitDate} and their sign-in closes then.`)) return;
    setBusy(true);
    const body = action === 'confirm' ? { effectiveDate, note: text } : action === 'extend' ? { until, reason: text } : { exitDate, reason: text };
    const r = await (asManager ? probationApi.actAsManager : probationApi.act)(row.employeeId, action, body, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    if (action === 'confirm') {
      const status = (r.data as { status?: string } | undefined)?.status;
      onDone(status === 'applied' ? `${row.name} is confirmed.` : status === 'scheduled' ? `${row.name} is confirmed from ${effectiveDate}.` : `Confirmation for ${row.name} sent for approval.`);
    } else onDone(action === 'extend' ? `${row.name}'s probation now ends ${until}.` : `${row.name}'s employment ends ${exitDate}.`);
  };
  return (
    <Modal
      title={`${ACTION_TITLE[action]} · ${row.name}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={submit} disabled={busy} className={action === 'end' ? '!bg-rose-600' : ''}>
            {busy ? 'Saving…' : ACTION_TITLE[action]}
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <p className={muted}>
        Probation {row.probationEndDate ? `ends ${row.probationEndDate.slice(0, 10)} (${daysText(row.daysLeft)})` : 'has no end date'}
        {row.extensions.length > 0 ? ` · extended ${row.extensions.length}×` : ''}.
      </p>
      {action === 'confirm' && (
        <>
          <p className={muted}>
            Confirming is a job change: their status becomes Active from the day you choose, and it shows in their history. If HR settings need a
            second approver, it waits for one.
          </p>
          <Field label="Confirmed from">
            <TextInput type="date" value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} />
          </Field>
          <Field label="Note (optional)">
            <TextArea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Met every goal set at joining" />
          </Field>
        </>
      )}
      {action === 'extend' && (
        <>
          <Field label="New end date">
            <TextInput type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
          </Field>
          <Field label="Why">
            <TextArea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="What still needs to happen before confirming" />
          </Field>
        </>
      )}
      {action === 'end' && (
        <>
          <p className={muted}>They leave on their last day: their sign-in closes then, and HR runs the exit (handover, final pay).</p>
          <Field label="Last day">
            <TextInput type="date" value={exitDate} min={dayFromToday()} onChange={(e) => setExitDate(e.target.value)} />
          </Field>
          <Field label="Why">
            <TextArea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Recorded on their record and in the audit log" />
          </Field>
        </>
      )}
    </Modal>
  );
}

/** One person's probation as a row, with what can be done about it. */
export function ProbationRowView({ row, canConfirm, canEnd, onAct }: { row: ProbationRow; canConfirm: boolean; canEnd: boolean; onAct: (action: ProbationAction) => void }) {
  return (
    <tr className="border-t border-[color:var(--border-subtle)]">
      <td className="px-4 py-2.5">
        <p className="font-medium">{row.name}</p>
        <p className="text-[11px] text-[color:var(--text-muted)]">
          {row.employeeCode}
          {row.designation ? ` · ${row.designation}` : ''}
          {row.department ? ` · ${row.department}` : ''}
        </p>
      </td>
      <td className="px-4 py-2.5 text-xs">{row.manager?.name ?? '—'}</td>
      <td className="px-4 py-2.5 text-xs tabular-nums">{row.joinedDate.slice(0, 10)}</td>
      <td className="px-4 py-2.5">
        <p className="text-xs tabular-nums">{row.probationEndDate ? row.probationEndDate.slice(0, 10) : '—'}</p>
        <p className="text-[11px] text-[color:var(--text-muted)]">
          {daysText(row.daysLeft)}
          {row.extensions.length > 0 && ` · extended ${row.extensions.length}×`}
        </p>
      </td>
      <td className="px-4 py-2.5">
        {row.confirmation ? (
          <StatusPill label={row.confirmation.status === 'pending' ? 'confirmation waiting' : `confirmed from ${row.confirmation.effectiveDate.slice(0, 10)}`} tone="green" />
        ) : (
          <StatusPill label={STATE_LABEL[row.state]} tone={STATE_TONE[row.state]} />
        )}
      </td>
      <td className="px-4 py-2.5 text-right whitespace-nowrap text-xs">
        {!row.confirmation && canConfirm && (
          <>
            <button type="button" className="mr-3 text-[color:var(--accent)] hover:underline" onClick={() => onAct('confirm')}>
              Confirm
            </button>
            <button type="button" className="mr-3 text-[color:var(--accent)] hover:underline" onClick={() => onAct('extend')}>
              Extend
            </button>
          </>
        )}
        {canEnd && (
          <button type="button" className="text-rose-500 hover:underline" onClick={() => onAct('end')}>
            End
          </button>
        )}
      </td>
    </tr>
  );
}

export function ProbationTable({ rows, canConfirm, canEnd, onAct }: { rows: ProbationRow[]; canConfirm: boolean; canEnd: boolean; onAct: (row: ProbationRow, action: ProbationAction) => void }) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
          <tr>
            <th className="text-left px-4 py-2.5 font-medium">Employee</th>
            <th className="text-left px-4 py-2.5 font-medium">Manager</th>
            <th className="text-left px-4 py-2.5 font-medium">Joined</th>
            <th className="text-left px-4 py-2.5 font-medium">Probation ends</th>
            <th className="text-left px-4 py-2.5 font-medium">Status</th>
            <th className="px-4 py-2.5" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <ProbationRowView key={r.employeeId} row={r} canConfirm={canConfirm} canEnd={canEnd} onAct={(a) => onAct(r, a)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** HRMS → Probation. */
export function HrmsProbation() {
  const { token, user } = useAuth();
  const canConfirm = canAny(user, 'taskflow.hr.job_change.request');
  const canEnd = canAny(user, 'taskflow.hr.employee.update');
  const [data, setData] = useState<{ rows: ProbationRow[]; counts: { overdue: number; dueSoon: number; total: number } } | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const [acting, setActing] = useState<{ row: ProbationRow; action: ProbationAction } | null>(null);
  const { loading, reload } = useLoad(token, async (active) => {
    const r = await probationApi.list(token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load probations');
  });
  const rows = (data?.rows ?? []).filter((r) => filter === 'all' || ((r.state === 'overdue' || r.state === 'due_soon') && !r.confirmation));
  return (
    <SectionPage title="Probation" subtitle="Everyone on probation, overdue first. Confirm, extend with a reason, or end the employment. Length and reminders are in HR settings.">
      <div className="flex flex-wrap items-center gap-3">
        {data && (
          <>
            <StatusPill label={`${data.counts.overdue} overdue`} tone={data.counts.overdue ? 'red' : 'slate'} />
            <StatusPill label={`${data.counts.dueSoon} ending soon`} tone={data.counts.dueSoon ? 'amber' : 'slate'} />
            <span className={muted}>{data.counts.total} on probation</span>
          </>
        )}
        <div className="ml-auto flex gap-1">
          <GhostButton aria-pressed={filter === 'all'} onClick={() => setFilter('all')} className={filter === 'all' ? 'font-semibold' : ''}>
            Everyone
          </GhostButton>
          <GhostButton aria-pressed={filter === 'attention'} onClick={() => setFilter('attention')} className={filter === 'attention' ? 'font-semibold' : ''}>
            Needs a decision
          </GhostButton>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-rose-500">
          {error}
        </p>
      )}
      {message && <p className="text-sm text-emerald-600">{message}</p>}
      {loading && !data ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">{filter === 'all' ? 'Nobody is on probation.' : 'No probation needs a decision right now.'}</p>
      ) : (
        <ProbationTable rows={rows} canConfirm={canConfirm} canEnd={canEnd} onAct={(row, action) => setActing({ row, action })} />
      )}
      {acting && (
        <ProbationActionModal
          row={acting.row}
          action={acting.action}
          asManager={false}
          onClose={() => setActing(null)}
          onDone={(m) => {
            setActing(null);
            setMessage(m);
            reload();
          }}
        />
      )}
    </SectionPage>
  );
}
