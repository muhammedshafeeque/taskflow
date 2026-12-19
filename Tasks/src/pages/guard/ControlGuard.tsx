import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AlertPanel } from '../../components/guard/AlertPanel';
import { areaLabel, AREAS, levelOf, LEVELS, STATUS_LABEL, when } from '../../components/guard/guardFormat';
import { GuardSettings } from '../../components/guard/GuardSettings';
import { GhostButton, SectionPage, Select } from '../../components/moduleKit';
import { useAuth } from '../../contexts/useAuth';
import { guardApi, type GuardArea, type GuardInbox, type GuardLevel } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';

type View = 'open' | 'case' | 'done';
const VIEWS: Array<{ id: View; label: string; empty: string }> = [
  { id: 'open', label: 'To check', empty: 'Nothing unusual to check.' },
  { id: 'case', label: 'Cases', empty: 'No open cases.' },
  { id: 'done', label: 'Done', empty: 'Nothing has been decided yet.' },
];

/** Control guard (AUT-110): unusual money and access activity, with the evidence, for the people who check it. */
export function ControlGuard() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const manage = canAny(user, 'taskflow.guard.manage');
  const tabs = [...VIEWS, ...(manage ? [{ id: 'settings' as const, label: 'Settings' }] : [])];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'open';
  return (
    <SectionPage title="Control guard" subtitle="Unusual money and access activity, with the evidence. Nobody sees an alert they are involved in.">
      <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]">
        {tabs.map((t) => (
          <button key={t.id} aria-pressed={tab === t.id} onClick={() => setParams(t.id === 'open' ? {} : { tab: t.id }, { replace: true })} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.id ? 'border-[color:var(--accent)]' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'settings' ? <GuardSettings /> : <Inbox key={tab} view={tab} />}
    </SectionPage>
  );
}

function Inbox({ view }: { view: View }) {
  const { token } = useAuth();
  const [data, setData] = useState<GuardInbox | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [running, setRunning] = useState(false);
  const [area, setArea] = useState<GuardArea | ''>('');
  const [level, setLevel] = useState<GuardLevel | ''>('');
  const [selected, setSelected] = useState<string | null>(null);
  const { reload } = useLoad(token ? `guard-${view}` : null, async (active) => {
    const r = await guardApi.alerts(view, token!);
    if (!active()) return;
    if (r.data) setData(r.data);
    setError(r.success ? '' : (r.message ?? 'Could not load the alerts'));
  });
  if (!data) return <p role={error ? 'alert' : undefined} className="text-sm text-[color:var(--text-muted)]">{error || 'Loading…'}</p>;

  const run = async () => {
    setRunning(true);
    setNote('');
    const r = await guardApi.run(token!);
    setRunning(false);
    setNote(r.success ? 'Checked just now' : (r.message ?? 'Could not check'));
    reload();
  };
  const shown = data.alerts.filter((a) => (!area || a.area === area) && (!level || a.level === level));

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {AREAS.map((a) => {
          const mine = data.alerts.filter((x) => x.area === a.id);
          const high = mine.filter((x) => x.level === 'high').length;
          return (
            <button key={a.id} aria-pressed={area === a.id} onClick={() => setArea(area === a.id ? '' : a.id)} className={`rounded-2xl border bg-[color:var(--bg-surface)] p-4 text-left transition ${area === a.id ? 'border-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] hover:border-[color:var(--border-emphasis)]'}`}>
              <span className="text-sm font-semibold">{a.label}</span>
              <span className="mt-1 block text-3xl font-semibold tabular-nums">{mine.length}</span>
              <span className={`text-xs ${high ? 'text-rose-500' : 'text-[color:var(--text-muted)]'}`}>{high ? `${high} high risk` : 'none high risk'}</span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Select aria-label="Risk level" value={level} onChange={(e) => setLevel(e.target.value as GuardLevel | '')} className="!w-40">
          <option value="">All levels</option>
          {LEVELS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
        </Select>
        <span className="text-[color:var(--text-muted)]">{data.counts.open} to check, {data.counts.case} open cases, {data.counts.done} done</span>
        <span className="ml-auto flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
          {note || (data.lastRun ? `Last full check ${when(data.lastRun.at)}` : 'Not checked yet; it runs every night')}
          {data.canManage && <GhostButton disabled={running} onClick={run}>{running ? 'Checking…' : 'Check now'}</GhostButton>}
        </span>
      </div>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {Boolean(data.lastRun?.failed.length) && <p role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm">Could not be checked last time, so alerts may be missing: {data.lastRun!.failed.join(', ')}.</p>}

      <div className={`grid items-start gap-5 ${selected ? 'xl:grid-cols-[minmax(0,1fr)_460px]' : ''}`}>
        <ul aria-label="Alerts" className="overflow-hidden rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] divide-y divide-[color:var(--border-subtle)]">
          {!shown.length && <li className="p-6 text-sm text-[color:var(--text-muted)]">{data.alerts.length ? 'No alert matches these filters.' : VIEWS.find((v) => v.id === view)!.empty}</li>}
          {shown.map((a) => (
            <li key={a.id}>
              <button aria-pressed={selected === a.id} onClick={() => setSelected(selected === a.id ? null : a.id)} className={`flex w-full gap-3 px-4 py-3 text-left transition hover:bg-[color:var(--bg-page)] ${selected === a.id ? 'bg-[color:var(--bg-page)]' : ''}`}>
                <span className={`w-1 shrink-0 rounded-full ${levelOf(a.level).bar}`} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{a.summary}</span>
                  <span className="block text-xs text-[color:var(--text-muted)]">
                    {levelOf(a.level).label} risk, {areaLabel(a.area).toLowerCase()}, {a.label.toLowerCase()}{view === 'done' && `, ${STATUS_LABEL[a.status].toLowerCase()}`}
                  </span>
                </span>
                <span className="shrink-0 text-right text-xs text-[color:var(--text-muted)]">{a.owner?.name ?? 'No owner'}<br />{when(a.createdAt)}</span>
              </button>
            </li>
          ))}
        </ul>
        {selected && <AlertPanel key={selected} id={selected} onClose={() => setSelected(null)} onChanged={reload} />}
      </div>
    </div>
  );
}
