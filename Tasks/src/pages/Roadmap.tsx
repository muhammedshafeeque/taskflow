import { useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { FiEdit2, FiPlus, FiTrash2 } from 'react-icons/fi';
import { milestonesApi, projectsApi, roadmapsApi, type Milestone, type Project, type Roadmap, type ProjectTimeline } from '../lib/api';
import { useProjectPermissions } from '../hooks/useProjectPermissions';
import { PROJECT_PERMISSIONS } from '@shared/constants/permissions';
import RoadmapLanes, { type LaneMode } from '../components/roadmap/RoadmapLanes';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { useLoad } from '../lib/useLoad';

type RoadmapDraft = { id: string | null; name: string; description: string; startDate: string; endDate: string; milestoneIds: string[] };
const emptyDraft = (): RoadmapDraft => ({ id: null, name: '', description: '', startDate: '', endDate: '', milestoneIds: [] });
const day = (v?: string) => (v ? v.slice(0, 10) : '');
const fieldCls = 'block w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm';

export default function RoadmapPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const [project, setProject] = useState<Project | null>(null);
  const [timeline, setTimeline] = useState<ProjectTimeline | null>(null);
  const [roadmaps, setRoadmaps] = useState<Roadmap[]>([]);
  const [selectedRoadmapId, setSelectedRoadmapId] = useState<string | null>(null);
  const [laneMode, setLaneMode] = useState<LaneMode>('epic');
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [draft, setDraft] = useState<RoadmapDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { can } = useProjectPermissions(projectId);
  const canEdit = can(PROJECT_PERMISSIONS.ROADMAP.ROADMAP.UPDATE);

  const { loading } = useLoad((!token || !projectId) ? null : `${token}|${projectId}`, async (active) => {
    if (!token || !projectId) return;
    await Promise.all([
      projectsApi.get(projectId, token),
      projectsApi.getTimeline(projectId, token),
      roadmapsApi.list(projectId, token),
      milestonesApi.list(projectId, token),
    ]).then(([projRes, tlRes, roadRes, msRes]) => {
      if (!active()) return;
      if (msRes.success && msRes.data) setMilestones(Array.isArray(msRes.data) ? msRes.data : []);
      if (projRes.success && projRes.data) setProject(projRes.data);
      if (tlRes.success && tlRes.data) setTimeline(tlRes.data);
      if (roadRes.success && roadRes.data) {
        const list = Array.isArray(roadRes.data) ? roadRes.data : [];
        setRoadmaps(list);
        if (list.length && !selectedRoadmapId) setSelectedRoadmapId(list[0]._id);
      }
    });
  });

  const milestoneFilterIds = useMemo(() => {
    if (!selectedRoadmapId) return undefined;
    const r = roadmaps.find((x) => x._id === selectedRoadmapId);
    if (!r?.milestoneIds?.length) return undefined;
    return new Set(r.milestoneIds);
  }, [selectedRoadmapId, roadmaps]);

  async function saveDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !projectId || !draft) return;
    if (!draft.name.trim()) return setError('Give the roadmap a name.');
    if (draft.startDate && draft.endDate && draft.endDate < draft.startDate) return setError('The roadmap cannot end before it starts.');
    setSaving(true);
    const body = { name: draft.name.trim(), description: draft.description.trim(), startDate: draft.startDate, endDate: draft.endDate, milestoneIds: draft.milestoneIds };
    const res = draft.id ? await roadmapsApi.update(projectId, draft.id, body, token) : await roadmapsApi.create(projectId, body, token);
    setSaving(false);
    if (!res.success || !res.data) return setError(res.message || 'Could not save the roadmap.');
    const saved = res.data;
    setRoadmaps((prev) => (draft.id ? prev.map((r) => (r._id === saved._id ? saved : r)) : [...prev, saved]));
    setSelectedRoadmapId(saved._id);
    setDraft(null);
    setError(null);
  }

  async function deleteRoadmap(r: Roadmap) {
    if (!token || !projectId || !confirm(`Delete roadmap "${r.name}"? Its milestones stay.`)) return;
    const res = await roadmapsApi.delete(projectId, r._id, token);
    if (!res.success) return setError(res.message || 'Could not delete the roadmap.');
    setRoadmaps((prev) => prev.filter((x) => x._id !== r._id));
    if (selectedRoadmapId === r._id) setSelectedRoadmapId(null);
    if (draft?.id === r._id) setDraft(null);
  }

  const selected = roadmaps.find((r) => r._id === selectedRoadmapId) ?? null;

  if (loading) {
    return <ModuleLoader label="Loading roadmap…" />;
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col p-6">
      <div className="mb-4 flex shrink-0 items-center justify-between flex-wrap gap-4">
        <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">
          Roadmap {project ? `· ${project.name}` : ''}
        </h1>
        <div className="flex flex-wrap items-center gap-3">
          <select
            value={laneMode}
            onChange={(e) => setLaneMode(e.target.value as LaneMode)}
            className="px-3 py-1.5 rounded-md bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-sm"
          >
            <option value="epic">By epic</option>
            <option value="release">By release</option>
            <option value="milestone">By milestone</option>
          </select>
          {roadmaps.length > 0 && (
            <select
              value={selectedRoadmapId ?? ''}
              onChange={(e) => setSelectedRoadmapId(e.target.value || null)}
              className="px-3 py-1.5 rounded-md bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-sm"
            >
              <option value="">All milestones</option>
              {roadmaps.map((r) => (
                <option key={r._id} value={r._id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
          {canEdit && (
            <>
              {selected && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setDraft({ id: selected._id, name: selected.name, description: selected.description ?? '', startDate: day(selected.startDate), endDate: day(selected.endDate), milestoneIds: [...(selected.milestoneIds ?? []).map(String)] });
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-sm"
                    aria-label={`Edit roadmap ${selected.name}`}
                  >
                    <FiEdit2 className="w-4 h-4" /> Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteRoadmap(selected)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-red-500/40 text-sm text-red-500"
                    aria-label={`Delete roadmap ${selected.name}`}
                  >
                    <FiTrash2 className="w-4 h-4" /> Delete
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setDraft(emptyDraft());
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] text-sm"
              >
                <FiPlus className="w-4 h-4" /> New roadmap
              </button>
            </>
          )}
        </div>
      </div>
      {error && (
        <div role="alert" className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-500 flex justify-between gap-2">
          {error}
          <button type="button" className="underline" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {draft && (
        <form onSubmit={saveDraft} className="mb-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3" aria-label={draft.id ? 'Edit roadmap' : 'New roadmap'}>
          <h2 className="text-sm font-semibold">{draft.id ? 'Edit roadmap' : 'New roadmap'}</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs text-[color:var(--text-muted)]">
              Name
              <input value={draft.name} onChange={(e) => setDraft((d) => d && { ...d, name: e.target.value })} className={fieldCls} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              Description
              <input value={draft.description} onChange={(e) => setDraft((d) => d && { ...d, description: e.target.value })} className={fieldCls} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              Start
              <input type="date" value={draft.startDate} onChange={(e) => setDraft((d) => d && { ...d, startDate: e.target.value })} className={fieldCls} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              End
              <input type="date" value={draft.endDate} onChange={(e) => setDraft((d) => d && { ...d, endDate: e.target.value })} className={fieldCls} />
            </label>
          </div>
          <fieldset>
            <legend className="text-xs text-[color:var(--text-muted)] mb-1">Milestones on this roadmap</legend>
            {milestones.length === 0 ? (
              <p className="text-xs text-[color:var(--text-muted)]">This project has no milestones yet. Add them in project settings.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {milestones.map((m) => {
                  const on = draft.milestoneIds.includes(m._id);
                  return (
                    <label key={m._id} className="inline-flex items-center gap-1.5 text-sm rounded border border-[color:var(--border-subtle)] px-2 py-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => setDraft((d) => d && { ...d, milestoneIds: on ? d.milestoneIds.filter((x) => x !== m._id) : [...d.milestoneIds, m._id] })}
                      />
                      {m.name}
                    </label>
                  );
                })}
              </div>
            )}
          </fieldset>
          <div className="flex gap-2">
            <button type="submit" disabled={saving} className="px-3 py-1.5 rounded-md bg-[color:var(--accent)] text-white text-xs font-medium disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button type="button" onClick={() => setDraft(null)} className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-xs font-medium">
              Cancel
            </button>
          </div>
        </form>
      )}
      {!timeline ? (
        <p className="text-sm text-[color:var(--text-muted)]">Failed to load timeline data.</p>
      ) : (
        <RoadmapLanes
          timeline={timeline}
          project={project}
          projectId={projectId!}
          laneMode={laneMode}
          milestoneFilterIds={milestoneFilterIds}
        />
      )}
    </div>
  );
}
