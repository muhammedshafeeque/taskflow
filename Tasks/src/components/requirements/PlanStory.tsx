import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { PlanCriterion, PlanItem, RequirementPlanView } from '../../lib/api';
import { Field, GhostButton, Select, StatusPill, TextArea, TextInput } from '../moduleKit';
import { ACTION, criterionText, emptyCriterion, hours, openItem, type PlanEdits } from './planFormat';

const link = 'text-xs text-[color:var(--accent)] hover:underline disabled:opacity-50';

/** One proposed epic or story: what it is, what its estimate is based on, and everything in it to edit (AUT-113). */
export function PlanStory({ item: i, view, projectId, ticked, busy, newEpics, onTick, onEdit, onRegenerate }: {
  /** With the changes made so far. */
  item: PlanItem;
  view: RequirementPlanView;
  projectId: string;
  ticked: boolean;
  busy: boolean;
  newEpics: PlanItem[];
  onTick: (on: boolean) => void;
  onEdit: (patch: PlanEdits) => void;
  onRegenerate: (hint: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [hint, setHint] = useState('');
  const open = openItem(i);
  const issue = (key: string, project = projectId) => `/projects/${project}/issues/${encodeURIComponent(key)}`;
  const setCriterion = (n: number, patch: Partial<PlanCriterion>) => onEdit({ criteria: i.criteria.map((c, k) => (k === n ? { ...c, ...patch } : c)) });
  const now = i.criteria.map(criterionText);
  const gone = i.before?.criteria.filter((c) => !now.includes(c)) ?? [];
  return (
    <li className="rounded-lg border border-[color:var(--border-subtle)] p-3 text-sm" data-testid="plan-item">
      <div className="flex flex-wrap items-center gap-2">
        {open && <input type="checkbox" aria-label={`Choose ${i.title}`} checked={ticked} disabled={busy} onChange={(e) => onTick(e.target.checked)} />}
        <StatusPill label={i.kind === 'epic' ? 'Epic' : ACTION[i.action]} tone={i.kind === 'epic' ? 'violet' : i.action === 'new' ? 'blue' : i.action === 'change' ? 'amber' : 'red'} />
        {i.issueKey && <Link to={issue(i.issueKey)} target="_blank" className="font-medium text-[color:var(--accent)] hover:underline">{i.issueKey}</Link>}
        <span className="font-medium">{i.title}</span>
        {i.status === 'created' && <StatusPill label={i.action === 'new' ? 'Created' : 'Updated'} tone="green" />}
        {i.status === 'creating' && <StatusPill label="Being created" tone="amber" />}
        {i.kind === 'story' && i.action !== 'remove' && <span className="ml-auto text-xs text-[color:var(--text-muted)]">{i.estimateMinutes ? hours(i.estimateMinutes) : 'no estimate'} · {i.criteria.length} {i.criteria.length === 1 ? 'criterion' : 'criteria'}</span>}
      </div>
      {i.error && <p role="alert" className="mt-1 text-xs text-red-500">{i.error}</p>}
      {i.note && i.criteria.length === 0 && <p className="mt-1 text-xs text-amber-600">{i.note}. Write it again, or add criteria yourself.</p>}
      {i.why && <p className="mt-1 text-xs text-[color:var(--text-muted)]">{i.action === 'new' ? 'From' : 'Why'}: {i.why}</p>}
      {i.action === 'remove' && open && <p className="mt-1 text-xs text-[color:var(--text-muted)]">The issue stays open. It gets a comment, is no longer linked to this requirement, and its test cases are marked obsolete.</p>}

      {!editing && i.description && <p className="mt-2 whitespace-pre-wrap text-xs">{i.description}</p>}
      {!editing && i.action !== 'remove' && i.criteria.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {i.criteria.map((c, n) => (
            <li key={n}>
              {i.action === 'change' && c.state !== 'same' && <strong className="text-emerald-600">{c.state === 'new' ? 'New: ' : 'Changed: '}</strong>}
              {criterionText(c)}
              <details className="text-[color:var(--text-muted)]">
                <summary className="cursor-pointer">Test: {c.test.title || c.then}</summary>
                <p className="mt-1 whitespace-pre-wrap">{c.test.steps}</p>
                <p>Expected: {c.test.expected || c.then}</p>
              </details>
            </li>
          ))}
          {gone.map((c) => <li key={c} className="text-[color:var(--text-muted)]"><s>{c}</s></li>)}
        </ul>
      )}
      {i.estimate && (
        <p className="mt-2 text-xs text-[color:var(--text-muted)]">
          Similar finished work took {i.estimate.low === i.estimate.high ? hours(i.estimate.low) : `${hours(i.estimate.low)} to ${hours(i.estimate.high)}`}:{' '}
          {i.estimate.examples.map((e, n) => <span key={e.id}>{n > 0 && ', '}<Link to={issue(e.key, e.projectId)} target="_blank" title={e.title} className="text-[color:var(--accent)] hover:underline">{e.key}</Link> {hours(e.minutes)}</span>)}
        </p>
      )}
      {i.kind === 'story' && i.action === 'new' && !i.estimate && open && <p className="mt-2 text-xs text-[color:var(--text-muted)]">No finished work with logged time is similar enough to base an estimate on.</p>}
      {open && i.duplicates.length > 0 && (
        <p className="mt-2 text-xs text-amber-600">May exist already: {i.duplicates.map((d, n) => <span key={d.id}>{n > 0 && ', '}<Link to={issue(d.key)} target="_blank" className="underline">{d.key}</Link> {d.title} ({d.status})</span>)}</p>
      )}

      {editing && open && (
        <div className="mt-3 space-y-3">
          <Field label="Title"><TextInput value={i.title} maxLength={200} onChange={(e) => onEdit({ title: e.target.value })} /></Field>
          <Field label="Description"><TextArea rows={3} value={i.description} onChange={(e) => onEdit({ description: e.target.value })} /></Field>
          {i.kind === 'story' && (
            <div className="grid gap-3 sm:grid-cols-4">
              {i.action === 'new' && <Field label="Type"><Select value={i.issueType ?? ''} onChange={(e) => onEdit({ issueType: e.target.value || null })}>{view.types.map((t) => <option key={t}>{t}</option>)}</Select></Field>}
              <Field label="Priority"><Select value={i.priority ?? ''} onChange={(e) => onEdit({ priority: e.target.value || null })}><option value="">Not set</option>{view.priorities.map((p) => <option key={p}>{p}</option>)}</Select></Field>
              <Field label="Estimate (hours)"><TextInput type="number" min={0} step="0.25" value={i.estimateMinutes ? i.estimateMinutes / 60 : ''} onChange={(e) => onEdit({ estimateMinutes: e.target.value ? Math.round(Number(e.target.value) * 60) : null })} /></Field>
              {i.action === 'new' && (
                <Field label="Epic">
                  <Select value={i.epicItemId ?? i.epicIssueId ?? ''} onChange={(e) => onEdit(newEpics.some((x) => x.id === e.target.value) ? { epicItemId: e.target.value, epicIssueId: null } : { epicItemId: null, epicIssueId: e.target.value || null })}>
                    <option value="">No epic</option>
                    {newEpics.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
                    {view.epics.map((x) => <option key={x.id} value={x.id}>{x.key} {x.title}</option>)}
                  </Select>
                </Field>
              )}
            </div>
          )}
          {i.kind === 'story' && i.criteria.map((c, n) => (
            <fieldset key={n} className="space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3">
              <legend className="px-1 text-xs font-medium">Criterion {n + 1}</legend>
              <Field label="Given"><TextInput value={c.given} onChange={(e) => setCriterion(n, { given: e.target.value })} /></Field>
              <Field label="When"><TextInput value={c.when} onChange={(e) => setCriterion(n, { when: e.target.value })} /></Field>
              <Field label="Then"><TextInput value={c.then} onChange={(e) => setCriterion(n, { then: e.target.value })} /></Field>
              <Field label="Test case"><TextInput value={c.test.title} placeholder="Empty: named after the result" onChange={(e) => setCriterion(n, { test: { ...c.test, title: e.target.value } })} /></Field>
              <Field label="Steps"><TextArea rows={3} value={c.test.steps} onChange={(e) => setCriterion(n, { test: { ...c.test, steps: e.target.value } })} /></Field>
              <Field label="Expected result"><TextInput value={c.test.expected} onChange={(e) => setCriterion(n, { test: { ...c.test, expected: e.target.value } })} /></Field>
              <button type="button" className={link} onClick={() => onEdit({ criteria: i.criteria.filter((_c, k) => k !== n) })}>Remove this criterion</button>
            </fieldset>
          ))}
          {i.kind === 'story' && <button type="button" className={link} onClick={() => onEdit({ criteria: [...i.criteria, emptyCriterion()] })}>Add a criterion</button>}
        </div>
      )}
      {open && i.action !== 'remove' && (
        <div className="mt-2 flex flex-wrap gap-4">
          <button type="button" className={link} disabled={busy} onClick={() => setEditing(!editing)}>{editing ? 'Done editing' : 'Edit'}</button>
          {i.kind === 'story' && i.status === 'proposed' && <button type="button" className={link} disabled={busy} onClick={() => setAsking(!asking)}>Write it again</button>}
        </div>
      )}
      {asking && open && (
        <div className="mt-2 flex items-end gap-2">
          <TextInput aria-label="What should be different" placeholder="What should be different? (optional)" value={hint} onChange={(e) => setHint(e.target.value)} />
          <GhostButton type="button" disabled={busy} onClick={() => void onRegenerate(hint).then(() => { setAsking(false); setHint(''); })}>Write</GhostButton>
        </div>
      )}
    </li>
  );
}
