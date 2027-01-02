import { createPortal } from 'react-dom';
import { defaultStatusName } from '@shared/projectStatuses';
import { useEffect, useRef, useState, useCallback } from 'react';
import { DescriptionEditor } from '../issue';
import DateInputDDMMYYYY from '../DateInputDDMMYYYY';
import { useAuth } from '../../contexts/useAuth';
import { projectsApi, type Issue, type IssueTemplate, type Project, type User, type Milestone, type Sprint, type ResolvedCustomField } from '../../lib/api';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { IssueDraftHelper } from '../ai/AiPanels';
import { markdownToHtml } from '../ai/markdownToHtml';
import { PersonSelect, toPeople } from '../people';
import { useLoad } from '../../lib/useLoad';

export interface IssueForm {
  title: string;
  description: string;
  type: string;
  priority: string;
  status: string;
  project: string;
  assignee: string;
  sprint: string;
  storyPoints: string;
  parent: string;
  milestone: string;
  customFieldValues: Record<string, unknown>;
  fixVersion: string[];
  affectsVersions: string[];
  labels: string[];
  /** Template chosen on create (AUT-129): '' = the type's default, an id, or 'none'. */
  template?: string;
}

export interface IssueCreateEditModalProps {
  modal: 'create' | 'edit' | null;
  setModal: (m: 'create' | 'edit' | null) => void;
  form: IssueForm;
  setForm: (f: IssueForm | ((prev: IssueForm) => IssueForm)) => void;
  submitError: string;
  submitting: boolean;
  handleSubmit: (e: React.FormEvent) => void;
  typeList: string[];
  priorityList: string[];
  statusList: string[];
  users: User[];
  parentCandidates: Issue[];
  editingIssueId?: string;
  project: Project | null;
  getIssueKey: (issue: Issue) => string;
  projects?: Project[];
  showProjectSelector?: boolean;
  milestones?: Milestone[];
  sprints?: Sprint[];
  labelSuggestions?: string[];
  pendingFiles?: File[];
  onPendingFilesChange?: (files: File[]) => void;
}

