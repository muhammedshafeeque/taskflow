import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { GhostButton, SectionPage, Select, TextInput } from '../../components/moduleKit';
import { PersonSelect } from '../../components/people';
import { FollowUps } from '../../components/radar/FollowUps';
import { LevelMark, RadarChart } from '../../components/radar/RadarChart';
import { levelOf, LEVELS, ringLabel, RINGS, trendText } from '../../components/radar/radarFormat';
import { RadarSettings } from '../../components/radar/RadarSettings';
import { RiskDetailPanel } from '../../components/radar/RiskDetailPanel';
import { useAuth } from '../../contexts/useAuth';
import { radarApi, type RadarData, type RadarRing, type Risk, type RiskLevel } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';

type Tab = 'radar' | 'follow-ups' | 'settings';

/** Company risk radar (AUT-106): what is heading for trouble, and why. */
export function RiskRadar() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const canOpen = canAny(user, 'taskflow.radar.read', 'taskflow.radar.manage', 'taskflow.platform.executive.read');
  const tabs: Array<{ id: Tab; label: string }> = [
    ...(canOpen ? [{ id: 'radar' as const, label: 'Radar' }] : []),
    { id: 'follow-ups', label: 'Follow-ups' },
    ...(canAny(user, 'taskflow.radar.manage') ? [{ id: 'settings' as const, label: 'Settings' }] : []),
  ];
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? tabs[0].id;
  return (
    <SectionPage title="Risk radar" subtitle="Projects, customers, people and cash heading for trouble, and why. You see only risks on records you can open.">
      <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]">
        {tabs.map((t) => (
          <button key={t.id} onClick={() => setParams(t.id === 'radar' ? {} : { tab: t.id }, { replace: true })} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.id ? 'border-[color:var(--accent)]' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'radar' && <Radar />}
      {tab === 'follow-ups' && <FollowUps />}
      {tab === 'settings' && <RadarSettings />}
    </SectionPage>
  );
}

const uniq = <T,>(list: T[]) => [...new Set(list)];

