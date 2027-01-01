import { useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { ResponsiveContainer } from '../components/charts/ResponsiveContainer';
import { useAuth } from '../contexts/useAuth';
import { sprintsApi, projectsApi, SPRINT_GOAL_OUTCOME_LABEL, type Sprint, type Project, type SprintGoalOutcome, type SprintHoursReport } from '../lib/api';
import { SprintRetroPanel } from '../components/ai/AiPanels';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { useLoad } from '../lib/useLoad';
import PinButton from '../components/bookmarks/PinButton';

export default function SprintReport() {
  const { projectId, sprintId } = useParams<{ projectId: string; sprintId: string }>();
  const { token } = useAuth();
  const [sprint, setSprint] = useState<Sprint | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [report, setReport] = useState<{
    burndown: { date: string; ideal: number; actual: number }[];
    hours?: SprintHoursReport;
    velocity: { sprintName: string; completedSP: number }[];
    summary: {
      totalIssues: number;
      completedIssues: number;
      remainingIssues: number;
      storyPointsCommitted: number;
      storyPointsCompleted: number;
      storyPointsRemaining: number;
    };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcomeError, setOutcomeError] = useState('');
  // Burndown in story points or in remaining hours (AUT-127).
  const [unit, setUnit] = useState<'points' | 'hours'>('points');

  async function recordOutcome(goalOutcome: SprintGoalOutcome) {
    if (!token || !sprintId) return;
    setOutcomeError('');
    const res = await sprintsApi.update(sprintId, { goalOutcome }, token);
    if (res.success && res.data) setSprint(res.data);
    else setOutcomeError(res.message ?? 'Could not save whether the goal was met');
  }

  const { loading } = useLoad((!token || !projectId || !sprintId) ? null : `${token}|${projectId}|${sprintId}`, async (active) => {
    if (!token || !projectId || !sprintId) return;
    setError(null);
    await Promise.all([
      sprintsApi.get(sprintId, token),
      projectsApi.get(projectId, token),
      sprintsApi.getReport(projectId, sprintId, token),
    ]).then(([sprintRes, projectRes, reportRes]) => {
      if (!active()) return;
      if (sprintRes.success && sprintRes.data) setSprint(sprintRes.data);
      if (projectRes.success && projectRes.data) setProject(projectRes.data);
      if (reportRes.success && reportRes.data) {
        setReport(reportRes.data);
      } else {
        setReport(null);
        setError(reportRes.message ?? 'Failed to load sprint report');
      }
    });
  });

  if (loading) {
    return <ModuleLoader label="Loading report…" />;
  }

  if (!report) {
    return (
      <div className="p-8 animate-fade-in">
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6">
          <p className="text-sm text-red-400">{error ?? 'Unable to load sprint report.'}</p>
          <Link to={`/projects/${projectId}/sprints`} className="inline-block mt-3 text-sm text-[color:var(--accent)] hover:underline">
            ← Back to sprints
          </Link>
        </div>
      </div>
    );
  }

  const { burndown, velocity, summary, hours } = report;
  const chart = unit === 'hours' && hours ? hours.points : burndown;

  return (
    <div className="p-8 animate-fade-in">
      <div className="mb-6">
        <Link
          to={`/projects/${projectId}/sprints`}
          className="text-sm text-[color:var(--accent)] hover:underline"
        >
          ← Back to sprints
        </Link>
        <div className="mt-2 flex items-center gap-2">
          <h1 className="text-xl font-semibold text-[color:var(--text-primary)]">
            {sprint?.name ?? 'Sprint'} Report
          </h1>
          {sprintId && <PinButton type="sprint" id={sprintId} />}
        </div>
        <p className="text-sm text-[color:var(--text-muted)] mt-0.5">
          {project?.name}
        </p>
      </div>

      <div className="mb-6 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4" aria-label="Sprint goal">
        <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Sprint goal</p>
        {sprint?.goal ? (
          <p className="text-sm text-[color:var(--text-primary)] mt-1">{sprint.goal}</p>
        ) : (
          <p className="text-sm text-[color:var(--text-muted)] mt-1">No goal was set for this sprint.</p>
        )}
        {sprint?.goal && sprint.status === 'completed' && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
            {sprint.goalOutcome ? (
              <span className="font-medium text-[color:var(--text-primary)]">{SPRINT_GOAL_OUTCOME_LABEL[sprint.goalOutcome]}</span>
            ) : (
              <span className="text-[color:var(--text-muted)]">Was the goal met?</span>
            )}
            {(['met', 'partly', 'not_met'] as SprintGoalOutcome[])
              .filter((o) => o !== sprint.goalOutcome)
              .map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => recordOutcome(o)}
                  className="px-2 py-1 rounded-md border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
                >
                  {sprint.goalOutcome ? `Change to ${SPRINT_GOAL_OUTCOME_LABEL[o].toLowerCase()}` : o === 'met' ? 'Yes' : o === 'partly' ? 'Partly' : 'No'}
                </button>
              ))}
          </div>
        )}
        {sprint?.goalNote && <p className="mt-1 text-xs text-[color:var(--text-muted)]">{sprint.goalNote}</p>}
        {outcomeError && <p className="mt-1 text-xs text-red-400" role="alert">{outcomeError}</p>}
      </div>

      {token && sprintId && (
        <div className="mb-6">
          <SprintRetroPanel sprintId={sprintId} token={token} />
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Total issues</p>
          <p className="text-2xl font-semibold text-[color:var(--text-primary)] mt-1">{summary.totalIssues}</p>
        </div>
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Completed</p>
          <p className="text-2xl font-semibold text-green-500 mt-1">{summary.completedIssues}</p>
        </div>
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Story points committed</p>
          <p className="text-2xl font-semibold text-[color:var(--text-primary)] mt-1">{summary.storyPointsCommitted}</p>
        </div>
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
          <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Story points completed</p>
          <p className="text-2xl font-semibold text-green-500 mt-1">{summary.storyPointsCompleted}</p>
        </div>
      </div>

      {hours && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 -mt-4 mb-8" aria-label="Sprint hours">
          <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Original estimate</p>
            <p className="text-2xl font-semibold text-[color:var(--text-primary)] mt-1">{hours.originalHours} h</p>
          </div>
          <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Logged</p>
            <p className="text-2xl font-semibold text-[color:var(--text-primary)] mt-1">{hours.loggedHours} h</p>
          </div>
          <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <p className="text-[11px] font-medium text-[color:var(--text-muted)] uppercase tracking-wider">Remaining</p>
            <p className={`text-2xl font-semibold mt-1 ${hours.loggedHours + hours.remainingHours > hours.originalHours && hours.originalHours > 0 ? 'text-amber-500' : 'text-[color:var(--text-primary)]'}`}>
              {hours.remainingHours} h
            </p>
            {hours.unestimated > 0 && <p className="text-[11px] text-[color:var(--text-muted)] mt-1">{hours.unestimated} issues have no estimate</p>}
          </div>
        </div>
      )}

      {chart.length > 0 && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 mb-8">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-[color:var(--text-primary)]">Burndown{unit === 'hours' ? ' (remaining hours)' : ' (story points)'}</h2>
            {hours && (
              <div className="flex rounded-lg border border-[color:var(--border-subtle)] p-0.5 text-xs" role="group" aria-label="Burndown unit">
                {(['points', 'hours'] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    aria-pressed={unit === u}
                    onClick={() => setUnit(u)}
                    className={`px-2.5 py-1 rounded-md ${unit === u ? 'bg-[color:var(--accent)]/15 text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}`}
                  >
                    {u === 'points' ? 'Story points' : 'Hours'}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chart}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="date" stroke="var(--text-muted)" fontSize={11} tickFormatter={(v) => v.slice(5)} />
                <YAxis stroke="var(--text-muted)" fontSize={11} />
                <Tooltip
                  contentStyle={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 8 }}
                  labelStyle={{ color: 'var(--text-primary)' }}
                />
                <Legend />
                <Line type="monotone" dataKey="ideal" stroke="var(--text-muted)" strokeDasharray="5 5" name="Ideal" dot={false} />
                <Line type="monotone" dataKey="actual" stroke="var(--accent)" name="Actual" dot={{ r: 2 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {velocity.length > 0 && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6">
          <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-4">Velocity (last 10 sprints)</h2>
          <div className="h-[250px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={velocity} margin={{ top: 5, right: 5, left: 5, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
                <XAxis dataKey="sprintName" stroke="var(--text-muted)" fontSize={10} tick={{ fill: 'var(--text-muted)' }} />
                <YAxis stroke="var(--text-muted)" fontSize={11} />
                <Tooltip
                  contentStyle={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', borderRadius: 8 }}
                />
                <Bar dataKey="completedSP" fill="var(--accent)" name="Completed SP" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
}
