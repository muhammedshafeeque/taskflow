import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { compOffApi, type HrmsCompOffClaim, type HrmsEmployee } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { PersonSelect, toPeople } from '../../components/people';

/**
 * Comp-off claims (AUT-55): a day off earned for working a weekend or holiday. Employees claim from Me → Leave,
 * managers decide in Me → My team, HR sees and decides everyone's on the Leave page.
 */

/** me: my own claims; team: a manager deciding; hr: HR deciding and cancelling; view: read only. */
type Who = 'me' | 'team' | 'hr' | 'view';
type Draft = { employeeId: string; workDate: string; halfDay: boolean; reason: string };

const day = (v?: string | null) => (v ? new Date(v).toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const TONE = { pending: 'amber', approved: 'green', rejected: 'red', cancelled: 'slate', expired: 'slate' } as const;
const statusOf = (c: HrmsCompOffClaim) => (c.expired ? 'expired' : c.status);

/** What is left of a claim: days still to use and until when, or what expired. */
function leftText(c: HrmsCompOffClaim): string {
  if (c.status !== 'approved') return '';
  if (c.expired) return c.expiredDays ? `${c.expiredDays} day(s) expired unused` : 'Used';
  if (!c.remaining) return 'Used';
  return `${c.remaining} left${c.expiresOn ? ` · use by ${day(new Date(new Date(c.expiresOn).getTime() - 86_400_000).toISOString())}` : ''}`;
}

function claimsTable(who: Who, claims: HrmsCompOffClaim[], act: (c: HrmsCompOffClaim, status: 'approved' | 'rejected' | 'cancelled') => void, busy: string) {
  const button = (c: HrmsCompOffClaim, status: 'approved' | 'rejected' | 'cancelled', label: string, cls: string) => (
    <button key={status} type="button" disabled={busy === c._id} onClick={() => act(c, status)} className={`text-xs hover:underline mr-3 last:mr-0 ${cls}`}>
      {label}
    </button>
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            {who !== 'me' && <th className="px-3 py-2 font-medium">Employee</th>}
            <th className="px-3 py-2 font-medium">Day worked</th>
            <th className="px-3 py-2 font-medium text-right">Days</th>
            <th className="px-3 py-2 font-medium">Reason</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {claims.map((c) => (
            <tr key={c._id} className="border-b border-[color:var(--border-subtle)] last:border-0">
              {who !== 'me' && <td className="px-3 py-2">{nameOf(c.employeeId, 'Employee')}</td>}
              <td className="px-3 py-2">
                {day(c.workDate)}
                {c.dayLabel && <span className="ml-1 text-xs text-[color:var(--text-muted)]">({c.dayLabel})</span>}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{c.days}</td>
              <td className="px-3 py-2 text-[color:var(--text-muted)]">{c.reason || '—'}</td>
              <td className="px-3 py-2">
                <StatusPill label={statusOf(c)} tone={TONE[statusOf(c)]} />
                {leftText(c) && <div className="mt-0.5 text-[11px] text-[color:var(--text-muted)]">{leftText(c)}</div>}
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {c.status === 'pending' && (who === 'team' || who === 'hr') && [button(c, 'approved', 'Approve', 'text-emerald-600'), button(c, 'rejected', 'Reject', 'text-rose-500')]}
                {c.status === 'pending' && who === 'me' && button(c, 'cancelled', 'Cancel', 'text-rose-500')}
                {who === 'hr' && c.status === 'approved' && !c.expired && c.remaining === c.days && button(c, 'cancelled', 'Cancel', 'text-rose-500')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ClaimModal({ draft, setDraft, error, onSubmit, employees }: { draft: Draft; setDraft: (d: Draft | null) => void; error: string; onSubmit: () => void; employees?: HrmsEmployee[] }) {
  return (
    <Modal
      title="Claim comp-off"
      onClose={() => setDraft(null)}
      footer={
        <>
          <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSubmit}>Submit claim</PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <p className="text-xs text-[color:var(--text-muted)]">For a weekend or holiday worked. The day needs attendance marked; a half day earns half a day.</p>
      {employees && (
        <Field label="Employee">
          <PersonSelect value={draft.employeeId} onChange={(v) => setDraft({ ...draft, employeeId: v })} people={toPeople(employees.filter((e) => e.status !== 'terminated'))} placeholder="Search employee…" aria-label="Employee" />
        </Field>
      )}
      <Field label="Day worked">
        <TextInput type="date" aria-label="Day worked" value={draft.workDate} max={new Date().toLocaleDateString('en-CA')} onChange={(e) => setDraft({ ...draft, workDate: e.target.value })} />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={draft.halfDay} onChange={(e) => setDraft({ ...draft, halfDay: e.target.checked })} /> Claim half a day only
      </label>
      <Field label="What was the work?">
        <TextArea rows={2} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
      </Field>
    </Modal>
  );
}

const blank = (): Draft => ({ employeeId: '', workDate: '', halfDay: false, reason: '' });

/** Me → Leave: my comp-off claims. Shown when HR has set up a comp-off leave type. */
export function MyCompOff({ onChange }: { onChange: () => void }) {
  const { token } = useAuth();
  const [claims, setClaims] = useState<HrmsCompOffClaim[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await compOffApi.mine(token!);
    if (active() && r.success && r.data) setClaims(r.data);
  });
  const submit = async () => {
    if (!token || !draft) return;
    const r = await compOffApi.claimMine(draft, token);
    if (!r.success) return setError(r.message ?? 'Could not save the claim');
    setDraft(null);
    reload();
  };
  const act = async (c: HrmsCompOffClaim) => {
    if (!token) return;
    setBusy(c._id);
    const r = await compOffApi.cancelMine(c._id, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not cancel'));
    reload();
    onChange();
  };
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Comp-off claims</h2>
        <PrimaryButton
          onClick={() => {
            setError('');
            setDraft(blank());
          }}
        >
          Claim comp-off
        </PrimaryButton>
      </div>
      {error && !draft && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {claims.length === 0 ? <p className="text-sm text-[color:var(--text-muted)]">Worked a weekend or holiday? Claim a day off for it.</p> : claimsTable('me', claims, act, busy)}
      {draft && <ClaimModal draft={draft} setDraft={setDraft} error={error} onSubmit={submit} />}
    </div>
  );
}

/** Me → My team: comp-off claims of the people who report to me. */
export function TeamCompOff({ claims, reload }: { claims: HrmsCompOffClaim[]; reload: () => void }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const act = async (c: HrmsCompOffClaim, status: 'approved' | 'rejected' | 'cancelled') => {
    if (!token || status === 'cancelled') return;
    setBusy(c._id);
    const r = await compOffApi.decideForTeam(c._id, status, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not save the decision'));
    reload();
  };
  if (!claims.length) return null;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <h2 className="text-sm font-semibold">Comp-off claims</h2>
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {claimsTable('team', claims, act, busy)}
    </div>
  );
}

/** HR → Leave: everyone's comp-off claims HR can reach; HR can claim for someone, decide and cancel. */
export function HrCompOff({ employees, canManage }: { employees: HrmsEmployee[]; canManage: boolean }) {
  const { token } = useAuth();
  const [claims, setClaims] = useState<HrmsCompOffClaim[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await compOffApi.list(token!);
    if (active() && r.success && r.data) setClaims(r.data);
  });
  const submit = async () => {
    if (!token || !draft) return;
    if (!draft.employeeId) return setError('Choose an employee');
    const r = await compOffApi.claim(draft, token);
    if (!r.success) return setError(r.message ?? 'Could not save the claim');
    setDraft(null);
    reload();
  };
  const act = async (c: HrmsCompOffClaim, status: 'approved' | 'rejected' | 'cancelled') => {
    if (!token || (status === 'cancelled' && !confirm('Cancel this comp-off claim? Its days are removed from the balance.'))) return;
    setBusy(c._id);
    const r = await compOffApi.decide(c._id, status, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not save the decision'));
    reload();
  };
  return (
    <section className="space-y-3 pt-4" aria-label="Comp-off claims">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Comp-off claims</h2>
          <p className="text-xs text-[color:var(--text-muted)]">Days off earned for weekends and holidays worked. Approved days are added to the comp-off balance until they expire.</p>
        </div>
        {canManage && (
          <GhostButton
            onClick={() => {
              setError('');
              setDraft(blank());
            }}
          >
            + Claim for someone
          </GhostButton>
        )}
      </div>
      {error && !draft && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {claims.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No comp-off claims.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">{claimsTable(canManage ? 'hr' : 'view', claims, act, busy)}</div>
      )}
      {draft && <ClaimModal draft={draft} setDraft={setDraft} error={error} onSubmit={submit} employees={employees} />}
    </section>
  );
}
