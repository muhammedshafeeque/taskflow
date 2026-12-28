import { useEffect, useState } from 'react';
import { healthApi, type CustomerHealthRules, type ProjectHealthRules } from '../../lib/api';

const box = 'h-8 w-24 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2';

/**
 * AUT-243: the rules behind the health colours. "workspace" changes them for every project and customer; "project"
 * sets this project's own, and leaving a value on the workspace's follows the workspace.
 */
export default function HealthRulesEditor({ token, scope, projectId, canEdit = true }: { token: string; scope: 'workspace' | 'project'; projectId?: string; canEdit?: boolean }) {
  const [projects, setProjects] = useState<ProjectHealthRules | null>(null);
  const [customers, setCustomers] = useState<CustomerHealthRules | null>(null);
  const [own, setOwn] = useState<Partial<ProjectHealthRules>>({});
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (scope === 'workspace') {
      healthApi.getSettings(token).then((r) => {
        if (r.success && r.data) {
          setProjects(r.data.projects);
          setCustomers(r.data.customers);
        }
      });
    } else if (projectId) {
      healthApi.getProjectRules(projectId, token).then((r) => {
        if (r.success && r.data) {
          setProjects(r.data.effective);
          setOwn(r.data.own);
        }
      });
    }
  }, [token, scope, projectId]);
  if (!projects) return null;

  async function saveProjects(patch: Record<string, number | boolean | null>) {
    setMsg('');
    if (scope === 'workspace') {
      const r = await healthApi.saveSettings({ projects: patch }, token);
      if (!r.success || !r.data) return setMsg(r.message ?? 'Could not save');
      setProjects(r.data.projects);
    } else if (projectId) {
      const r = await healthApi.saveProjectRules(projectId, patch, token);
      if (!r.success || !r.data) return setMsg(r.message ?? 'Could not save');
      setProjects(r.data);
      setOwn((o) => {
        const next = { ...o };
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete next[k as keyof ProjectHealthRules];
          else (next as Record<string, unknown>)[k] = v;
        }
        return next;
      });
    }
    setMsg('Saved');
  }
  async function saveCustomers(patch: Record<string, number>) {
    setMsg('');
    const r = await healthApi.saveSettings({ customers: patch }, token);
    if (!r.success || !r.data) return setMsg(r.message ?? 'Could not save');
    setCustomers(r.data.customers);
    setMsg('Saved');
  }
  const num = (value: number, onSave: (n: number) => void, disabled = !canEdit) => (
    <input type="number" className={box} defaultValue={value} disabled={disabled} onBlur={(e) => Number(e.target.value) !== value && onSave(Number(e.target.value))} />
  );
  const mine = (k: keyof ProjectHealthRules) => scope === 'project' && own[k] !== undefined;
  const reset = (k: keyof ProjectHealthRules) =>
    mine(k) && canEdit ? <button type="button" className="text-[11px] text-[color:var(--accent)] hover:underline" onClick={() => void saveProjects({ [k]: null })}>Use the workspace’s</button> : null;

  return (
    <section className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3 text-[12px]">
      <div>
        <h2 className="text-sm font-semibold">Health rules</h2>
        <p className="text-[color:var(--text-muted)]">
          {scope === 'workspace'
            ? 'What makes a project or a customer show as at risk or off track. Each project can set its own in its settings.'
            : 'What makes this project show as at risk or off track. Values you set here win over the workspace’s.'}
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="flex flex-col gap-1">
          Off track when more than this share of dated open issues is overdue (%)
          <span className="flex items-center gap-2">
            {num(projects.overdueSharePct, (n) => void saveProjects({ overdueSharePct: n }), !canEdit || scope === 'workspace')}
            {scope === 'workspace' && <span className="text-[color:var(--text-muted)]">Set in the risk radar, Overdue work</span>}
            {reset('overdueSharePct')}
          </span>
        </label>
        <label className="flex flex-col gap-1">
          At risk when nothing was completed in (days)
          <span className="flex items-center gap-2">{num(projects.noProgressDays, (n) => void saveProjects({ noProgressDays: n }))}{reset('noProgressDays')}</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={projects.lateMilestoneOffTrack} disabled={!canEdit} onChange={(e) => void saveProjects({ lateMilestoneOffTrack: e.target.checked })} />
          A late milestone makes the project off track {reset('lateMilestoneOffTrack')}
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={projects.anyOverdueAtRisk} disabled={!canEdit} onChange={(e) => void saveProjects({ anyOverdueAtRisk: e.target.checked })} />
          One overdue issue makes the project at risk {reset('anyOverdueAtRisk')}
        </label>
        {scope === 'workspace' && customers && (
          <>
            <label className="flex flex-col gap-1">
              A ticket is close to its SLA within (hours)
              {num(customers.slaAtRiskHours, (n) => void saveCustomers({ slaAtRiskHours: n }))}
            </label>
            <label className="flex flex-col gap-1">
              Flag a contract renewing within (days)
              {num(customers.renewalWarnDays, (n) => void saveCustomers({ renewalWarnDays: n }))}
            </label>
          </>
        )}
      </div>
      {msg && <p className="text-[color:var(--text-muted)]">{msg}</p>}
    </section>
  );
}