function Radar() {
  const { token } = useAuth();
  const [data, setData] = useState<RadarData | null>(null);
  const [error, setError] = useState('');
  const [fresh, setFresh] = useState(0);
  const [ring, setRing] = useState<RadarRing | null>(null);
  const [levels, setLevels] = useState<RiskLevel[]>(['red', 'amber']);
  const [department, setDepartment] = useState('');
  const [team, setTeam] = useState('');
  const [owner, setOwner] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const { loading, reload } = useLoad(token ? `radar-${fresh}` : null, async (active) => {
    const r = await radarApi.get(token!, fresh > 0);
    if (!active()) return;
    if (r.data) setData(r.data);
    setError(r.success ? '' : (r.message ?? 'Could not load the radar'));
  });
  if (!data) return error ? <p role="alert" className="text-sm text-rose-500">{error}</p> : <p className="text-sm text-[color:var(--text-muted)]">Working out the risks…</p>;

  const q = search.trim().toLowerCase();
  const matching = data.risks.filter(
    (r) => (!department || r.departments.includes(department)) && (!team || r.teamIds.includes(team)) && (!owner || (owner === 'none' ? !r.owner : r.owner?.id === owner)) && (!q || [r.title, ...r.reasons.map((x) => x.text)].some((t) => t.toLowerCase().includes(q)))
  );
  const shown = matching.filter((r) => (!ring || r.ring === ring) && levels.includes(r.level));
  const departments = uniq(data.risks.flatMap((r) => r.departments)).sort();
  const owners = [...new Map(data.risks.flatMap((r) => (r.owner ? [[r.owner.id, r.owner] as const] : []))).values()].sort((a, b) => a.name.localeCompare(b.name));
  const current = data.risks.find((r) => r.key === selected) ?? null;
  const toggleLevel = (id: RiskLevel) => setLevels((now) => (now.includes(id) ? now.filter((l) => l !== id) : [...now, id]));
  const filtered = Boolean(department || team || owner || q || ring);
  const clear = () => {
    setDepartment('');
    setTeam('');
    setOwner('');
    setSearch('');
    setRing(null);
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[...RINGS].reverse().map((r) => {
          const mine = matching.filter((x) => x.ring === r.id);
          return (
            <button key={r.id} aria-pressed={ring === r.id} onClick={() => setRing(ring === r.id ? null : r.id)} className={`rounded-2xl border bg-[color:var(--bg-surface)] p-4 text-left transition ${ring === r.id ? 'border-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] hover:border-[color:var(--border-emphasis)]'}`}>
              <div className="text-sm font-semibold">{r.label}</div>
              <div className="mt-2 flex gap-4 text-sm">
                {LEVELS.map((l) => (
                  <span key={l.id} className="inline-flex items-center gap-1.5"><LevelMark level={l.id} /><b className="tabular-nums">{mine.filter((x) => x.level === l.id).length}</b><span className="sr-only sm:not-sr-only text-[color:var(--text-muted)]">{l.label.toLowerCase()}</span></span>
                ))}
              </div>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {LEVELS.map((l) => (
          <label key={l.id} className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm">
            <input type="checkbox" checked={levels.includes(l.id)} onChange={() => toggleLevel(l.id)} /> {l.label}
          </label>
        ))}
        {departments.length > 0 && (
          <Select aria-label="Department" value={department} onChange={(e) => setDepartment(e.target.value)} className="!w-44">
            <option value="">All departments</option>
            {departments.map((d) => <option key={d} value={d}>{d}</option>)}
          </Select>
        )}
        {data.teams.length > 0 && (
          <Select aria-label="Team" value={team} onChange={(e) => setTeam(e.target.value)} className="!w-40">
            <option value="">All teams</option>
            {data.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
        )}
        <div className="w-48"><PersonSelect aria-label="Owner" value={owner} onChange={setOwner} people={owners} specialOptions={[{ value: '', label: 'All owners' }, { value: 'none', label: 'No owner' }]} clearValue="" /></div>
        <div className="w-48"><TextInput aria-label="Search risks" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        {filtered && <GhostButton onClick={clear}>Clear filters</GhostButton>}
        <span className="ml-auto flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
          Checked {new Date(data.computedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
          <GhostButton disabled={loading} onClick={() => setFresh((n) => n + 1)}>{loading ? 'Checking…' : 'Check again'}</GhostButton>
        </span>
      </div>

      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {data.failed.length > 0 && <p role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm">Could not be checked this time, so risks may be missing: {data.failed.join(', ')}.</p>}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          <RadarChart risks={shown} selected={selected} onSelect={(r) => setSelected(r.key === selected ? null : r.key)} />
        </div>
        {current ? (
          <RiskDetailPanel key={current.key} risk={current} red={data.redScore} amber={data.amberScore} onClose={() => setSelected(null)} onChanged={reload} />
        ) : (
          <RiskList risks={shown} total={data.risks.length} filtered={filtered} onSelect={setSelected} />
        )}
      </div>
    </div>
  );
}

function RiskList({ risks, total, filtered, onSelect }: { risks: Risk[]; total: number; filtered: boolean; onSelect: (key: string) => void }) {
  return (
    <section aria-label="Risks" className="max-h-[720px] overflow-y-auto rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
      {!risks.length && (
        <p className="p-6 text-sm text-[color:var(--text-muted)]">{total === 0 ? 'Nothing is heading for trouble on the records you can open.' : filtered ? 'No risk matches these filters.' : 'Nothing red or amber. Tick “Watch” to see small signs.'}</p>
      )}
      <ul className="divide-y divide-[color:var(--border-subtle)]">
        {risks.map((r) => {
          const trend = trendText(r.trend);
          return (
            <li key={r.key}>
              <button onClick={() => onSelect(r.key)} className="block w-full px-4 py-3 text-left transition hover:bg-[color:var(--bg-page)]">
                <span className="flex items-center gap-2">
                  <LevelMark level={r.level} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{r.title}</span>
                  {trend && <span title={trend.text} aria-label={trend.text} className={`text-xs ${trend.tone}`}>{trend.icon}</span>}
                  <span className="text-sm font-semibold tabular-nums">{r.score}</span>
                </span>
                <span className="mt-0.5 block pl-[22px] text-xs">{r.reasons.map((x) => x.text).join('; ')}</span>
                <span className="mt-0.5 block pl-[22px] text-xs text-[color:var(--text-muted)]">
                  <span className="sr-only">{levelOf(r.level).label}. </span>
                  {ringLabel(r.ring)}{r.owner && `, ${r.owner.name}`}{r.followUps > 0 && `, ${r.followUps} follow-up${r.followUps === 1 ? '' : 's'} open`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
