import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { projectsApi, type Project, type ProjectTimeline, type ReschedulePreview } from '../lib/api';
import { buildGanttTasks } from '../lib/ganttTimeline';
import FrappeGantt from 'frappe-gantt';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { useLoad } from '../lib/useLoad';

export default function GanttPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const { token } = useAuth();
  const containerRef = useRef<HTMLDivElement>(null);
  const ganttRef = useRef<InstanceType<typeof FrappeGantt> | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [timeline, setTimeline] = useState<ProjectTimeline | null>(null);
  const [showMilestones, setShowMilestones] = useState(true);
  const [showBaseline, setShowBaseline] = useState(true);
  const [highlightCritical, setHighlightCritical] = useState(true);
  const [collapseSubtasks, setCollapseSubtasks] = useState(false);
  const [baselineSaving, setBaselineSaving] = useState(false);
  // Moving an issue that others depend on (AUT-130): what would shift, waiting for a choice.
  const [pending, setPending] = useState<{ preview: ReschedulePreview; startDate: string; dueDate: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [rescheduleError, setRescheduleError] = useState('');

  const { loading, reload: load } = useLoad(token && projectId ? `${token}:${projectId}` : null, async (active) => {
    const [projRes, tlRes] = await Promise.all([projectsApi.get(projectId!, token!), projectsApi.getTimeline(projectId!, token!)]);
    if (!active()) return;
    if (projRes.success && projRes.data) setProject(projRes.data);
    setTimeline(tlRes.success && tlRes.data ? tlRes.data : null);
  });

  const ganttTasks = timeline
    ? buildGanttTasks({
        timeline,
        showIssues: true,
        showMilestones,
        showBaseline,
        highlightCritical,
        collapseSubtasks,
      })
    : [];

  const [containerHeight, setContainerHeight] = useState(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateHeight = () => {
      const h = el.offsetHeight || el.getBoundingClientRect().height;
      if (h > 0) setContainerHeight(h);
    };
    updateHeight();
    const ro = new ResizeObserver((entries) => {
      const { height } = entries[0]?.contentRect ?? {};
      if (height && height > 0) setContainerHeight(height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ganttTasks.length]);

  useEffect(() => {
    if (!containerRef.current || ganttTasks.length === 0 || containerHeight <= 0 || !token) {
      if (ganttRef.current && containerRef.current) {
        ganttRef.current.clear?.();
        ganttRef.current = null;
      }
      return;
    }

    if (ganttRef.current) {
      ganttRef.current.clear?.();
      ganttRef.current = null;
    }

    const issueKeyById = new Map(timeline?.issues.map((i) => [i.id, i.key]) ?? []);

    const gantt = new FrappeGantt(containerRef.current, ganttTasks, {
      view_mode: 'Month',
      view_modes: ['Day', 'Week', 'Month'],
      readonly: false,
      container_height: containerHeight,
      on_click: (task: { id: string }) => {
        if (task.id.startsWith('baseline-') || task.id.startsWith('milestone-')) return;
        const key = issueKeyById.get(task.id);
        if (key && projectId) {
          navigate(`/projects/${projectId}/issues/${encodeURIComponent(key)}`);
        }
      },
      on_date_change: (task: { id: string; start: string | Date; end: string | Date }, start?: string | Date, end?: string | Date) => {
        if (!token || !projectId || task.id.startsWith('baseline-') || task.id.startsWith('milestone-')) return;
        const day = (d: string | Date) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10));
        const startDate = day(start ?? task.start);
        const dueDate = day(end ?? task.end);
        void projectsApi.previewReschedule(projectId, { issueId: task.id, startDate, dueDate }, token).then((res) => {
          if (res.success && res.data && res.data.shifts.length > 0) setPending({ preview: res.data, startDate, dueDate });
          else void projectsApi.reschedule(projectId, { issueId: task.id, startDate, dueDate }, token).then(() => load());
        });
      },
    });
    ganttRef.current = gantt;

    return () => {
      gantt.clear?.();
      ganttRef.current = null;
    };
  }, [ganttTasks, containerHeight, token, projectId, navigate, load, timeline]);

  async function finishReschedule(shiftDependents: boolean) {
    if (!token || !projectId || !pending) return;
    setSaving(true);
    const res = await projectsApi.reschedule(projectId, { issueId: pending.preview.issue.id, startDate: pending.startDate, dueDate: pending.dueDate, shiftDependents }, token);
    setSaving(false);
    if (!res.success) {
      setRescheduleError(res.message ?? 'Could not save the new dates');
      return;
    }
    setRescheduleError('');
    setPending(null);
    load();
  }

  async function handleSnapshotBaseline() {
    if (!token || !projectId) return;
    setBaselineSaving(true);
    const res = await projectsApi.snapshotTimelineBaseline(projectId, token);
    setBaselineSaving(false);
    if (res.success) load();
  }

  if (loading) {
    return <ModuleLoader label="Loading timeline…" />;
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col p-6">
      <div className="mb-4 flex shrink-0 flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">
          Gantt {project ? `· ${project.name}` : ''}
        </h1>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-1.5 text-[color:var(--text-muted)]">
            <input type="checkbox" checked={showMilestones} onChange={(e) => setShowMilestones(e.target.checked)} />
            Milestones
          </label>
          <label className="flex items-center gap-1.5 text-[color:var(--text-muted)]">
            <input type="checkbox" checked={showBaseline} onChange={(e) => setShowBaseline(e.target.checked)} />
            Baseline
          </label>
          <label className="flex items-center gap-1.5 text-[color:var(--text-muted)]">
            <input type="checkbox" checked={highlightCritical} onChange={(e) => setHighlightCritical(e.target.checked)} />
            Critical path
          </label>
          <label className="flex items-center gap-1.5 text-[color:var(--text-muted)]">
            <input type="checkbox" checked={collapseSubtasks} onChange={(e) => setCollapseSubtasks(e.target.checked)} />
            Top-level only
          </label>
          <button
            type="button"
            disabled={baselineSaving}
            onClick={handleSnapshotBaseline}
            className="btn-secondary px-3 py-1.5 rounded-md text-xs"
          >
            {baselineSaving ? 'Saving…' : 'Set baseline from current'}
          </button>
        </div>
      </div>
      {highlightCritical && (
        <p className="text-[11px] text-[color:var(--text-muted)] mb-2 shrink-0">
          <span className="inline-block w-3 h-2 rounded-sm bg-red-500/80 mr-1 align-middle" />
          Critical path (zero slack, blocks dependencies)
        </p>
      )}
      {(timeline?.conflicts?.length ?? 0) > 0 && (
        <div className="mb-2 shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300" role="status">
          {timeline!.conflicts!.length} {timeline!.conflicts!.length === 1 ? 'issue starts' : 'issues start'} before the issue blocking {timeline!.conflicts!.length === 1 ? 'it' : 'them'} allows:{' '}
          {timeline!.conflicts!.map((c) => `${c.to.key} (${c.daysEarly} ${c.daysEarly === 1 ? 'day' : 'days'} before ${c.from.key} allows)`).join(', ')}
        </div>
      )}
      {pending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-label="Move dependent issues">
          <div className="w-full max-w-lg rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 shadow-xl">
            <h2 className="text-sm font-semibold">
              Moving {pending.preview.issue.key} to {pending.startDate} – {pending.dueDate} affects {pending.preview.shifts.length} {pending.preview.shifts.length === 1 ? 'issue' : 'issues'}
            </h2>
            <p className="mt-1 text-xs text-[color:var(--text-muted)]">They can move later, keeping their length in working days, or stay where they are and show as conflicts.</p>
            <ul className="mt-3 max-h-60 overflow-y-auto space-y-1.5 text-xs">
              {pending.preview.shifts.map((s) => (
                <li key={s.id}>
                  <span className="font-mono">{s.key}</span> {s.title}: {s.from.startDate} – {s.from.dueDate} → <strong>{s.to.startDate} – {s.to.dueDate}</strong>
                  <span className="text-[color:var(--text-muted)]"> (after {s.because})</span>
                </li>
              ))}
            </ul>
            {rescheduleError && <p className="mt-2 text-xs text-red-500" role="alert">{rescheduleError}</p>}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button type="button" className="h-8 px-3 rounded-lg text-xs border border-[color:var(--border-subtle)]" onClick={() => { setPending(null); load(); }} disabled={saving}>
                Cancel
              </button>
              <button type="button" className="h-8 px-3 rounded-lg text-xs border border-[color:var(--border-subtle)]" onClick={() => void finishReschedule(false)} disabled={saving}>
                Keep them where they are
              </button>
              <button type="button" className="btn-primary h-8 px-3 rounded-lg text-xs font-medium" onClick={() => void finishReschedule(true)} disabled={saving}>
                Move {pending.preview.shifts.length} {pending.preview.shifts.length === 1 ? 'issue' : 'issues'}
              </button>
            </div>
          </div>
        </div>
      )}
      {ganttTasks.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">
          No issues with start or due dates. Add dates on issues to see them on the Gantt chart.
        </p>
      ) : (
        <div ref={containerRef} className="gantt-wrapper flex-1 min-h-0" />
      )}
    </div>
  );
}
