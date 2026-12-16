import { useState } from 'react';
import type { ProjectDesignation, ProjectMember, ProjectRule } from '../../lib/api';
import { ACTION_TYPES, CONDITION_FIELDS, NOTIFY_TARGETS } from './automationConstants';
import { PersonMultiSelect, PersonSelect, toPeople } from '../people';

const inputClass =
  'w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs placeholder-[color:var(--text-muted)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 transition';
const labelClass = 'block text-xs font-medium text-[color:var(--text-primary)] mb-1.5';
const smallBtn =
  'px-2.5 py-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs hover:bg-[color:var(--bg-surface)] disabled:opacity-50';

type Condition = ProjectRule['conditions'][number];
type Action = Record<string, unknown> & { type: string };

type Trigger = 'issue.created' | 'issue.updated' | 'worklog.creating';

/** Logging time can only be blocked; a new issue cannot be. */
const actionsFor = (trigger: Trigger) =>
  ACTION_TYPES.filter((t) => (trigger === 'worklog.creating' ? t.value === 'deny' : trigger === 'issue.created' ? t.value !== 'deny' : true));

const kindOf = (field: string) => CONDITION_FIELDS.find((f) => f.value === field)?.kind;

function blankCondition(field: string): Condition {
  const kind = kindOf(field);
  if (kind === 'yesno') return { field, op: 'eq', value: false };
  if (kind === 'designation' || kind === 'level') return { field, op: 'in', value: [] };
  return { field, op: 'eq', value: '' };
}

function blankAction(type: string): Action {
  switch (type) {
    case 'assign':
      return { type, to: 'reporter' };
    case 'set_status':
      return { type, status: '' };
    case 'set_priority':
      return { type, priority: '' };
    case 'add_label':
      return { type, label: '' };
    case 'notify_users':
      return { type, to: ['assignee'], message: '{{issue.key}} is now {{issue.status}}' };
    case 'deny':
      return { type, message: '' };
    default:
      return { type: 'webhook', url: '', secret: '' };
  }
}

