import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { CrudPage, SettingsForm, type Row } from '../../components/CrudPage';
import { fmtDate } from '../../components/crudFormat';
import { GhostButton, Modal, PrimaryButton, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import SsoSettings from './SsoSettings';
import PasswordRulesSettings from './PasswordRulesSettings';
import FailedSignIns from './FailedSignIns';
import WorkspaceSso from './WorkspaceSso';

const SETTINGS = 'taskflow.platform.settings.manage';
const ANNOUNCE = 'taskflow.platform.announcement.manage';
const USER_UPDATE = 'auth.user.update';

/** Platform-wide behaviour: which role new sign-ups get, the sign-out timeout and the sign-in pause. 2FA is on Core → Security. */
export function CorePreferences() {
  return (
    <SettingsForm
      title="Preferences"
      subtitle="The role for new users and the sign-out time are for this workspace only. The sign-in pause applies to the whole server, and only a platform administrator can change it."
      endpoint="/core/preferences"
      method="patch"
      managePermissions={[SETTINGS]}
      transformIn={(v) => ({ ...v, defaultRoleId: v.defaultRoleId ? String(v.defaultRoleId) : '' })}
      transformOut={(v) => ({
        defaultRoleId: v.defaultRoleId || null,
        sessionIdleHours: v.sessionIdleHours === '' || v.sessionIdleHours == null ? undefined : Number(v.sessionIdleHours),
        loginLockoutAttempts: v.loginLockoutAttempts === '' || v.loginLockoutAttempts == null ? undefined : Number(v.loginLockoutAttempts),
        loginLockoutMinutes: v.loginLockoutMinutes === '' || v.loginLockoutMinutes == null ? undefined : Number(v.loginLockoutMinutes),
        workspaceCreation: v.workspaceCreation || undefined,
      })}
      fields={[
        {
          key: 'defaultRoleId',
          label: 'Role for new users',
          type: 'select',
          optionsFrom: { endpoint: '/roles' },
          help: 'Applied on self sign-up, Google / SSO first login and directory sync. Leave empty to give no permissions until an admin assigns a role.',
        },
        {
          key: 'sessionIdleHours',
          label: 'Sign out after inactivity (hours)',
          type: 'number',
          help: 'People stay signed in while they use the app, and are signed out after this many hours without using it in any tab or device session. Whole hours from 1 to 720; default 24.',
        },
        {
          key: 'loginLockoutAttempts',
          label: 'Pause sign-in after this many wrong passwords',
          type: 'number',
          help: 'Wrong passwords and wrong two-factor codes in a row before sign-in is paused for that account. The person gets an email, and resetting the password ends the pause. 0 turns this off; up to 100; default 10.',
        },
        {
          key: 'loginLockoutMinutes',
          label: 'Pause length (minutes)',
          type: 'number',
          help: 'How long sign-in stays paused. Whole minutes from 1 to 1440; default 15.',
        },
        {
          key: 'workspaceCreation',
          label: 'Who can create workspaces',
          type: 'select',
          options: [
            { value: 'admins', label: 'Platform administrators only' },
            { value: 'everyone', label: 'Everyone who signs in' },
          ],
          help: 'For the whole server; only a platform administrator can change it. Default: platform administrators only.',
        },
      ]}
    />
  );
}

type SecurityPerson = { _id: string; name: string; email: string; twoFactorEnabled: boolean };
type SecurityOverview = { requireTwoFactor: boolean; total: number; enabled: number; without: number; people: SecurityPerson[] };

/** Core → Security: switch workspace-wide two-factor authentication on or off and see who has set it up. */
export function CoreSecurity() {
  const { token, user, refreshUser } = useAuth();
  const [data, setData] = useState<SecurityOverview | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<'all' | 'without' | 'with'>('all');
  const [resetting, setResetting] = useState<SecurityPerson | null>(null);
  const canManage = canAny(user, SETTINGS);
  const canReset = canAny(user, USER_UPDATE);
  const { loading, reload } = useLoad(token ? 'core-security' : null, async (active) => {
    const r = await api.get<SecurityOverview>('/core/security', token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load security settings');
  });

  async function apply(on: boolean) {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await api.patch('/core/preferences', { requireTwoFactor: on }, token);
    setBusy(false);
    setConfirming(null);
    if (!r.success) return setError(r.message ?? 'Could not save');
    reload();
    // Turning it on while you have no authenticator yet sends you to set one up.
    if (on && !user?.twoFactorEnabled) await refreshUser();
  }

  async function reset(p: SecurityPerson) {
    if (!token) return;
    setBusy(true);
    setError('');
    const r = await api.post(`/users/${p._id}/reset-two-factor`, {}, token);
    setBusy(false);
    setResetting(null);
    if (!r.success) return setError(r.message ?? 'Could not reset');
    reload();
  }

  const on = Boolean(data?.requireTwoFactor);
  const people = (data?.people ?? []).filter((p) => filter === 'all' || (filter === 'with' ? p.twoFactorEnabled : !p.twoFactorEnabled));
  return (
    <SectionPage title="Security" subtitle="Sign-in rules for everyone in this workspace.">
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 max-w-3xl">
        <div className="flex items-start gap-4">
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold">Two-factor authentication</h2>
              {data && <StatusPill label={on ? 'Required' : 'Optional'} tone={on ? 'green' : 'slate'} />}
            </div>
            <p className="mt-1 text-[13px] text-[color:var(--text-muted)]">
              When on, every staff account in this workspace must use an authenticator app code at sign-in. Other workspaces on the same server keep their own setting; someone in several workspaces follows the strictest one. People who have not set one up are taken to their profile to do it before they can use anything else, and nobody can turn their own 2FA off.
              When off, each person can still choose to use 2FA from their profile.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label="Require two-factor authentication"
            disabled={!data || !canManage || busy}
            onClick={() => setConfirming(!on)}
            className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40 disabled:cursor-not-allowed disabled:opacity-50 ${on ? 'bg-emerald-500' : 'bg-[color:var(--border-subtle)]'}`}
          >
            <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
          </button>
        </div>
        {data && (
          <div className="mt-4 grid grid-cols-3 gap-3 text-sm">
            <div className="rounded-xl bg-[color:var(--bg-elevated)] p-3">
              <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">People</div>
              <div className="text-xl font-bold tabular-nums">{data.total}</div>
            </div>
            <div className="rounded-xl bg-[color:var(--bg-elevated)] p-3">
              <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">2FA set up</div>
              <div className="text-xl font-bold tabular-nums text-emerald-600">{data.enabled}</div>
            </div>
            <div className="rounded-xl bg-[color:var(--bg-elevated)] p-3">
              <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">Not set up</div>
              <div className={`text-xl font-bold tabular-nums ${data.without ? 'text-amber-600' : ''}`}>{data.without}</div>
            </div>
          </div>
        )}
      </div>

      <SsoSettings token={token} canManage={canManage} />
      {token && <WorkspaceSso token={token} canManage={canManage} people={data?.people ?? []} />}
      <PasswordRulesSettings token={token} canManage={canManage} />
      {canManage && token && <FailedSignIns token={token} />}

      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] max-w-3xl">
        <div className="flex flex-wrap items-center gap-2 px-4 pt-3 pb-2">
          <div className="text-sm font-semibold mr-auto">People</div>
          {(['all', 'without', 'with'] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`rounded-full px-3 py-1 text-xs ${filter === f ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
            >
              {f === 'all' ? 'All' : f === 'with' ? '2FA set up' : 'Not set up'}
            </button>
          ))}
        </div>
        {loading && !data ? (
          <p className="px-4 pb-4 text-sm text-[color:var(--text-muted)]">Loading…</p>
        ) : people.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-[color:var(--text-muted)]">Nobody here.</p>
        ) : (
          <ul>
            {people.map((p) => (
              <li key={p._id} className="flex items-center gap-3 border-t border-[color:var(--border-subtle)] px-4 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{p.name}</div>
                  <div className="truncate text-[12px] text-[color:var(--text-muted)]">{p.email}</div>
                </div>
                <StatusPill label={p.twoFactorEnabled ? '2FA on' : on ? 'Must set up' : 'Not set up'} tone={p.twoFactorEnabled ? 'green' : on ? 'amber' : 'slate'} />
                {canReset && p.twoFactorEnabled && (
                  <GhostButton onClick={() => setResetting(p)} title="Turn off this person's 2FA so they can set it up again, e.g. after losing their phone">
                    Reset
                  </GhostButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {confirming !== null && (
        <Modal
          title={confirming ? 'Require two-factor authentication?' : 'Make two-factor authentication optional?'}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <GhostButton onClick={() => setConfirming(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={() => apply(confirming)} disabled={busy}>
                {confirming ? 'Turn on' : 'Turn off'}
              </PrimaryButton>
            </>
          }
        >
          <div className="space-y-3 text-sm">
            {confirming ? (
              <>
                <p>Everyone in the workspace will need an authenticator app code to sign in.</p>
                {data && data.without > 0 && (
                  <p>
                    <b>{data.without}</b> {data.without === 1 ? 'person has' : 'people have'} not set it up yet and will be asked to do it before they can continue.
                  </p>
                )}
                {!user?.twoFactorEnabled && <p className="text-amber-600">You have not set up 2FA yourself, so you will be taken to your profile to do it now.</p>}
              </>
            ) : (
              <p>People who already use 2FA keep it. Others can sign in with only their password, and anyone can turn their own 2FA off.</p>
            )}
          </div>
        </Modal>
      )}

      {resetting && (
        <Modal
          title={`Reset 2FA for ${resetting.name}?`}
          onClose={() => setResetting(null)}
          footer={
            <>
              <GhostButton onClick={() => setResetting(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={() => reset(resetting)} disabled={busy}>
                Reset 2FA
              </PrimaryButton>
            </>
          }
        >
          <p className="text-sm">
            Their authenticator app and recovery codes stop working. Use this when someone has lost their phone.
            {on ? ' Because 2FA is required, they will set it up again the next time they sign in.' : ' They can set it up again from their profile.'}
          </p>
        </Modal>
      )}
    </SectionPage>
  );
}

export function AnnouncementsAdmin() {
  return (
    <CrudPage
      title="Announcements"
      subtitle="Shown on everyone's Home page and sent as a notification. Target specific roles or the whole workspace."
      endpoint="/announcements"
      listEndpoint="/announcements?all=1"
      managePermissions={[ANNOUNCE]}
      createLabel="New announcement"
      columns={[
        { header: 'Title', render: (r) => <span className="font-medium">{String(r.title)}</span> },
        { header: 'Audience', render: (r) => (((r.roleIds as unknown[]) ?? []).length ? `${(r.roleIds as unknown[]).length} role(s)` : 'Everyone') },
        { header: 'Published', render: (r) => (r.publishedAt ? fmtDate(r.publishedAt, true) : <StatusPill label="draft" tone="amber" />) },
        { header: 'Expires', render: (r) => fmtDate(r.expiresAt) },
        { header: 'Pinned', render: (r) => (r.pinned ? '📌' : '') },
      ]}
      fields={[
        { key: 'title', label: 'Title', required: true },
        { key: 'body', label: 'Message', type: 'textarea', required: true },
        { key: 'roleIds', label: 'Only for these roles (none = everyone)', type: 'multiselect', optionsFrom: { endpoint: '/roles' } },
        { key: 'publishedAt', label: 'Publish at (empty = draft)', type: 'datetime' },
        { key: 'expiresAt', label: 'Expires', type: 'date' },
        { key: 'pinned', label: 'Pinned', type: 'checkbox', placeholder: 'Keep at the top' },
      ]}
    />
  );
}

/** Home widget: current announcements for this user. */
export function AnnouncementsWidget() {
  const { token } = useAuth();
  const [items, setItems] = useState<Row[]>([]);
  useEffect(() => {
    if (!token) return;
    api.get<Row[]>('/announcements', token).then((r) => setItems(Array.isArray(r.data) ? r.data : []));
  }, [token]);
  if (!items.length) return null;
  return (
    <div className="space-y-2">
      {items.slice(0, 3).map((a) => (
        <div key={String(a._id)} className="rounded-2xl border border-[color:var(--accent)]/30 bg-[color:var(--accent)]/5 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            {a.pinned ? '📌' : '📣'} {String(a.title)}
            <span className="ml-auto text-[11px] font-normal text-[color:var(--text-muted)]">{fmtDate(a.publishedAt)}</span>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-[13px] text-[color:var(--text-muted)]">{String(a.body)}</p>
        </div>
      ))}
    </div>
  );
}

// ── Management insights ─────────────────────────────────────────────────────
function Kpi({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
      <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">{label}</div>
      <div className={`mt-1 text-2xl font-bold tabular-nums ${tone === 'good' ? 'text-emerald-600' : tone === 'bad' ? 'text-rose-500' : ''}`}>{value}</div>
      {hint && <div className="text-[11px] text-[color:var(--text-muted)]">{hint}</div>}
    </div>
  );
}

export function ManagementInsights() {
  const { token } = useAuth();
  const [currency, setCurrency] = useState('USD');
  const [from, setFrom] = useState(() => new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10));
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [p, setP] = useState<Row | null>(null);
  const [cash, setCash] = useState<Row | null>(null);
  const [payroll, setPayroll] = useState<Row[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!token) return;
    api.get<Row>('/core/company', token).then((r) => r.data?.baseCurrencyCode && setCurrency(String(r.data.baseCurrencyCode)));
    api.get<Row>('/insights/cash', token).then((r) => setCash(r.data ?? null));
    api.get<Row[]>('/insights/payroll-trend', token).then((r) => setPayroll(Array.isArray(r.data) ? r.data : []));
  }, [token]);
  useEffect(() => {
    if (!token) return;
    api.get<Row>(`/insights/profitability?from=${from}&to=${to}`, token).then((r) => (r.success ? setP(r.data ?? null) : setError(r.message ?? 'Failed')));
  }, [token, from, to]);
  const m = (n: unknown) => money(Number(n) || 0, currency);
  // Payroll in every currency the last run paid in (AUT-220); currencies without a rate aren't in the figure.
  const payrollText = (n: Row | undefined) =>
    ((n?.payrollByCurrency as Array<{ currency: string; net: number }>) ?? []).map((r) => money(r.net, r.currency)).join(' + ') || undefined;
  const payrollLeftOut = (n: Row | undefined) => {
    const left = (n?.payrollCurrenciesWithoutRate as string[]) ?? [];
    return left.length ? `, ${left.join(', ')} not counted: no exchange rate` : '';
  };
  // Amounts held in more than one currency, shown beside the converted total (AUT-353).
  const byCur = (rows?: Array<{ currency: string; amount: number }>) => {
    const sums = new Map<string, number>();
    for (const r of rows ?? []) sums.set(r.currency, (sums.get(r.currency) ?? 0) + (Number(r.amount) || 0));
    const list = [...sums].map(([cur, amount]) => ({ currency: cur, amount })).filter((r) => r.amount);
    return list.length > 1 || (list.length === 1 && list[0].currency !== currency) ? ` · ${list.map((r) => money(r.amount, r.currency)).join(' + ')}` : '';
  };
  const t = (p?.totals as Row) ?? {};
  const u = (p?.utilisation as Row) ?? {};
  const maxPayroll = Math.max(1, ...payroll.map((x) => Number(x.gross) || 0));
  return (
    <SectionPage
      title="Management insights"
      subtitle="Revenue vs cost per project and client, utilisation and cash — computed from invoices, timesheets, expenses, bills, payroll and the ledger."
      toolbar={
        <>
          <TextInput type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" />
          <TextInput type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" />
          <GhostButton onClick={() => window.print()}>Print</GhostButton>
        </>
      }
    >
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
        <Kpi label="Revenue (net of tax)" value={m(t.revenue)} hint={Number(t.unassignedRevenue) ? `${m(t.unassignedRevenue)} not linked to a project` : undefined} />
        <Kpi label="Labour cost" value={m(t.labourCost)} hint={Number(u.unratedHours) ? `${u.unratedHours}h by people without a cost rate` : undefined} />
        <Kpi label="Other direct cost" value={m(t.otherCost)} />
        <Kpi label="Gross profit" value={m(t.profit)} tone={Number(t.profit) >= 0 ? 'good' : 'bad'} />
        <Kpi label="Utilisation" value={u.utilisationPct == null ? '—' : `${u.utilisationPct}%`} hint={`${u.loggedHours ?? 0}h of ${u.capacityHours ?? 0}h capacity`} />
        <Kpi label="Billable" value={u.billablePct == null ? '—' : `${u.billablePct}%`} hint={`${u.billableHours ?? 0}h billable`} />
        <Kpi label="Bank balance" value={m(cash?.bankBalance)} hint={`${((cash?.banks as Row[]) ?? []).length} account(s)${byCur((cash?.banks as Array<{ currency?: string; balance: number }>)?.map((b) => ({ currency: b.currency ?? currency, amount: b.balance })))}`} />
        <Kpi label="Receivables" value={m(cash?.receivables)} hint={`${m(cash?.overdueReceivables)} overdue${byCur(cash?.receivablesByCurrency as never)}`} tone={Number(cash?.overdueReceivables) > 0 ? 'bad' : undefined} />
      </div>
      {cash && (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm grid gap-2 sm:grid-cols-4">
          <div className="font-semibold">Next 30 days</div>
          <div>Expected in: <b>{m((cash.next30 as Row)?.expectedIn)}</b></div>
          <div>Expected out: <b>{m((cash.next30 as Row)?.expectedOut)}</b> <span className="text-[color:var(--text-muted)]" title={payrollText(cash.next30 as Row)}>(incl. payroll ≈ {m((cash.next30 as Row)?.payrollEstimate)}{payrollLeftOut(cash.next30 as Row)})</span></div>
          <div>Payables: <b>{m(cash.payables)}</b><span className="text-[color:var(--text-muted)]">{byCur(cash.payablesByCurrency as never)}</span></div>
          {((cash.currenciesWithoutRate as string[]) ?? []).length > 0 && (
            <p className="sm:col-span-4 text-xs text-amber-600">
              {(cash.currenciesWithoutRate as string[]).join(', ')} amounts are not in these totals: there is no exchange rate to {currency}. Add one under Exchange rates.
            </p>
          )}
        </div>
      )}
      <div className="grid gap-4 xl:grid-cols-[2fr_1fr]">
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
          <div className="px-4 pt-3 text-sm font-semibold">Projects</div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                {['Project', 'Revenue', 'Labour', 'Other', 'Profit', 'Margin', 'Hours (billable)'].map((h) => (
                  <th key={h} className="px-4 py-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {((p?.projects as Row[]) ?? []).map((r) => (
                <tr key={String(r.projectId)} className="border-b border-[color:var(--border-subtle)] last:border-0">
                  <td className="px-4 py-2">{String(r.key ? `${r.key} · ` : '')}{String(r.name)}</td>
                  <td className="px-4 py-2 tabular-nums">{m(r.revenue)}</td>
                  <td className="px-4 py-2 tabular-nums">{m(r.labourCost)}</td>
                  <td className="px-4 py-2 tabular-nums">{m(r.otherCost)}</td>
                  <td className={`px-4 py-2 tabular-nums ${Number(r.profit) < 0 ? 'text-rose-500' : ''}`}>{m(r.profit)}</td>
                  <td className="px-4 py-2">{r.marginPct == null ? '—' : <StatusPill label={`${r.marginPct}%`} tone={Number(r.marginPct) >= 30 ? 'green' : Number(r.marginPct) >= 0 ? 'amber' : 'red'} />}</td>
                  <td className="px-4 py-2 tabular-nums">
                    {String(r.hours)} ({String(r.billableHours)})
                  </td>
                </tr>
              ))}
              {p && ((p.projects as Row[]) ?? []).length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-[color:var(--text-muted)]">
                    No revenue or logged time in this period.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="space-y-4">
          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <div className="text-sm font-semibold mb-2">Clients</div>
            {((p?.clients as Row[]) ?? []).slice(0, 12).map((c) => (
              <div key={String(c.accountId)} className="flex justify-between border-b border-[color:var(--border-subtle)] py-1.5 text-sm last:border-0">
                <span className="truncate">{String(c.name)}</span>
                <span className="tabular-nums">
                  {m(c.revenue)} <span className={`text-[11px] ${Number(c.profit) < 0 ? 'text-rose-500' : 'text-[color:var(--text-muted)]'}`}>({m(c.profit)})</span>
                </span>
              </div>
            ))}
          </div>
          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <div className="text-sm font-semibold mb-2">Payroll trend (gross)</div>
            <div className="flex h-32 items-end gap-1">
              {payroll.map((x) => (
                <div key={String(x.period)} className="flex-1 rounded-t bg-[color:var(--accent)]/70" style={{ height: `${(Number(x.gross) / maxPayroll) * 100}%` }} title={`${x.period}: ${m(x.gross)} · ${x.employees} employees`} />
              ))}
            </div>
            {payroll.length === 0 && <p className="text-xs text-[color:var(--text-muted)]">No finalized payroll runs.</p>}
          </div>
        </div>
      </div>
    </SectionPage>
  );
}
