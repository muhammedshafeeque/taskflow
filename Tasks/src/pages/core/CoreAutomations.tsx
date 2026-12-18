import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AutomationHistory } from '../../components/automations/AutomationHistory';
import { STATUS_TONE, when } from '../../components/automations/automationUi';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { useAuth } from '../../contexts/useAuth';
import { automationsApi, type AutomationIdentity, type AutomationLimits, type AutomationOptions, type AutomationRecipe, type AutomationRow } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';

type Tab = 'automations' | 'history' | 'accounts' | 'limits';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'automations', label: 'Automations' },
  { id: 'history', label: 'History' },
  { id: 'accounts', label: 'Service accounts' },
  { id: 'limits', label: 'Limits' },
];
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';

/** Core → Automations (AUT-105): "When X happens, do Y" across modules. */
export function CoreAutomations() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab') as Tab | null;
  const tab: Tab = TABS.some((t) => t.id === raw) ? raw! : 'automations';
  const { user } = useAuth();
  const canManage = canAny(user, 'taskflow.automation.manage');
  return (
    <SectionPage title="Automations" subtitle="When something happens anywhere in the company, check it and act: as a service account that may only do what you allow, with every run written down.">
      <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]">
        {TABS.map((t) => (
          <button key={t.id} onClick={() => setParams(t.id === 'automations' ? {} : { tab: t.id }, { replace: true })} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.id ? 'border-[color:var(--accent)]' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'automations' && <AutomationList canManage={canManage} />}
      {tab === 'history' && <AutomationHistory canManage={canManage} />}
      {tab === 'accounts' && <ServiceAccounts canManage={canManage} />}
      {tab === 'limits' && <Limits canManage={canManage} />}
    </SectionPage>
  );
}