export function IssueCreateEditModal(props: IssueCreateEditModalProps) {
  const { modal, setModal, form, setForm, submitError, submitting, handleSubmit, typeList, priorityList, statusList, users, parentCandidates, editingIssueId, project, getIssueKey, projects = [], showProjectSelector, milestones = [], sprints = [], labelSuggestions = [], pendingFiles = [], onPendingFilesChange } = props;
  const { token } = useAuth();
  // The custom fields for this project and issue type (none while closed: derived, AUT-69).
  const [fieldsFound, setResolvedFields] = useState<ResolvedCustomField[]>([]);
  const fieldsKey = modal && token && project?._id && form.type ? `${token}:${project._id}:${form.type}` : null;
  const resolvedFields = fieldsKey ? fieldsFound : [];
  useLoad(fieldsKey, async (active) => {
    const res = await projectsApi.getResolvedCustomFields(project!._id, form.type, token!);
    if (active()) setResolvedFields(res.success && Array.isArray(res.data) ? res.data : []);
  });

  // Issue templates (AUT-129), for new issues only.
  const templateProject = form.project || project?._id || '';
  const [templatesFound, setTemplates] = useState<IssueTemplate[]>([]);
  const templatesKey = modal === 'create' && token && templateProject ? `${token}:${templateProject}` : null;
  const templates = templatesKey ? templatesFound : [];
  useLoad(templatesKey, async (active) => {
    const res = await projectsApi.listIssueTemplates(templateProject, token!);
    if (active()) setTemplates(res.success && Array.isArray(res.data) ? res.data : []);
  });
  const forType = templates.filter((t) => !t.issueType || t.issueType === form.type);
  const typeDefault = templates.find((t) => t.isDefault && t.issueType === form.type) ?? templates.find((t) => t.isDefault && !t.issueType);
  function applyTemplate(id: string) {
    const tpl = templates.find((t) => t._id === id);
    setForm((f) => {
      if (!tpl) return { ...f, template: id };
      const desc = tpl.description ? (/^\s*</.test(tpl.description) ? tpl.description : markdownToHtml(tpl.description)) : '';
      return {
        ...f,
        template: id,
        type: tpl.issueType ?? f.type,
        title: f.title.trim() ? f.title : (tpl.title ?? '').replace(/\{date\}/g, new Date().toISOString().slice(0, 10)),
        description: f.description.replace(/<[^>]*>/g, '').trim() ? f.description : desc,
        priority: tpl.priority && priorityList.includes(tpl.priority) ? tpl.priority : f.priority,
        storyPoints: f.storyPoints === '' && tpl.storyPoints != null ? String(tpl.storyPoints) : f.storyPoints,
        labels: [...new Set([...f.labels, ...tpl.labels])],
        customFieldValues: { ...tpl.customFieldValues, ...f.customFieldValues },
      };
    });
  }

  const [fixOpen, setFixOpen] = useState(false);
  const fixRef = useRef<HTMLDivElement | null>(null);
  const [affectsOpen, setAffectsOpen] = useState(false);
  const affectsRef = useRef<HTMLDivElement | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (!onPendingFilesChange) return;
    const selected = Array.from(e.target.files ?? []);
    if (selected.length === 0) return;
    onPendingFilesChange([...pendingFiles, ...selected]);
    e.target.value = '';
  }, [pendingFiles, onPendingFilesChange]);

  const removeFile = useCallback((index: number) => {
    if (!onPendingFilesChange) return;
    onPendingFilesChange(pendingFiles.filter((_, i) => i !== index));
  }, [pendingFiles, onPendingFilesChange]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (fixRef.current && !fixRef.current.contains(target)) {
        setFixOpen(false);
      }
      if (affectsRef.current && !affectsRef.current.contains(target)) {
        setAffectsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Opening, or the labels changing, clears the label box (adjusted while rendering: AUT-69).
  const [labelsFor, setLabelsFor] = useState({ modal, labels: form.labels });
  if (labelsFor.modal !== modal || labelsFor.labels !== form.labels) {
    setLabelsFor({ modal, labels: form.labels });
    setLabelInput('');
  }

  const showParentField = form.type !== 'Epic';
  const parentOptions = parentCandidates.filter((p) => p._id !== editingIssueId);
  if (!modal) return null;

  const inputCls =
    'w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 transition-colors';
  const selectedFix = (project?.versions || []).filter((v) => form.fixVersion.includes(v.id));
  const selectedAffects = (project?.versions || []).filter((v) => form.affectsVersions.includes(v.id));

  const ACCEPTED_FILE_TYPES = 'image/*,video/*,.pdf,.xlsx,.xls,.docx,.doc';

  const normalizedSuggestions = Array.from(
    new Set(
      (labelSuggestions || [])
        .map((l) => l.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b));

  const addLabel = (raw: string) => {
    const next = raw.trim();
    if (!next) return;
    setForm((prev) => {
      const exists = prev.labels.some((l) => l.toLowerCase() === next.toLowerCase());
      if (exists) return prev;
      return { ...prev, labels: [...prev.labels, next] };
    });
    setLabelInput('');
  };

  const removeLabel = (label: string) => {
    setForm((prev) => ({ ...prev, labels: prev.labels.filter((l) => l !== label) }));
  };

  return createPortal(
    <div className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center backdrop-blur-sm animate-fade-in p-4" onClick={() => setModal(null)}>
      <div className="modal-panel w-full max-w-3xl rounded-2xl p-6 shadow-xl animate-scale-in max-h-[90vh] overflow-y-auto overflow-x-hidden" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-sm font-semibold text-[color:var(--text-primary)] mb-3">{modal === 'create' ? 'New issue' : 'Edit issue'}</h2>
        <form onSubmit={handleSubmit} className="space-y-3 min-w-0">
          {submitError && <p className="text-xs text-red-400">{submitError}</p>}
          {showProjectSelector && projects.length > 0 && (
            <div>
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Project</label>
              <select
                value={form.project}
                onChange={(e) => {
                  const nextProject = projects.find((p) => p._id === e.target.value);
                  // A new issue starts in the chosen project's default status (AUT-72).
                  setForm((f) => ({ ...f, project: e.target.value, ...(modal === 'create' ? { status: defaultStatusName(nextProject, f.status) } : {}) }));
                }}
                required
                disabled={modal === 'edit'}
                className={inputCls}
              >
                <option value="">Select project</option>
                {projects.map((p) => (
                  <option key={p._id} value={p._id}>{p.name} ({p.key})</option>
                ))}
              </select>
            </div>
          )}
          {modal === 'create' && templates.length > 0 && (
            <div>
              <label htmlFor="issue-template" className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Template</label>
              <select id="issue-template" value={form.template ?? ''} onChange={(e) => (e.target.value && e.target.value !== 'none' ? applyTemplate(e.target.value) : setForm((f) => ({ ...f, template: e.target.value })))} className={inputCls}>
                <option value="">{typeDefault ? `Default for ${form.type}: ${typeDefault.name}` : 'No default template'}</option>
                {forType.map((t) => (
                  <option key={t._id} value={t._id}>{t.name}</option>
                ))}
                <option value="none">No template</option>
              </select>
              {!form.template && typeDefault && (
                <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                  {typeDefault.name} fills in what you leave empty{typeDefault.checklist.length ? `, and adds a checklist of ${typeDefault.checklist.length}` : ''}.
                </p>
              )}
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Title</label>
            <input type="text" value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} required className={inputCls} />
            {!editingIssueId && token && (form.project || project?._id) && (
              <div className="mt-2">
                <IssueDraftHelper
                  projectId={form.project || project!._id}
                  token={token}
                  currentTitle={form.title}
                  onApply={(d) =>
                    setForm((f) => ({
                      ...f,
                      title: d.title,
                      description: markdownToHtml(
                        d.description + (d.checklist.length ? `\n\n## Checklist\n${d.checklist.map((c) => `- ${c}`).join('\n')}` : '')
                      ),
                      type: typeList.includes(d.type) ? d.type : f.type,
                      priority: priorityList.includes(d.priority) ? d.priority : f.priority,
                      labels: [...new Set([...f.labels, ...d.labels])],
                    }))
                  }
                />
              </div>
            )}
          </div>
          <div>
            <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Description</label>
            <DescriptionEditor value={form.description} onChange={(v) => setForm((f) => ({ ...f, description: v }))} placeholder="Add a description…" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 min-w-0">
            <div>
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Type</label>
              <select value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))} className={inputCls}>
                {typeList.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Priority</label>
              <select value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))} className={inputCls}>
                {priorityList.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Status</label>
              <select value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))} className={inputCls}>
                {statusList.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div className="col-span-2">
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Assignee</label>
              <PersonSelect
                value={form.assignee}
                onChange={(v) => setForm((f) => ({ ...f, assignee: v }))}
                people={toPeople(users)}
                specialOptions={[{ value: '', label: 'Unassigned' }]}
                clearValue=""
                aria-label="Assignee"
              />
            </div>
            <div className="col-span-2">
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Sprint</label>
              <select value={form.sprint} onChange={(e) => setForm((f) => ({ ...f, sprint: e.target.value }))} className={inputCls}>
                <option value="">Backlog (no sprint)</option>
                {sprints.map((s) => <option key={s._id} value={s._id}>{s.name}</option>)}
              </select>
            </div>
            <div className="col-span-2">
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Story points</label>
              <input
                type="number"
                min={0}
                step={1}
                value={form.storyPoints}
                onChange={(e) => setForm((f) => ({ ...f, storyPoints: e.target.value }))}
                placeholder="Optional"
                className={inputCls}
              />
            </div>
            <div className="col-span-2 min-w-0">
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Labels</label>
              <div className="space-y-2">
                <input
                  type="text"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      addLabel(labelInput);
                    }
                    if (e.key === 'Backspace' && !labelInput && form.labels.length > 0) {
                      e.preventDefault();
                      removeLabel(form.labels[form.labels.length - 1]);
                    }
                  }}
                  onBlur={() => {
                    if (labelInput.trim()) addLabel(labelInput);
                  }}
                  placeholder="Type label and press Enter"
                  list="issue-label-suggestions"
                  className={inputCls}
                />
                <datalist id="issue-label-suggestions">
                  {normalizedSuggestions.map((label) => (
                    <option key={label} value={label} />
                  ))}
                </datalist>
                {form.labels.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {form.labels.map((label) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => removeLabel(label)}
                        className="inline-flex items-center gap-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
                        title={`Remove ${label}`}
                      >
                        <span>{label}</span>
                        <span aria-hidden>×</span>
                      </button>
                    ))}
                  </div>
                )}
                <p className="text-[11px] text-[color:var(--text-muted)]">Suggested from existing issues. You can also add new labels.</p>
              </div>
            </div>
            {showParentField && (
              <div className="col-span-2">
                <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Parent issue</label>
                <select value={form.parent} onChange={(e) => setForm((f) => ({ ...f, parent: e.target.value }))} className={inputCls}>
                  <option value="">None</option>
                  {parentOptions.map((p) => (
                    <option key={p._id} value={p._id}>
                      {getIssueKey(p)} · {p.title} ({p.type})
                    </option>
                  ))}
                </select>
                {parentOptions.length === 0 && (
                  <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">No other issues in this project yet, or load the project list first.</p>
                )}
              </div>
            )}
            {milestones.length > 0 && (
              <div className="col-span-2">
                <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Milestone</label>
                <select value={form.milestone} onChange={(e) => setForm((f) => ({ ...f, milestone: e.target.value }))} className={inputCls}>
                  <option value="">None</option>
                  {milestones.map((m) => (
                    <option key={m._id} value={m._id}>
                      {m.name}{m.dueDate ? ` (${formatDateDDMMYYYY(m.dueDate)})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {project?.versions && project.versions.length > 0 && (
            <div className="grid grid-cols-1 gap-3 pt-2 min-w-0">
              <div className="min-w-0">
                <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Fix version</label>
                <div className="relative" ref={fixRef}>
                  <button
                    type="button"
                    onClick={() => setFixOpen((v) => !v)}
                    className={inputCls + ' min-h-[34px] text-left flex items-center justify-between hover:bg-[color:var(--bg-surface)]'}
                  >
                    <span className="truncate pr-3">
                      {selectedFix.length === 0
                        ? 'None'
                        : selectedFix.length <= 2
                          ? selectedFix.map((v) => v.name).join(', ')
                          : `${selectedFix.length} selected`}
                    </span>
                    <span className="text-[10px] text-[color:var(--text-muted)]">{fixOpen ? '▲' : '▼'}</span>
                  </button>
                  {fixOpen && (
                    <div className="absolute z-30 mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] shadow-xl p-1 max-h-56 overflow-auto">
                      {project.versions.map((v) => {
                        const checked = form.fixVersion.includes(v.id);
                        return (
                          <label
                            key={v.id}
                            className="flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer hover:bg-[color:var(--bg-page)] transition-colors"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setForm((f) => {
                                  const set = new Set(f.fixVersion);
                                  if (e.target.checked) set.add(v.id);
                                  else set.delete(v.id);
                                  return { ...f, fixVersion: Array.from(set) };
                                });
                              }}
                              className="accent-[color:var(--accent)]"
                            />
                            <span className="text-xs text-[color:var(--text-primary)]">{v.name}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">Affects versions</label>
                <div className="relative" ref={affectsRef}>
                  <button
                    type="button"
                    onClick={() => setAffectsOpen((v) => !v)}
                    className={inputCls + ' min-h-[34px] text-left flex items-center justify-between hover:bg-[color:var(--bg-surface)]'}
                  >
                    <span className="truncate pr-3">
                      {selectedAffects.length === 0
                        ? 'None'
                        : selectedAffects.length <= 2
                          ? selectedAffects.map((v) => v.name).join(', ')
                          : `${selectedAffects.length} selected`}
                    </span>
                    <span className="text-[10px] text-[color:var(--text-muted)]">{affectsOpen ? '▲' : '▼'}</span>
                  </button>
                  {affectsOpen && (
                    <div className="absolute z-30 mt-1 w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] shadow-xl p-1 max-h-56 overflow-auto">
                      {project.versions.map((v) => {
                        const checked = form.affectsVersions.includes(v.id);
                        return (
                          <label
                            key={v.id}
                            className="flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer hover:bg-[color:var(--bg-page)] transition-colors"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setForm((f) => {
                                  const set = new Set(f.affectsVersions);
                                  if (e.target.checked) set.add(v.id);
                                  else set.delete(v.id);
                                  return { ...f, affectsVersions: Array.from(set) };
                                });
                              }}
                              className="accent-[color:var(--accent)]"
                            />
                            <span className="text-xs text-[color:var(--text-primary)]">{v.name}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
                <p className="text-[color:var(--text-muted)] text-[11px] mt-1">Select one or more versions from the dropdown.</p>
              </div>
            </div>
          )}
          {resolvedFields.length > 0 ? (
            <div className="space-y-3 pt-2 border-t border-[color:var(--border-subtle)]">
              <p className="text-xs text-[color:var(--text-muted)]">Custom fields</p>
              {resolvedFields.map((field) => {
                const val = form.customFieldValues[field.key];
                const value = val === undefined || val === null ? '' : String(val);
                const required = field.effectiveRequired;
                if (field.fieldType === 'formula') {
                  const display =
                    val !== undefined && val !== null && val !== ''
                      ? String(val)
                      : '—';
                  return (
                    <div key={field.id}>
                      <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">
                        {field.label}
                        <span className="text-[color:var(--text-muted)] font-normal ml-1">(calculated)</span>
                      </label>
                      <input type="text" value={display} readOnly disabled className={`${inputCls} opacity-70`} />
                    </div>
                  );
                }
                return (
                  <div key={field.id}>
                    <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-1">{field.label}{required ? ' *' : ''}</label>
                    {field.fieldType === 'text' && <input type="text" value={value} onChange={(e) => setForm((f) => ({ ...f, customFieldValues: { ...f.customFieldValues, [field.key]: e.target.value || undefined } }))} required={required} className={inputCls} />}
                    {field.fieldType === 'number' && <input type="number" value={value} onChange={(e) => setForm((f) => ({ ...f, customFieldValues: { ...f.customFieldValues, [field.key]: e.target.value === '' ? undefined : Number(e.target.value) } }))} required={required} className={inputCls} />}
                    {field.fieldType === 'date' && (
                      <DateInputDDMMYYYY
                        value={typeof value === 'string' ? value : ''}
                        onChange={(iso) =>
                          setForm((f) => ({
                            ...f,
                            customFieldValues: { ...f.customFieldValues, [field.key]: iso || undefined },
                          }))
                        }
                        allowEmpty={!required}
                        className={inputCls}
                      />
                    )}
                    {field.fieldType === 'select' && (
                      <select value={value} onChange={(e) => setForm((f) => ({ ...f, customFieldValues: { ...f.customFieldValues, [field.key]: e.target.value || undefined } }))} required={required} className={inputCls}>
                        <option value="">—</option>
                        {(field.options ?? []).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                      </select>
                    )}
                    {field.fieldType === 'multiselect' && (
                      <select
                        multiple
                        value={Array.isArray(val) ? val : value ? [value] : []}
                        onChange={(e) => {
                          const selected = Array.from(e.target.selectedOptions, (o) => o.value);
                          setForm((f) => ({ ...f, customFieldValues: { ...f.customFieldValues, [field.key]: selected.length ? selected : undefined } }));
                        }}
                        className={inputCls}
                      >
                        {(field.options ?? []).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                      </select>
                    )}
                    {field.fieldType === 'user' && (
                      <PersonSelect
                        value={String(value ?? '')}
                        onChange={(v) => setForm((f) => ({ ...f, customFieldValues: { ...f.customFieldValues, [field.key]: v || undefined } }))}
                        people={toPeople(users)}
                        required={required}
                        clearValue={required ? undefined : ''}
                        aria-label={field.label}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}
          {modal === 'create' && onPendingFilesChange && (
            <div className="pt-2 border-t border-[color:var(--border-subtle)]">
              <label className="block text-xs font-medium text-[color:var(--text-primary)] mb-2">Attachments</label>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ACCEPTED_FILE_TYPES}
                className="hidden"
                onChange={handleFileSelect}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="text-xs px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)] transition-colors"
              >
                + Add files
              </button>
              <p className="text-[11px] text-[color:var(--text-muted)] mt-1">Images, videos, PDF, Excel, Word</p>
              {pendingFiles.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {pendingFiles.map((file, i) => (
                    <li key={i} className="flex items-center justify-between gap-2 text-xs px-2 py-1 rounded bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)]">
                      <span className="truncate text-[color:var(--text-primary)]">{file.name}</span>
                      <button
                        type="button"
                        onClick={() => removeFile(i)}
                        className="shrink-0 text-[color:var(--text-muted)] hover:text-red-400 transition-colors"
                        aria-label="Remove file"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setModal(null)}
              className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-transparent text-xs text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)] transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-3 py-1.5 rounded-md border border-indigo-600 bg-indigo-600 text-xs font-medium text-white hover:bg-indigo-500 disabled:bg-zinc-700 disabled:text-zinc-400 disabled:cursor-not-allowed disabled:opacity-100 transition-colors shadow-sm"
            >
              {submitting ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
