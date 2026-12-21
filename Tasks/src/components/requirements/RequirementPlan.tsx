import { useState } from 'react';
import { Link } from 'react-router-dom';
import { requirementPlanApi, type PlanItem, type RequirementPlanView } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { useAiFeature } from '../ai/aiStatus';
import { GhostButton, PrimaryButton, TextArea } from '../moduleKit';
import { PlanStory } from './PlanStory';
import { openItem, type PlanEdits } from './planFormat';

const POLL_MS = 3000;

/** "Plan from requirement" (AUT-113): AI proposes the backlog, the person edits and ticks, and only that is created. */
export function RequirementPlan({ projectId, requirementId, token, onAsked }: { projectId: string; requirementId: string; token: string; onAsked: () => void }) {
  const on = useAiFeature(token, 'requirement_plan');
  const [view, setView] = useState<RequirementPlanView | null>(null);
  const [edits, setEdits] = useState<Record<string, PlanEdits>>({});
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [asks, setAsks] = useState<Record<string, { on?: boolean; text?: string }>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { reload } = useLoad(`${token}|${projectId}|${requirementId}`, async (active) => {
    while (active()) {
      const r = await requirementPlanApi.get(projectId, requirementId, token);
      if (!active() || !r.success || !r.data) return;
      setView(r.data);
      if (r.data.plan?.status !== 'running') return;
      await new Promise((next) => setTimeout(next, POLL_MS));
    }
  });
  if (!view) return null;
  const { plan } = view;
  if (!plan && !on) return null;

  const run = async (what: string, work: () => Promise<{ success: boolean; message?: string; data?: RequirementPlanView }>) => {
    setBusy(what);
    setError('');
    const r = await work();
    setBusy('');
    if (!r.success || !r.data) {
      setError(r.message ?? 'That did not work. Try again.');
      return null;
    }
    setView(r.data);
    return r.data;
  };
  const start = async () => {
    if (plan && plan.items.some(openItem) && plan.status === 'ready' && !window.confirm('Make a new plan? What is proposed now and not created is lost.')) return;
    setEdits({});
    setTicked(new Set());
    setAsks({});
    if (await run('start', () => requirementPlanApi.start(projectId, requirementId, token))) reload();
  };

  const items = (plan?.items ?? []).map((i): PlanItem => (openItem(i) ? { ...i, ...edits[i.id] } : i));
  const epics = items.filter((i) => i.kind === 'epic');
  const open = items.filter(openItem);
  // Nothing can be ticked away from under a story: its new epic goes with it.
  const chosen = open.filter((i) => ticked.has(i.id) || (i.kind === 'epic' && open.some((s) => s.epicItemId === i.id && ticked.has(s.id))));
  const tick = (id: string, yes: boolean) => setTicked((t) => {
    const next = new Set(t);
    if (yes) next.add(id);
    else next.delete(id);
    return next;
  });
  const create = async () => {
    const r = await run('create', () => requirementPlanApi.create(projectId, requirementId, chosen.map((i) => ({ id: i.id, ...edits[i.id] })), token));
    if (!r) return;
    setTicked(new Set());
    const done = new Set(r.plan?.items.filter((i) => i.status === 'created').map((i) => i.id));
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([id]) => !done.has(id))));
  };
  const questions = (plan?.questions ?? []).map((q) => ({ ...q, text: asks[q.id]?.text ?? q.text, on: !q.sent && (asks[q.id]?.on ?? false) }));
  const ask = async () => {
    if (await run('ask', () => requirementPlanApi.sendQuestions(projectId, requirementId, questions.filter((q) => q.on).map(({ id, text }) => ({ id, text })), token))) onAsked();
  };
  const behind = view.plannedVersion !== null && view.signedVersion !== null && view.plannedVersion < view.signedVersion;
  const tests = chosen.reduce((n, i) => n + (i.action === 'remove' ? 0 : i.criteria.filter((c) => !c.testCaseId).length), 0);
  const planned = plan?.baseVersion != null;

  return (
    <section aria-label="Plan from requirement" className="space-y-3 rounded-lg border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">Backlog from this requirement</p>
          <p className="text-xs text-[color:var(--text-muted)]">
            {view.plannedVersion === null ? 'AI proposes epics, stories with acceptance criteria, estimates and test cases. Nothing is created until you choose it.' : behind ? `Stories exist for version ${view.plannedVersion}. Version ${view.signedVersion} is signed off: plan only what changed.` : <>Planned from version {view.plannedVersion}. <Link to={`/projects/${projectId}/traceability`} className="text-[color:var(--accent)] hover:underline">See the coverage</Link></>}
          </p>
        </div>
        {on && plan?.status !== 'running' && <PrimaryButton type="button" disabled={Boolean(busy || view.blocked)} onClick={() => void start()}>{plan ? 'Plan again' : behind ? `Plan the changes in version ${view.signedVersion}` : view.plannedVersion !== null ? 'Look for what is missing' : 'Plan from requirement'}</PrimaryButton>}
      </div>
      {view.blocked && <p className="text-xs text-[color:var(--text-muted)]">{view.blocked}.</p>}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      {plan?.status === 'running' && <p role="status" className="text-xs">Writing the plan. This takes a minute or two; you can leave this page and come back.</p>}
      {plan?.status === 'failed' && <p role="alert" className="text-xs text-red-500">{plan.error}</p>}

      {plan?.status === 'ready' && (
        <>
          <p className="text-xs text-[color:var(--text-muted)]">
            Written by AI from version {plan.version}{planned ? `, compared with the stories that exist` : ''}. It can be wrong, so read it before you create it.
          </p>
          {items.length === 0 && <p className="text-sm">{planned ? 'The stories that exist already cover this version.' : 'The AI found no work in this requirement.'}</p>}
          {open.length > 0 && (
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setTicked(chosen.length === open.length ? new Set() : new Set(open.map((i) => i.id)))}>
              {chosen.length === open.length ? 'Choose none' : `Choose all (${open.length})`}
            </button>
          )}
          <ul className="space-y-2">
            {[...epics, ...items.filter((i) => i.kind === 'story')].map((i) => (
              <PlanStory
                key={i.id}
                item={i}
                view={view}
                projectId={projectId}
                ticked={chosen.includes(i)}
                busy={Boolean(busy)}
                newEpics={epics}
                onTick={(yes) => tick(i.id, yes)}
                onEdit={(patch) => setEdits((e) => ({ ...e, [i.id]: { ...e[i.id], ...patch } }))}
                onRegenerate={async (hint) => {
                  if (await run('again', () => requirementPlanApi.regenerate(projectId, requirementId, i.id, hint, token))) setEdits((e) => Object.fromEntries(Object.entries(e).filter(([id]) => id !== i.id)));
                }}
              />
            ))}
          </ul>
          {open.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <PrimaryButton type="button" disabled={Boolean(busy || view.blocked) || !chosen.length} onClick={() => void create()}>{busy === 'create' ? 'Creating…' : planned ? `Apply ${chosen.length} chosen` : `Create ${chosen.length} chosen`}</PrimaryButton>
              <GhostButton type="button" disabled={Boolean(busy)} onClick={() => void run('discard', async () => {
                const r = await requirementPlanApi.discard(projectId, requirementId, token);
                return r.success ? requirementPlanApi.get(projectId, requirementId, token) : { success: false, message: r.message };
              })}>Discard the plan</GhostButton>
              {tests > 0 && <span className="text-xs text-[color:var(--text-muted)]">with {tests} new test {tests === 1 ? 'case' : 'cases'}</span>}
            </div>
          )}
          {questions.length > 0 && (
            <section aria-label="Open questions" className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3">
              <p className="text-sm font-semibold">Questions the requirement leaves open</p>
              {questions.map((q) => (
                <div key={q.id} className="flex items-start gap-2 text-xs">
                  {q.sent ? <p className="text-[color:var(--text-muted)]">{q.text} (sent)</p> : (
                    <>
                      <input type="checkbox" className="mt-2" aria-label={`Send: ${q.text}`} checked={q.on} onChange={(e) => setAsks((a) => ({ ...a, [q.id]: { ...a[q.id], on: e.target.checked } }))} />
                      <TextArea rows={2} aria-label="Question" value={q.text} onChange={(e) => setAsks((a) => ({ ...a, [q.id]: { ...a[q.id], text: e.target.value } }))} />
                    </>
                  )}
                </div>
              ))}
              {questions.some((q) => !q.sent) && <GhostButton type="button" disabled={Boolean(busy) || !questions.some((q) => q.on && q.text.trim())} onClick={() => void ask()}>Send the chosen questions to the customer</GhostButton>}
            </section>
          )}
        </>
      )}
    </section>
  );
}