export default function AutomationRuleBuilder({
  statuses,
  priorities,
  issueTypes,
  members,
  nextOrder,
  initial,
  onSave,
  onCancel,
  designations,
}: {
  statuses: string[];
  priorities: string[];
  issueTypes: string[];
  members: ProjectMember[];
  nextOrder: number;
  initial?: ProjectRule | null;
  onSave: (rule: ProjectRule) => void;
  onCancel: () => void;
  designations: ProjectDesignation[];
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [trigger, setTrigger] = useState<Trigger>((initial?.trigger as Trigger | undefined) ?? 'issue.updated');
  const [conditions, setConditions] = useState<Condition[]>(initial?.conditions ?? []);
  const [actions, setActions] = useState<Action[]>((initial?.actions as Action[]) ?? [blankAction('assign')]);
  const [mode, setMode] = useState<'log' | 'enforce'>(initial?.mode ?? 'enforce');
  const [error, setError] = useState('');

  const optionsFor = (field: string): string[] | null => {
    const kind = kindOf(field);
    if (kind === 'status') return statuses;
    if (kind === 'priority') return priorities;
    if (kind === 'type') return issueTypes;
    return null;
  };

  const patchCondition = (i: number, patch: Partial<Condition>) =>
    setConditions((prev) => prev.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const patchAction = (i: number, patch: Record<string, unknown>) =>
    setActions((prev) => prev.map((a, j) => (j === i ? { ...a, ...patch } : a)));

  function changeTrigger(next: Trigger) {
    setTrigger(next);
    const allowed = actionsFor(next);
    setActions((prev) => {
      const kept = prev.filter((a) => allowed.some((t) => t.value === a.type));
      return kept.length ? kept : [blankAction(allowed[0].value)];
    });
  }

  function save() {
    if (!name.trim()) return setError('Give the rule a name.');
    if (!actions.length) return setError('Add at least one action.');
    const unfinished = conditions.find((c) => c.op === 'in' && !(c.value as string[]).length);
    if (unfinished) return setError(unfinished.field === 'actor.level' ? 'Enter at least one level.' : 'Choose at least one designation.');
    for (const a of actions) {
      if (a.type === 'deny' && !String(a.message ?? '').trim()) return setError('Write the message people see when they are blocked.');
      if (a.type === 'set_status' && !a.status) return setError('Pick a status for "Set status".');
      if (a.type === 'set_priority' && !a.priority) return setError('Pick a priority for "Set priority".');
      if (a.type === 'add_label' && !String(a.label ?? '').trim()) return setError('Enter a label.');
      if (a.type === 'webhook' && !/^https:\/\//.test(String(a.url ?? ''))) return setError('Webhook URL must start with https://');
      if (a.type === 'notify_users' && !(a.to as string[]).length) return setError('Choose who to notify.');
    }
    // A status rule that fires on its own target status would loop on every edit; require a guard.
    const selfStatus = trigger === 'issue.updated' && actions.some((a) => a.type === 'set_status') && !conditions.length;
    if (selfStatus) return setError('Add a condition to status-changing rules on "updated" (e.g. Status = Review).');
    const cleanedActions = actions.map((a) => (a.type === 'webhook' && !a.secret ? { type: a.type, url: a.url } : a));
    onSave({
      id: initial?.id ?? `auto-${Date.now().toString(36)}`,
      name: name.trim(),
      enabled: initial?.enabled ?? true,
      order: initial?.order ?? nextOrder,
      mode,
      trigger,
      conditions: conditions.filter((c) => c.field),
      actions: cleanedActions,
    });
  }

  return (
    <div className="rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--bg-page)] p-4 space-y-4">
      <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]">
        <div>
          <label className={labelClass}>Rule name</label>
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Auto-assign bugs to QA lead" />
        </div>
        <div>
          <label className={labelClass}>When</label>
          <select className={inputClass} value={trigger} onChange={(e) => changeTrigger(e.target.value as Trigger)}>
            <option value="issue.created">An issue is created</option>
            <option value="issue.updated">An issue is updated</option>
            <option value="worklog.creating">Time is logged</option>
          </select>
        </div>
        <div>
          <label className={labelClass}>Mode</label>
          <select className={inputClass} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="enforce">Run</option>
            <option value="log">Log only (dry run)</option>
          </select>
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between mb-1.5">
          <span className={labelClass + ' mb-0'}>If (all must match)</span>
          <button type="button" className={smallBtn} onClick={() => setConditions((c) => [...c, { ...blankCondition('issue.type'), value: issueTypes[0] ?? '' }])}>
            + Condition
          </button>
        </div>
        {!conditions.length && <p className="text-[11px] text-[color:var(--text-muted)]">No conditions — runs for every issue.</p>}
        <div className="space-y-2">
          {conditions.map((c, i) => {
            const opts = optionsFor(c.field);
            const kind = kindOf(c.field);
            const isUser = kind === 'user';
            const isList = kind === 'designation' || kind === 'level';
            const chosen = isList ? ((c.value as string[] | undefined) ?? []) : [];
            return (
              <div key={i} className="grid grid-cols-[1fr_auto_1fr_auto] gap-2 items-center">
                <select className={inputClass} value={c.field} onChange={(e) => patchCondition(i, blankCondition(e.target.value))}>
                  {CONDITION_FIELDS.map((f) => (
                    <option key={f.value} value={f.value}>{f.label}</option>
                  ))}
                </select>
                {isList || kind === 'yesno' ? (
                  <span className="text-xs text-[color:var(--text-muted)]">{isList ? 'is one of' : 'is'}</span>
                ) : (
                <select className={`${inputClass} w-auto`} value={c.op} onChange={(e) => patchCondition(i, { op: e.target.value })}>
                  <option value="eq">is</option>
                  <option value="neq">is not</option>
                  <option value="exists">is set</option>
                  <option value="gt">greater than</option>
                </select>
                )}
                {kind === 'yesno' ? (
                  <select className={inputClass} aria-label="Yes or no" value={c.value === true ? 'yes' : 'no'} onChange={(e) => patchCondition(i, { value: e.target.value === 'yes' })}>
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                  </select>
                ) : kind === 'designation' ? (
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {/* A chosen designation that was deleted since still shows, so it can be removed. */}
                    {[...designations.map((d) => ({ code: d.code, name: d.name })), ...chosen.filter((v) => !designations.some((d) => d.code === v)).map((v) => ({ code: v, name: v }))].map((d) => (
                      <label key={d.code} className="flex items-center gap-1 text-xs">
                        <input
                          type="checkbox"
                          checked={chosen.includes(d.code)}
                          onChange={(e) => patchCondition(i, { value: e.target.checked ? [...chosen, d.code] : chosen.filter((v) => v !== d.code) })}
                        />
                        {d.name}
                      </label>
                    ))}
                  </div>
                ) : kind === 'level' ? (
                  <input
                    className={inputClass}
                    aria-label="HR levels"
                    defaultValue={chosen.join(', ')}
                    onBlur={(e) => patchCondition(i, { value: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
                    placeholder="Level names, separated by commas"
                  />
                ) : c.op === 'exists' ? (
                  <span />
                ) : opts ? (
                  <select className={inputClass} value={String(c.value ?? '')} onChange={(e) => patchCondition(i, { value: e.target.value })}>
                    <option value="">Select…</option>
                    {opts.map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                ) : isUser ? (
                  <PersonSelect
                    size="sm"
                    value={String(c.value ?? '')}
                    onChange={(v) => patchCondition(i, { value: v })}
                    people={toPeople(members.map((m) => m.user))}
                    placeholder="Select person…"
                    aria-label="Person"
                  />
                ) : (
                  <input
                    className={inputClass}
                    value={String(c.value ?? '')}
                    onChange={(e) => patchCondition(i, { value: c.op === 'gt' ? Number(e.target.value) : e.target.value })}
                  />
                )}
                <button type="button" className={smallBtn} onClick={() => setConditions((prev) => prev.filter((_, j) => j !== i))} aria-label="Remove condition">
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between mb-1.5">
          <span className={labelClass + ' mb-0'}>Then</span>
          <button type="button" className={smallBtn} onClick={() => setActions((a) => [...a, blankAction(trigger === 'worklog.creating' ? 'deny' : 'notify_users')])}>
            + Action
          </button>
        </div>
        <div className="space-y-2">
          {actions.map((a, i) => (
            <div key={i} className="grid grid-cols-[auto_1fr_auto] gap-2 items-start">
              <select className={`${inputClass} w-auto`} value={a.type} onChange={(e) => setActions((prev) => prev.map((x, j) => (j === i ? blankAction(e.target.value) : x)))}>
                {actionsFor(trigger).map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
              <div className="space-y-1.5">
                {a.type === 'assign' && (
                  <PersonSelect
                    size="sm"
                    value={String(a.to ?? '')}
                    onChange={(v) => patchAction(i, { to: v })}
                    people={toPeople(members.map((m) => m.user))}
                    specialOptions={[
                      { value: 'reporter', label: 'Reporter', hint: 'Whoever raised the issue' },
                      { value: 'lead', label: 'Project lead' },
                    ]}
                    aria-label="Assign to"
                  />
                )}
                {a.type === 'set_status' && (
                  <select className={inputClass} value={String(a.status ?? '')} onChange={(e) => patchAction(i, { status: e.target.value })}>
                    <option value="">Select status…</option>
                    {statuses.map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                )}
                {a.type === 'set_priority' && (
                  <select className={inputClass} value={String(a.priority ?? '')} onChange={(e) => patchAction(i, { priority: e.target.value })}>
                    <option value="">Select priority…</option>
                    {priorities.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                )}
                {a.type === 'add_label' && (
                  <input className={inputClass} value={String(a.label ?? '')} onChange={(e) => patchAction(i, { label: e.target.value })} placeholder="needs-triage" />
                )}
                {a.type === 'notify_users' && (
                  <>
                    <PersonMultiSelect
                      size="sm"
                      values={a.to as string[]}
                      onChange={(to) => patchAction(i, { to })}
                      people={toPeople(members.map((m) => m.user))}
                      specialOptions={NOTIFY_TARGETS}
                      placeholder="Who should be notified?"
                      aria-label="Notify"
                    />
                    <input
                      className={inputClass}
                      value={String(a.message ?? '')}
                      onChange={(e) => patchAction(i, { message: e.target.value })}
                      placeholder="{{issue.key}} moved from {{old.status}} to {{issue.status}}"
                    />
                  </>
                )}
                {a.type === 'deny' && (
                  <input
                    className={inputClass}
                    aria-label="Message when blocked"
                    value={String(a.message ?? '')}
                    onChange={(e) => patchAction(i, { message: e.target.value })}
                    placeholder="You can only change issues assigned to you"
                  />
                )}
                {a.type === 'webhook' && (
                  <>
                    <input className={inputClass} value={String(a.url ?? '')} onChange={(e) => patchAction(i, { url: e.target.value })} placeholder="https://example.com/hooks/atrium" />
                    <input
                      className={inputClass}
                      value={String(a.secret ?? '')}
                      onChange={(e) => patchAction(i, { secret: e.target.value })}
                      placeholder="Signing secret (optional, sent as X-Atrium-Signature HMAC-SHA256)"
                    />
                  </>
                )}
              </div>
              <button type="button" className={smallBtn} onClick={() => setActions((prev) => prev.filter((_, j) => j !== i))} aria-label="Remove action">
                ✕
              </button>
            </div>
          ))}
        </div>
        <p className="mt-2 text-[10px] text-[color:var(--text-muted)]">
          Placeholders: {'{{issue.key}} {{issue.title}} {{issue.status}} {{old.status}} {{link}} {{rule}}'}. Changes made by automations don't trigger other automations.
        </p>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex gap-2 justify-end">
        <button type="button" className={smallBtn} onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          onClick={save}
          className="px-3 py-1 rounded-md bg-[color:var(--accent)] text-white text-xs font-medium hover:opacity-90"
        >
          {initial ? 'Update rule' : 'Add rule'}
        </button>
      </div>
    </div>
  );
}