function AutomationList({ canManage }: { canManage: boolean }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<AutomationRow[]>([]);
  const [recipes, setRecipes] = useState<AutomationRecipe[]>([]);
  const [error, setError] = useState('');
  const { loading, reload } = useLoad(token ? 'automations' : null, async (active) => {
    const [r, c] = await Promise.all([automationsApi.list(token!), automationsApi.catalog(token!)]);
    if (!active()) return;
    setRows(r.data ?? []);
    setRecipes(c.data?.recipes ?? []);
  });
  const toggle = async (row: AutomationRow) => {
    setError('');
    const r = await automationsApi.setEnabled(row._id, !row.enabled, token!);
    if (!r.success) setError(r.message ?? 'Could not change it');
    reload();
  };
  const remove = async (row: AutomationRow) => {
    if (!window.confirm(`Delete "${row.name}" and its history?`)) return;
    await automationsApi.remove(row._id, token!);
    reload();
  };

  return (
    <div className="space-y-5">
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {canManage && (
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Start from an example</h2>
            <Link to="/core/automations/new" className="btn-primary btn-primary-sm rounded-lg px-3 py-1.5 text-sm">New automation</Link>
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {recipes.map((r) => (
              <Link key={r.key} to={`/core/automations/new?recipe=${r.key}`} className={`${card} p-4 transition hover:border-[color:var(--accent)]/50`}>
                <p className="text-sm font-semibold">{r.name}</p>
                <p className="mt-1 text-xs text-[color:var(--text-muted)]">{r.description}</p>
              </Link>
            ))}
          </div>
          <p className="text-xs text-[color:var(--text-muted)]">Examples open in the builder; change anything, nothing is saved until you save it.</p>
        </section>
      )}
      {!loading && !rows.length && <p className={`${card} border-dashed p-8 text-center text-sm text-[color:var(--text-muted)]`}>No automations yet.</p>}
      {rows.length > 0 && (
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-[color:var(--text-muted)]">
              <tr><th className="px-4 py-2">On</th><th className="px-4 py-2">Name</th><th className="px-4 py-2">When</th><th className="px-4 py-2">Then</th><th className="px-4 py-2">Runs as</th><th className="px-4 py-2">Last run</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id} className="border-t border-[color:var(--border-subtle)] align-top">
                  <td className="px-4 py-3"><input type="checkbox" aria-label={`${r.name} on`} checked={r.enabled} disabled={!canManage} onChange={() => toggle(r)} /></td>
                  <td className="px-4 py-3">
                    <Link className="font-medium hover:text-[color:var(--accent)]" to={`/core/automations/${r._id}`}>{r.name}</Link>
                    {r.offReason && !r.enabled && <p className="mt-1 text-xs text-amber-600">Turned off by itself: {r.offReason}</p>}
                    {r.heldThisHour > 0 && <p className="mt-1 text-xs text-amber-600">{r.heldThisHour} held back this hour by the limit</p>}
                  </td>
                  <td className="px-4 py-3">{r.event}</td>
                  <td className="px-4 py-3 text-[color:var(--text-muted)]">{r.actions.join(' → ')}</td>
                  <td className="px-4 py-3">{r.runsAs ?? '—'}</td>
                  <td className="px-4 py-3">{r.lastStatus ? <><StatusPill label={r.lastStatus === 'skipped' ? 'did not go ahead' : r.lastStatus} tone={STATUS_TONE[r.lastStatus]} /> <span className="text-xs text-[color:var(--text-muted)]">{when(r.lastRunAt)}</span></> : '—'}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <Link className="text-[color:var(--accent)] hover:underline" to={`/core/automations/${r._id}?tab=history`}>History</Link>
                    {canManage && <button className="ml-3 text-rose-500 hover:underline" onClick={() => remove(r)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type Place = { projectId: string; designationId: string };

function ServiceAccounts({ canManage }: { canManage: boolean }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<AutomationIdentity[]>([]);
  const [options, setOptions] = useState<AutomationOptions | null>(null);
  const [form, setForm] = useState<{ _id?: string; name: string; roleId: string; projects: Place[] } | null>(null);
  const [error, setError] = useState('');
  const { reload } = useLoad(token ? 'automation-accounts' : null, async (active) => {
    const [r, o] = await Promise.all([automationsApi.identities(token!), canManage ? automationsApi.options(token!) : null]);
    if (!active()) return;
    setRows(r.data ?? []);
    setOptions(o?.data ?? null);
  });
  const save = async () => {
    if (!form) return;
    setError('');
    const r = await automationsApi.saveIdentity({ ...form, projects: form.projects.filter((p) => p.projectId && p.designationId) }, token!);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setForm(null);
    reload();
  };
  const remove = async (row: AutomationIdentity) => {
    setError('');
    const r = await automationsApi.removeIdentity(row._id, token!);
    if (!r.success) setError(r.message ?? 'Could not remove it');
    reload();
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-[color:var(--text-muted)]">
        Automations act as one of these accounts. Nobody can sign in with them, and they are not offered when picking people. A role decides what each may do, and a designation in a project can let it work in that project only. You can only set up an account that may do no more than you.
      </p>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {canManage && <PrimaryButton onClick={() => setForm({ name: '', roleId: '', projects: [] })}>New service account</PrimaryButton>}
      <div className={`${card} divide-y divide-[color:var(--border-subtle)]`}>
        {!rows.length && <p className="p-6 text-center text-sm text-[color:var(--text-muted)]">None yet.</p>}
        {rows.map((r) => (
          <div key={r._id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
            <span className="font-medium">{r.name}</span>
            <span className="text-[color:var(--text-muted)]">{r.role?.name ?? 'No role'}</span>
            {r.projects.length > 0 && <span className="text-xs text-[color:var(--text-muted)]">In {r.projects.map((p) => p.name).join(', ')}</span>}
            <span className="text-xs text-[color:var(--text-muted)]">Used by {r.usedBy}</span>
            {canManage && (
              <span className="ml-auto flex gap-2">
                <GhostButton onClick={() => setForm({ _id: r._id, name: r.name, roleId: r.role?._id ?? '', projects: r.projects.map((p) => ({ projectId: p.projectId, designationId: p.designationId ?? '' })) })}>Edit</GhostButton>
                <GhostButton onClick={() => remove(r)}>Remove</GhostButton>
              </span>
            )}
          </div>
        ))}
      </div>
      {form && (
        <Modal title={form._id ? 'Service account' : 'New service account'} onClose={() => setForm(null)} wide footer={<><GhostButton onClick={() => setForm(null)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <Field label="Name"><TextInput value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="For example: Sales robot" /></Field>
          <Field label="Role">
            <Select value={form.roleId} onChange={(e) => setForm({ ...form, roleId: e.target.value })}>
              <option value="">Choose…</option>
              {options?.roles.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </Select>
          </Field>
          <p className="text-xs text-[color:var(--text-muted)]">Projects it works in without seeing every project (optional)</p>
          {form.projects.map((p, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <Select aria-label="Project" value={p.projectId} onChange={(e) => setForm({ ...form, projects: form.projects.map((x, j) => (j === i ? { projectId: e.target.value, designationId: '' } : x)) })}>
                <option value="">Project…</option>
                {options?.projects.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
              <Select aria-label="Designation" value={p.designationId} onChange={(e) => setForm({ ...form, projects: form.projects.map((x, j) => (j === i ? { ...x, designationId: e.target.value } : x)) })}>
                <option value="">Designation…</option>
                {options?.designations.filter((d) => d.projectId === p.projectId).map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
              </Select>
              <GhostButton aria-label="Remove project" onClick={() => setForm({ ...form, projects: form.projects.filter((_, j) => j !== i) })}>✕</GhostButton>
            </div>
          ))}
          <GhostButton onClick={() => setForm({ ...form, projects: [...form.projects, { projectId: '', designationId: '' }] })}>Add a project</GhostButton>
        </Modal>
      )}
    </div>
  );
}

function Limits({ canManage }: { canManage: boolean }) {
  const { token } = useAuth();
  const [form, setForm] = useState<AutomationLimits | null>(null);
  const [note, setNote] = useState('');
  useLoad(token ? 'automation-limits' : null, async (active) => {
    const r = await automationsApi.limits(token!);
    if (active()) setForm(r.data ?? null);
  });
  if (!form) return null;
  const save = async () => {
    const r = await automationsApi.saveLimits(form, token!);
    setNote(r.success ? 'Saved' : r.message ?? 'Could not save');
  };
  const num = (key: keyof AutomationLimits, label: string) => (
    <Field label={label}><TextInput type="number" min={1} max={10000} disabled={!canManage} value={form[key]} onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })} /></Field>
  );
  return (
    <div className={`${card} max-w-xl space-y-4 p-5`}>
      <p className="text-sm text-[color:var(--text-muted)]">Keeps a broken automation from flooding people or records. Events over a limit are not handled; the owner is told once an hour. An automation that fails 10 times in a row is turned off, and one never sets itself off again through what it does.</p>
      {num('maxRunsPerHour', 'Runs per hour, all automations together')}
      {num('maxRunsPerAutomationPerHour', 'Runs per hour for one automation')}
      {canManage && <div className="flex items-center gap-3"><PrimaryButton onClick={save}>Save</PrimaryButton>{note && <span role="status" className="text-sm">{note}</span>}</div>}
    </div>
  );
}
