import { useMemo, useState } from 'react';
import { ALL_PROJECT_PERMISSIONS, ALL_TASK_FLOW_PERMISSIONS } from '@shared/constants/permissions';
import { permissionGroup, permissionLabel } from '@shared/constants/permissionCatalog';
import { useAuth } from '../contexts/useAuth';
import { accessApi, projectsApi, type AccessExplanation, type AccessProfile, type AccessSource, type ProjectSummary } from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { Field, Select, StatusPill, TextInput } from './moduleKit';

const OPEN_PROJECT = 'project.project.read';
const PROJECT_CODES = new Set<string>(ALL_PROJECT_PERMISSIONS);
const CATALOG = [...new Set<string>([...ALL_TASK_FLOW_PERMISSIONS, ...ALL_PROJECT_PERMISSIONS])].map((code) => ({
  code,
  label: code === OPEN_PROJECT ? 'Open projects' : permissionLabel(code),
  group: permissionGroup(code),
}));
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4';
const muted = 'text-[color:var(--text-muted)]';

function Sources({ sources }: { sources: AccessSource[] }) {
  return (
    <ul className="space-y-1 text-[13px]">
      {sources.map((s, i) => (
        <li key={i}>
          {s.label}
          {s.because.length > 0 && <span className={`block text-[12px] ${muted}`}>Comes with: {s.because.map((b) => b.label).join(', ')}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Where everything this person can do comes from, and a "Can they…?" search (AUT-98). */
export function UserAccess({ userId }: { userId: string }) {
  const { token } = useAuth();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [profile, setProfile] = useState<AccessProfile | null>(null);
  const [answer, setAnswer] = useState<AccessExplanation | null>(null);
  const [error, setError] = useState('');

  useLoad(token ?? null, async (active) => {
    const r = await projectsApi.listAllSummary(token!);
    if (active() && r.success && r.data) setProjects(r.data.data);
  });
  const { loading } = useLoad(token ? `${token}|${userId}|${projectId}` : null, async (active) => {
    const r = await accessApi.profile(userId, projectId, token!);
    if (!active()) return;
    setProfile(r.success && r.data ? r.data : null);
    setError(r.success ? '' : (r.message ?? 'Access could not be loaded'));
  });
  const { loading: asking } = useLoad(token && picked ? `${token}|${userId}|${projectId}|${picked}` : null, async (active) => {
    const r = await accessApi.explain(userId, picked!, projectId, token!);
    if (!active()) return;
    setAnswer(r.success && r.data ? r.data : null);
    if (!r.success) setError(r.message ?? 'This could not be checked');
  });

  const matches = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return CATALOG.filter((p) => words.every((w) => `${p.label} ${p.group} ${p.code}`.toLowerCase().includes(w))).slice(0, 12);
  }, [query]);

  // One card per source; a permission with two sources is listed under both.
  const groups = useMemo(() => {
    const out = new Map<string, Array<{ code: string; label: string; group: string }>>();
    for (const p of profile?.permissions ?? []) for (const s of p.sources) out.set(s.label, [...(out.get(s.label) ?? []), p]);
    return [...out].sort((a, b) => b[1].length - a[1].length);
  }, [profile]);

  return (
    <div className="space-y-4">
      <div className={`${card} space-y-3`}>
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <Field label="Can they…?">
            <TextInput type="search" value={query} placeholder="For example: edit issues, approve leave" onChange={(e) => { setQuery(e.target.value); setPicked(null); }} />
          </Field>
          <Field label="In project">
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">Whole workspace</option>
              {projects.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {!picked && matches.length > 0 && (
          <ul className="divide-y divide-[color:var(--border-subtle)] text-[13px]">
            {matches.map((p) => (
              <li key={p.code}>
                <button type="button" className="flex w-full flex-wrap items-baseline gap-x-2 py-1.5 text-left hover:text-[color:var(--accent)]" onClick={() => setPicked(p.code)}>
                  <span className="font-medium">{p.label}</span>
                  <span className={`text-[12px] ${muted}`}>
                    {p.group}
                    {PROJECT_CODES.has(p.code) ? ', per project' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {!picked && query.trim() && matches.length === 0 && <p className={`text-[13px] ${muted}`}>No permission matches this.</p>}
        {picked && !asking && answer && (
          <div className="space-y-2" aria-live="polite">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {answer.needsProject ? <StatusPill label="Depends on the project" tone="amber" /> : <StatusPill label={answer.allowed ? 'Yes' : 'No'} tone={answer.allowed ? 'green' : 'slate'} />}
              {answer.permission.code === OPEN_PROJECT ? 'Open projects' : answer.permission.label}
              {answer.project && <span className={`font-normal ${muted}`}>in {answer.project.name}</span>}
            </div>
            <Sources sources={answer.sources} />
            {answer.notes.map((n) => (
              <p key={n} className={`text-[13px] ${muted}`}>
                {n}
              </p>
            ))}
            {answer.allowed && PROJECT_CODES.has(answer.permission.code) && <p className={`text-[12px] ${muted}`}>The project's own rules can still stop a particular change.</p>}
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-rose-500">
          {error}
        </p>
      )}
      {loading && !profile && <p className={`text-sm ${muted}`}>Loading access…</p>}
      {profile && !profile.user.enabled && <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm">This account is disabled, so they cannot use any of this.</p>}
      {profile && groups.length === 0 && <p className={`text-sm ${muted}`}>{profile.project ? 'They have no access to this project.' : 'They have no permissions.'}</p>}

      {profile && profile.revoked.length > 0 && (
        <details className={card} open>
          <summary className="cursor-pointer text-sm font-semibold">Taken away by an exception ({profile.revoked.length})</summary>
          <ul className="mt-2 space-y-1 text-[13px]">
            {profile.revoked.map((r) => (
              <li key={r.code}>
                {r.label}
                <span className={muted}>
                  {r.by ? `, by ${r.by}` : ''}
                  {r.stillHeld ? ' (still held, because another permission includes it)' : ''}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {groups.map(([label, list]) => (
        <details key={label} className={card}>
          <summary className="cursor-pointer text-sm font-semibold">
            {label} <span className={`font-normal ${muted}`}>({list.length})</span>
          </summary>
          <ul className="mt-2 grid gap-x-4 gap-y-1 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
            {list.map((p) => (
              <li key={p.code} title={p.code}>
                {p.label} <span className={`text-[12px] ${muted}`}>{p.group}</span>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}
