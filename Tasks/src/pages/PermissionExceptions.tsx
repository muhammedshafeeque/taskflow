import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import DateInputDDMMYYYY from '../components/DateInputDDMMYYYY';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { PersonSelect } from '../components/people';
import { toPeople } from '../components/people/people';
import { coreApi, usersApi, type PermissionExceptionRow, type WorkspacePerson } from '../lib/api';
import { formatDateDDMMYYYY } from '../lib/dateFormat';
import { useLoad } from '../lib/useLoad';
import { userHasPermission } from '../utils/permissions';

const FIELD = 'rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm text-[color:var(--text-primary)]';

/** Roles → Exceptions (AUT-99): who has more or less than their role, why, and until when. */
export default function PermissionExceptions() {
  const { token, user } = useAuth();
  const canReview = userHasPermission(user?.permissions ?? [], 'auth.user.update');
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  const [rows, setRows] = useState<PermissionExceptionRow[] | null>(null);
  const [error, setError] = useState('');
  const [userId, setUserId] = useState('');
  const [permission, setPermission] = useState('');
  const [expiring, setExpiring] = useState(false);
  const [reviewing, setReviewing] = useState<PermissionExceptionRow | null>(null);

  useLoad(token ?? null, async (active) => {
    const res = await coreApi.people(token!);
    if (active() && res.success) setPeople(res.data ?? []);
  });
  const { reload } = useLoad(token ? JSON.stringify([token, userId, permission.trim(), expiring]) : null, async (active) => {
    const res = await usersApi.exceptions({ userId, permission: permission.trim(), expiring: expiring ? '1' : '' }, token!);
    if (!active()) return;
    setError(res.success ? '' : (res.message ?? 'Could not load the exceptions'));
    if (res.success) setRows(res.data ?? []);
  });

  const filtered = Boolean(userId || permission.trim() || expiring);
  return (
    <div className="w-full space-y-6 p-6 lg:p-8">
      <div>
        <Link to="/roles" className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--accent)]">
          ← Roles
        </Link>
        <h1 className="mt-1 text-2xl font-semibold">Exceptions</h1>
        <p className="mt-1 text-sm text-[color:var(--text-muted)]">
          Permissions given to or taken from one person, on top of their role. Those with an end date stop on their own. Add one from Users, Manage permissions.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PersonSelect className="w-60" value={userId} onChange={setUserId} people={toPeople(people)} specialOptions={[{ value: '', label: 'Everyone' }]} clearValue="" aria-label="Person" />
        <input type="search" value={permission} onChange={(e) => setPermission(e.target.value)} placeholder="Permission…" aria-label="Permission" className={`${FIELD} w-60`} />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={expiring} onChange={(e) => setExpiring(e.target.checked)} />
          Ends within 14 days
        </label>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}
      {!rows && !error && <ModuleLoader label="Loading exceptions…" />}
      {rows?.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">{filtered ? 'No exceptions match.' : 'No exceptions. Everyone has what their role gives them.'}</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-[color:var(--border-subtle)]">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-[color:var(--text-muted)]">
              <tr>
                {['Person', 'Permission', 'Reason', 'Given by', 'Last day', 'Reviewed', ''].map((h) => (
                  <th key={h} className="px-4 py-3 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.user._id}${r.effect}${r.permission}`} className="border-t border-[color:var(--border-subtle)] align-top">
                  <td className="px-4 py-3">{r.user.name}</td>
                  <td className="px-4 py-3" title={r.permission}>
                    <span className={r.effect === 'grant' ? 'text-emerald-500' : 'text-red-400'}>{r.effect === 'grant' ? 'Given' : 'Taken away'}</span>: {r.label}
                    <span className="block text-xs text-[color:var(--text-muted)]">{r.group}</span>
                  </td>
                  <td className="max-w-xs break-words px-4 py-3">{r.reason}</td>
                  <td className="px-4 py-3">
                    {r.grantedBy ?? 'Not recorded'}
                    {r.grantedAt && <span className="block text-xs text-[color:var(--text-muted)]">{formatDateDDMMYYYY(r.grantedAt)}</span>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3">{r.lastDay ? formatDateDDMMYYYY(r.lastDay) : 'No end'}</td>
                  <td className="px-4 py-3">{r.reviewedAt ? `${formatDateDDMMYYYY(r.reviewedAt)}${r.reviewedBy ? ` by ${r.reviewedBy}` : ''}` : 'Never'}</td>
                  <td className="px-4 py-3 text-right">
                    {canReview && r.user._id !== user?.id && (
                      <button type="button" onClick={() => setReviewing(r)} className="text-[color:var(--accent)] hover:underline">
                        Review
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {reviewing && (
        <ReviewDialog
          row={reviewing}
          onClose={() => setReviewing(null)}
          onDone={() => {
            setReviewing(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function ReviewDialog({ row, onClose, onDone }: { row: PermissionExceptionRow; onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [reason, setReason] = useState(row.reason);
  const [lastDay, setLastDay] = useState(row.lastDay ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function send(action: 'keep' | 'remove') {
    setSaving(true);
    const changedDay = lastDay !== (row.lastDay ?? '');
    const res = await usersApi.reviewException(
      row.user._id,
      { permission: row.permission, effect: row.effect, action, ...(action === 'keep' ? { reason: reason.trim(), ...(changedDay ? { expiresAt: lastDay || null } : {}) } : {}) },
      token!
    );
    setSaving(false);
    if (res.success) onDone();
    else setError(res.message ?? 'Could not save the review');
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Review exception" className="w-full max-w-md space-y-4 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-modal)] p-6" onClick={(e) => e.stopPropagation()}>
        <div>
          <h2 className="text-base font-bold">Does {row.user.name} still need this?</h2>
          <p className="mt-1 text-sm text-[color:var(--text-muted)]">
            {row.effect === 'grant' ? 'Given' : 'Taken away'}: {row.label}
          </p>
        </div>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className={`${FIELD} mt-1 w-full`} />
        </label>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Last day (empty = no end)
          <DateInputDDMMYYYY value={lastDay} onChange={setLastDay} allowEmpty className={`${FIELD} mt-1 block w-full`} />
        </label>
        {error && <p className="text-sm text-red-400">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-2 text-sm text-[color:var(--text-muted)]">Cancel</button>
          <button type="button" disabled={saving} onClick={() => void send('remove')} className="rounded-lg border border-red-500/40 px-3 py-2 text-sm text-red-400 disabled:opacity-50">
            Remove exception
          </button>
          <button type="button" disabled={saving || !reason.trim()} onClick={() => void send('keep')} className="btn-primary rounded-lg px-3 py-2 text-sm disabled:opacity-50">
            Keep
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
