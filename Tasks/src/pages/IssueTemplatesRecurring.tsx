import { useState, type FormEvent } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import {
  projectsApi,
  type IssueTemplate,
  type IssueTemplateInput,
  type Project,
  type ProjectMember,
  type RecurrenceRule,
  type RecurringIssueInput,
  type RecurringIssueSeries,
} from '../lib/api';
import { useLoad } from '../lib/useLoad';
import { useProjectPermissions } from '../hooks/useProjectPermissions';

/** Issue templates per type and recurring issues for a project (AUT-129). */

const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
const field = 'w-full h-9 px-2.5 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm';
const btn = 'h-8 px-3 rounded-lg text-xs border border-[color:var(--border-subtle)] hover:border-[color:var(--accent)]/50';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
const csv = (s: string) => s.split(',').map((l) => l.trim()).filter(Boolean);

function describeRule(r: RecurrenceRule): string {
  const every = (unit: string) => (r.interval && r.interval > 1 ? `Every ${r.interval} ${unit}s` : `Every ${unit}`);
  const at = r.time ? ` at ${r.time}` : '';
  const tz = r.timeZone && r.timeZone !== 'UTC' ? ` (${r.timeZone})` : ' (UTC)';
  if (r.frequency === 'cron') return `Schedule "${r.cron}"${tz}`;
  if (r.frequency === 'daily') return `${every('day')}${at}${tz}`;
  if (r.frequency === 'weekly') return `${every('week')} on ${(r.weekdays?.length ? r.weekdays : []).map((d) => WEEKDAYS[d]).join(', ') || 'the start day'}${at}${tz}`;
  return `${every('month')} on day ${r.monthDay ?? 'of the start date'}${at}${tz}`;
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

function TemplateForm({ project, initial, onSave, onCancel }: { project: Project; initial?: IssueTemplate; onSave: (b: IssueTemplateInput) => Promise<string | null>; onCancel: () => void }) {
  const [f, setF] = useState({
    name: initial?.name ?? '',
    issueType: initial?.issueType ?? '',
    isDefault: initial?.isDefault ?? false,
    title: initial?.title ?? '',
    description: initial?.description ?? '',
    checklist: (initial?.checklist ?? []).join('\n'),
    labels: (initial?.labels ?? []).join(', '),
    priority: initial?.priority ?? '',
  });
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const err = await onSave({
      name: f.name.trim(),
      issueType: f.issueType || null,
      isDefault: f.isDefault,
      title: f.title.trim() || null,
      description: f.description,
      checklist: lines(f.checklist),
      labels: csv(f.labels),
      priority: f.priority || null,
    });
    if (err) setError(err);
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-[color:var(--border-subtle)] p-4" aria-label="Template">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Name</span>
          <input className={field} required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Issue type</span>
          <select className={field} value={f.issueType} onChange={(e) => setF({ ...f, issueType: e.target.value })}>
            <option value="">Any type</option>
            {(project.issueTypes ?? []).map((t) => (
              <option key={t.id} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Priority</span>
          <select className={field} value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}>
            <option value="">Leave as chosen</option>
            {(project.priorities ?? []).map((p) => (
              <option key={p.id} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="flex items-center gap-2 text-[12px]">
        <input type="checkbox" checked={f.isDefault} onChange={(e) => setF({ ...f, isDefault: e.target.checked })} />
        Use for every new issue of this type
      </label>
      <label className="block text-[12px] space-y-1">
        <span className="text-[color:var(--text-muted)]">Title to start with ({'{date}'} becomes today)</span>
        <input className={field} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
      </label>
      <label className="block text-[12px] space-y-1">
        <span className="text-[color:var(--text-muted)]">Description (Markdown)</span>
        <textarea className={`${field} h-28 py-2`} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Checklist, one item per line</span>
          <textarea className={`${field} h-20 py-2`} value={f.checklist} onChange={(e) => setF({ ...f, checklist: e.target.value })} />
        </label>
        <label className="block text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Labels, separated by commas</span>
          <input className={field} value={f.labels} onChange={(e) => setF({ ...f, labels: e.target.value })} />
        </label>
      </div>
      {error && <p className="text-[12px] text-red-500" role="alert">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" className="btn-primary h-8 px-3 rounded-lg text-xs font-medium">Save template</button>
        <button type="button" className={btn} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function SeriesForm({
  project,
  members,
  templates,
  initial,
  onSave,
  onCancel,
}: {
  project: Project;
  members: ProjectMember[];
  templates: IssueTemplate[];
  /** A series to edit (AUT-443); without it the form starts a new one. */
  initial?: RecurringIssueSeries;
  onSave: (b: RecurringIssueInput) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [tz] = useState(() => initial?.rule.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [f, setF] = useState(() => ({
    title: initial?.fields.title ?? '',
    type: initial?.fields.type ?? project.issueTypes?.[0]?.name ?? 'Task',
    assignee: initial?.fields.assignee ?? '',
    template: initial?.fields.template ?? '',
    labels: (initial?.fields.labels ?? []).join(', '),
    checklist: (initial?.fields.checklist ?? []).join('\n'),
    frequency: (initial?.rule.frequency ?? 'weekly') as RecurrenceRule['frequency'],
    interval: String(initial?.rule.interval ?? 1),
    weekdays: (initial?.rule.weekdays ?? [1]) as number[],
    monthDay: String(initial?.rule.monthDay ?? 1),
    time: initial?.rule.time ?? '09:00',
    cron: initial?.rule.cron ?? '0 9 * * 1',
    startDate: initial?.startDate ?? new Date().toISOString().slice(0, 10),
    endDate: initial?.endDate ?? '',
    dueOffsetDays: initial?.dueOffsetDays == null ? '' : String(initial.dueOffsetDays),
  }));
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const rule: RecurrenceRule =
      f.frequency === 'cron'
        ? { frequency: 'cron', cron: f.cron.trim(), timeZone: tz }
        : {
            frequency: f.frequency,
            interval: Number(f.interval) || 1,
            time: f.time,
            timeZone: tz,
            ...(f.frequency === 'weekly' ? { weekdays: f.weekdays } : {}),
            ...(f.frequency === 'monthly' ? { monthDay: Number(f.monthDay) || 1 } : {}),
          };
    const err = await onSave({
      fields: {
        // Kept as they were: the form doesn't show them, and saving replaces all the fields.
        ...(initial?.fields.description ? { description: initial.fields.description } : {}),
        ...(initial?.fields.priority ? { priority: initial.fields.priority } : {}),
        title: f.title.trim(),
        type: f.type,
        assignee: f.assignee || null,
        labels: csv(f.labels),
        checklist: lines(f.checklist),
        template: f.template || null,
      },
      rule,
      startDate: f.startDate,
      endDate: f.endDate || null,
      dueOffsetDays: f.dueOffsetDays === '' ? null : Number(f.dueOffsetDays),
    });
    if (err) setError(err);
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-[color:var(--border-subtle)] p-4" aria-label={initial ? `Edit ${initial.fields.title}` : 'Recurring issue'}>
      <label className="block text-[12px] space-y-1">
        <span className="text-[color:var(--text-muted)]">Issue title ({'{date}'} becomes the day it is made)</span>
        <input className={field} required value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Monthly patching {date}" />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Type</span>
          <select className={field} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
            {(project.issueTypes ?? []).map((t) => (
              <option key={t.id} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Assignee</span>
          <select className={field} value={f.assignee} onChange={(e) => setF({ ...f, assignee: e.target.value })}>
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m.user._id} value={m.user._id}>
                {m.user.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Template</span>
          <select className={field} value={f.template} onChange={(e) => setF({ ...f, template: e.target.value })}>
            <option value="">The type's default</option>
            {templates.filter((t) => !t.issueType || t.issueType === f.type).map((t) => (
              <option key={t._id} value={t._id}>
                {t.name}
              </option>
            ))}
            <option value="none">No template</option>
          </select>
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Repeats</span>
          <select className={field} value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as RecurrenceRule['frequency'] })}>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="cron">Custom schedule</option>
          </select>
        </label>
        {f.frequency === 'cron' ? (
          <label className="text-[12px] space-y-1 sm:col-span-3">
            <span className="text-[color:var(--text-muted)]">Schedule: minute hour day-of-month month day-of-week</span>
            <input className={field} value={f.cron} onChange={(e) => setF({ ...f, cron: e.target.value })} />
          </label>
        ) : (
          <>
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">Every</span>
              <input className={field} type="number" min={1} max={365} value={f.interval} onChange={(e) => setF({ ...f, interval: e.target.value })} />
            </label>
            {f.frequency === 'monthly' && (
              <label className="text-[12px] space-y-1">
                <span className="text-[color:var(--text-muted)]">Day of the month</span>
                <input className={field} type="number" min={1} max={31} value={f.monthDay} onChange={(e) => setF({ ...f, monthDay: e.target.value })} />
              </label>
            )}
            <label className="text-[12px] space-y-1">
              <span className="text-[color:var(--text-muted)]">At ({tz})</span>
              <input className={field} type="time" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} />
            </label>
          </>
        )}
      </div>
      {f.frequency === 'weekly' && (
        <fieldset className="flex flex-wrap gap-2 text-[12px]">
          <legend className="sr-only">Weekdays</legend>
          {WEEKDAYS.map((d, i) => (
            <label key={d} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={f.weekdays.includes(i)}
                onChange={(e) => setF({ ...f, weekdays: e.target.checked ? [...f.weekdays, i].sort() : f.weekdays.filter((x) => x !== i) })}
              />
              {d}
            </label>
          ))}
        </fieldset>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Starts</span>
          <input className={field} type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Ends (optional)</span>
          <input className={field} type="date" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} />
        </label>
        <label className="text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Due days after it is made</span>
          <input className={field} type="number" min={0} max={365} value={f.dueOffsetDays} onChange={(e) => setF({ ...f, dueOffsetDays: e.target.value })} placeholder="No due date" />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Checklist, one item per line</span>
          <textarea className={`${field} h-20 py-2`} value={f.checklist} onChange={(e) => setF({ ...f, checklist: e.target.value })} />
        </label>
        <label className="block text-[12px] space-y-1">
          <span className="text-[color:var(--text-muted)]">Labels, separated by commas</span>
          <input className={field} value={f.labels} onChange={(e) => setF({ ...f, labels: e.target.value })} />
        </label>
      </div>
      {error && <p className="text-[12px] text-red-500" role="alert">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" className="btn-primary h-8 px-3 rounded-lg text-xs font-medium">{initial ? 'Save series' : 'Start series'}</button>
        <button type="button" className={btn} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export default function IssueTemplatesRecurring() {
  const { projectId = '' } = useParams<{ projectId: string }>();
  const { token } = useAuth();
  const { can } = useProjectPermissions(projectId);
  const canManageTemplates = can('setting.project_setting.update');
  const canManageSeries = can('issue.issue.create');
  const [project, setProject] = useState<Project | null>(null);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [templates, setTemplates] = useState<IssueTemplate[]>([]);
  const [series, setSeries] = useState<RecurringIssueSeries[]>([]);
  const [editing, setEditing] = useState<IssueTemplate | 'new' | null>(null);
  const [adding, setAdding] = useState(false);
  const [editingSeries, setEditingSeries] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');

  const { reload } = useLoad(token && projectId ? `${projectId}|${token}` : null, async (active) => {
    const [p, m, t, s] = await Promise.all([
      projectsApi.get(projectId, token!),
      projectsApi.getMembers(projectId, token!),
      projectsApi.listIssueTemplates(projectId, token!),
      projectsApi.listRecurringIssues(projectId, token!),
    ]);
    if (!active()) return;
    if (p.success && p.data) setProject(p.data);
    if (m.success && Array.isArray(m.data)) setMembers(m.data);
    if (t.success && Array.isArray(t.data)) setTemplates(t.data);
    if (s.success && Array.isArray(s.data)) setSeries(s.data);
  });

  async function saveTemplate(body: IssueTemplateInput): Promise<string | null> {
    const res = editing && editing !== 'new' ? await projectsApi.updateIssueTemplate(projectId, editing._id, body, token!) : await projectsApi.createIssueTemplate(projectId, body, token!);
    if (!res.success) return res.message ?? 'Could not save the template';
    setEditing(null);
    reload();
    return null;
  }

  async function saveSeries(body: RecurringIssueInput): Promise<string | null> {
    const res = await projectsApi.createRecurringIssue(projectId, body, token!);
    if (!res.success) return res.message ?? 'Could not start the series';
    setAdding(false);
    reload();
    return null;
  }

  async function updateSeries(id: string, body: RecurringIssueInput): Promise<string | null> {
    const res = await projectsApi.updateRecurringIssue(projectId, id, body, token!);
    if (!res.success) return res.message ?? 'Could not save the series';
    setEditingSeries(null);
    reload();
    return null;
  }

  async function act(s: RecurringIssueSeries, action: 'pause' | 'resume' | 'stop') {
    const res = await projectsApi.setRecurringIssueState(projectId, s._id, action, token!);
    if (!res.success) setError(res.message ?? 'Could not change the series');
    else {
      setError('');
      reload();
    }
  }

  async function removeTemplate(t: IssueTemplate) {
    const res = await projectsApi.deleteIssueTemplate(projectId, t._id, token!);
    if (!res.success) setError(res.message ?? 'Could not delete the template');
    else reload();
  }

  return (
    <div className="p-6 lg:p-8 animate-fade-in space-y-5 w-full">
      <div>
        <h1 className="text-xl font-semibold">Templates &amp; recurring issues {project ? `· ${project.name}` : ''}</h1>
        <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">Start new issues from a standard layout, and have routine work created on a schedule.</p>
      </div>
      {error && <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-500" role="alert">{error}</p>}

      <section className={card} aria-label="Issue templates">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold">Issue templates</h2>
          {canManageTemplates && project && !editing && (
            <button type="button" className={btn} onClick={() => setEditing('new')}>
              New template
            </button>
          )}
        </div>
        {editing && project && <TemplateForm project={project} initial={editing === 'new' ? undefined : editing} onSave={saveTemplate} onCancel={() => setEditing(null)} />}
        {templates.length === 0 && !editing ? (
          <p className="text-sm text-[color:var(--text-muted)]">No templates yet. A default template pre-fills every new issue of its type.</p>
        ) : (
          <ul className="divide-y divide-[color:var(--border-subtle)] mt-2">
            {templates.map((t) => (
              <li key={t._id} className="py-2.5 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {t.name}
                    {t.isDefault && <span className="ml-2 rounded-full bg-[color:var(--accent)]/15 px-2 py-0.5 text-[11px] text-[color:var(--accent)]">Default for {t.issueType ?? 'any type'}</span>}
                  </p>
                  <p className="text-[12px] text-[color:var(--text-muted)]">
                    {t.issueType ?? 'Any type'}
                    {t.checklist.length ? ` · ${t.checklist.length} checklist items` : ''}
                    {t.labels.length ? ` · ${t.labels.join(', ')}` : ''}
                    {t.priority ? ` · ${t.priority}` : ''}
                  </p>
                </div>
                {canManageTemplates && (
                  <div className="flex gap-1.5 shrink-0">
                    <button type="button" className={btn} onClick={() => setEditing(t)}>Edit</button>
                    <button type="button" className={btn} onClick={() => void removeTemplate(t)}>Delete</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={card} aria-label="Recurring issues">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold">Recurring issues</h2>
          {canManageSeries && project && !adding && (
            <button type="button" className={btn} onClick={() => setAdding(true)}>
              New recurring issue
            </button>
          )}
        </div>
        {adding && project && <SeriesForm project={project} members={members} templates={templates} onSave={saveSeries} onCancel={() => setAdding(false)} />}
        {series.length === 0 && !adding ? (
          <p className="text-sm text-[color:var(--text-muted)]">Nothing repeats yet.</p>
        ) : (
          <ul className="divide-y divide-[color:var(--border-subtle)] mt-2">
            {series.map((s) => (
              <li key={s._id} className="py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {s.fields.title}
                      <span className="ml-2 text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">{s.status}</span>
                    </p>
                    <p className="text-[12px] text-[color:var(--text-muted)]">
                      {describeRule(s.rule)} · from {s.startDate}
                      {s.endDate ? ` to ${s.endDate}` : ''} · {s.createdCount} made
                      {s.status === 'active' && s.nextRunAt ? ` · next ${fmt(s.nextRunAt)}` : ''}
                    </p>
                  </div>
                  <div className="flex gap-1.5 shrink-0">
                    {canManageSeries && s.status !== 'stopped' && editingSeries !== s._id && (
                      <button type="button" className={btn} onClick={() => setEditingSeries(s._id)} aria-label={`Edit ${s.fields.title}`}>
                        Edit
                      </button>
                    )}
                    {canManageSeries && s.status === 'active' && <button type="button" className={btn} onClick={() => void act(s, 'pause')}>Pause</button>}
                    {canManageSeries && s.status === 'paused' && <button type="button" className={btn} onClick={() => void act(s, 'resume')}>Resume</button>}
                    {canManageSeries && (s.status === 'active' || s.status === 'paused') && <button type="button" className={btn} onClick={() => void act(s, 'stop')}>Stop</button>}
                    <button type="button" className={btn} onClick={() => setOpen(open === s._id ? null : s._id)} aria-expanded={open === s._id}>
                      History
                    </button>
                  </div>
                </div>
                {editingSeries === s._id && project && (
                  <div className="mt-2">
                    <SeriesForm project={project} members={members} templates={templates} initial={s} onSave={(body) => updateSeries(s._id, body)} onCancel={() => setEditingSeries(null)} />
                  </div>
                )}
                {open === s._id && (
                  <ul className="mt-2 space-y-1 text-[12px] text-[color:var(--text-muted)]">
                    {s.history.map((h, i) => (
                      <li key={i}>
                        {fmt(h.at)} · {h.action.replace('_', ' ')}
                        {h.issueKey ? ` ${h.issueKey}` : ''}
                        {h.by ? ` by ${h.by.name}` : ''}
                        {h.note ? ` · ${h.note}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
