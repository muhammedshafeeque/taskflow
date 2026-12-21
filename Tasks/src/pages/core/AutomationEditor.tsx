import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AutomationHistory } from '../../components/automations/AutomationHistory';
import { StepParams } from '../../components/automations/StepParams';
import { emptyDraft, newStep, OPS_FOR } from '../../components/automations/automationUi';
import { Field, GhostButton, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { toPeople, type PersonOption } from '../../components/people';
import { useAuth } from '../../contexts/useAuth';
import {
  automationsApi,
  coreApi,
  type AutomationCatalog,
  type AutomationCondition,
  type AutomationDraft,
  type AutomationIdentity,
  type AutomationOptions,
  type AutomationTestResult,
} from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const heading = 'text-xs font-bold uppercase tracking-[0.14em] text-[color:var(--accent)]';

/** Core → Automations → one automation: When / If / Then / Run as, a test against a past event, and its history. */
export function AutomationEditor() {
  const { id } = useParams<{ id: string }>();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.automation.manage');
  const [catalog, setCatalog] = useState<AutomationCatalog | null>(null);
  const [options, setOptions] = useState<AutomationOptions | null>(null);
  const [identities, setIdentities] = useState<AutomationIdentity[]>([]);
  const [people, setPeople] = useState<PersonOption[]>([]);
  const [draft, setDraft] = useState<AutomationDraft>(emptyDraft);
  const [includePresent, setIncludePresent] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [past, setPast] = useState<Array<{ id: string; title: string; at: string | null }>>([]);
  const [eventId, setEventId] = useState('');
  const [test, setTest] = useState<AutomationTestResult | null>(null);
  const tab = params.get('tab') === 'history' && id ? 'history' : 'setup';
  const recipe = params.get('recipe');

  const { loading } = useLoad(token ? `automation:${id ?? 'new'}:${recipe}` : null, async (active) => {
    const [c, o, ids, ppl, one] = await Promise.all([
      automationsApi.catalog(token!),
      canManage ? automationsApi.options(token!) : null,
      automationsApi.identities(token!),
      coreApi.people(token!),
      id ? automationsApi.get(id, token!) : null,
    ]);
    if (!active()) return;
    setCatalog(c.data ?? null);
    setOptions(o?.data ?? null);
    setIdentities((ids.data ?? []).filter((x) => x.enabled));
    setPeople(toPeople(ppl.data ?? []));
    if (one && !one.success) setError(one.message ?? 'Automation not found');
    const from = c.data?.recipes.find((r) => r.key === recipe);
    if (one?.data) setDraft(one.data);
    else if (from) setDraft({ ...emptyDraft(), name: from.name, description: from.description, event: from.event, match: from.match, conditions: from.conditions, oncePerRecord: from.oncePerRecord, actions: from.actions.map((a) => ({ ...a, id: Math.random().toString(16).slice(2, 10) })) });
  });

  useLoad(token && canManage && draft.event ? `past:${draft.event}` : null, async (active) => {
    const r = await automationsApi.pastEvents(draft.event, token!);
    if (!active()) return;
    setPast(r.data ?? []);
    setEventId(r.data?.[0]?.id ?? '');
    setTest(null);
  });

  const event = catalog?.events.find((e) => e.key === draft.event);
  const fieldOf = (key: string) => event?.fields.find((f) => f.key === key);
  const fits = useMemo(() => new Set(event?.actions ?? []), [event]);
  const set = (patch: Partial<AutomationDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setSaved('');
  };
  const setCondition = (i: number, patch: Partial<AutomationCondition>) => set({ conditions: draft.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const move = (i: number, by: number) => {
    const list = [...draft.actions];
    [list[i], list[i + by]] = [list[i + by], list[i]];
    set({ actions: list });
  };

  const save = async (enabled = draft.enabled) => {
    setBusy(true);
    setError('');
    const r = await automationsApi.save({ ...draft, enabled, includePresent }, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setDraft(r.data);
    setSaved(enabled ? 'Saved. It is on.' : 'Saved. It is off.');
    if (!id) navigate(`/core/automations/${r.data._id}`, { replace: true });
  };
  const runTest = async () => {
    setError('');
    const r = await automationsApi.test({ ...draft, eventId }, token!);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not try it');
    setTest(r.data);
  };

  if (loading) return <SectionPage title="Automation"><p className="text-sm text-[color:var(--text-muted)]">Loading…</p></SectionPage>;
  const readOnly = !canManage;

  return (
    <SectionPage
      title={draft.name || 'New automation'}
      subtitle="When something happens, if it matches, then do these steps, as a service account whose rights you choose."
      toolbar={<Link to="/core/automations" className="text-sm text-[color:var(--accent)] hover:underline">All automations</Link>}
    >
      {id && (
        <div className="flex gap-1 border-b border-[color:var(--border-subtle)]">
          {(['setup', 'history'] as const).map((t) => (
            <button key={t} onClick={() => setParams(t === 'setup' ? {} : { tab: t }, { replace: true })} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t ? 'border-[color:var(--accent)]' : 'border-transparent text-[color:var(--text-muted)]'}`}>
              {t === 'setup' ? 'Set up' : 'History'}
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {draft.offReason && !draft.enabled && <p role="status" className="rounded-xl bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">It was turned off by itself. {draft.offReason}</p>}
      {Boolean(draft.heldThisHour) && <p className="rounded-xl bg-amber-500/10 px-4 py-3 text-sm">{draft.heldThisHour} event(s) were held back this hour by the run limit.</p>}

      {tab === 'history' ? (
        <AutomationHistory automationId={id} canManage={canManage} />
      ) : (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <fieldset disabled={readOnly} className="space-y-5">
            <section className={box}>
              <Field label="Name *"><TextInput value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
              <Field label="What it is for"><TextArea rows={2} value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} /></Field>
            </section>

            <section className={box}>
              <h2 className={heading}>When</h2>
              <Select aria-label="When" value={draft.event} onChange={(e) => set({ event: e.target.value, conditions: [], actions: draft.actions.filter((a) => catalog?.events.find((x) => x.key === e.target.value)?.actions.includes(a.type)) })}>
                <option value="">Choose what starts it…</option>
                {catalog?.events.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}
              </Select>
              {event?.hint && <p className="text-xs text-[color:var(--text-muted)]">{event.hint}</p>}
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.oncePerRecord} onChange={(e) => set({ oncePerRecord: e.target.checked })} /> Only once for each record, whatever happens to it later
              </label>
            </section>

            {event && (
              <section className={box}>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className={heading}>If</h2>
                  {draft.conditions.length > 1 && (
                    <Select aria-label="Match" value={draft.match} onChange={(e) => set({ match: e.target.value as 'all' | 'any' })} className="max-w-[14rem]">
                      <option value="all">all of these are true</option>
                      <option value="any">any of these is true</option>
                    </Select>
                  )}
                </div>
                {!draft.conditions.length && <p className="text-sm text-[color:var(--text-muted)]">Every time. Add a condition to narrow it down.</p>}
                {draft.conditions.map((c, i) => {
                  const f = fieldOf(c.field);
                  const ops = OPS_FOR[f?.type ?? 'text'];
                  return (
                    <div key={i} className="grid gap-2 sm:grid-cols-[1fr_auto_1fr_auto]">
                      <Select aria-label="Field" value={c.field} onChange={(e) => setCondition(i, { field: e.target.value, op: OPS_FOR[fieldOf(e.target.value)?.type ?? 'text'][0].op, value: '' })}>
                        {event.fields.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
                      </Select>
                      <Select aria-label="Compare" value={c.op} onChange={(e) => setCondition(i, { op: e.target.value as AutomationCondition['op'] })}>
                        {ops.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
                      </Select>
                      {c.op === 'exists' ? (
                        <Select aria-label="Value" value={c.value === false ? 'no' : 'yes'} onChange={(e) => setCondition(i, { value: e.target.value === 'yes' })}>
                          <option value="yes">yes</option>
                          <option value="no">no (empty)</option>
                        </Select>
                      ) : f?.type === 'yesno' ? (
                        <Select aria-label="Value" value={String(c.value ?? true)} onChange={(e) => setCondition(i, { value: e.target.value === 'true' })}>
                          <option value="true">yes</option>
                          <option value="false">no</option>
                        </Select>
                      ) : (
                        <TextInput
                          aria-label="Value"
                          type={f?.type === 'number' ? 'number' : f?.type === 'day' ? 'date' : 'text'}
                          placeholder={c.op === 'in' ? 'Separate with commas' : ''}
                          value={Array.isArray(c.value) ? c.value.join(', ') : String(c.value ?? '')}
                          onChange={(e) => setCondition(i, { value: c.op === 'in' ? e.target.value.split(',').map((x) => x.trim()) : f?.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value })}
                        />
                      )}
                      <GhostButton type="button" aria-label="Remove condition" onClick={() => set({ conditions: draft.conditions.filter((_, j) => j !== i) })}>✕</GhostButton>
                    </div>
                  );
                })}
                <GhostButton type="button" onClick={() => set({ conditions: [...draft.conditions, { field: event.fields[0].key, op: OPS_FOR[event.fields[0].type][0].op, value: '' }] })}>Add a condition</GhostButton>
              </section>
            )}

            {event && (
              <section className={box}>
                <h2 className={heading}>Then</h2>
                <p className="text-xs text-[color:var(--text-muted)]">Steps run in order; one that fails does not stop the others, except an approval. Use {'{{field}}'} in text, for example {event.fields.slice(0, 3).map((f) => `{{${f.key}}}`).join(', ')}.</p>
                {draft.actions.map((s, i) => {
                  const def = catalog?.actions.find((a) => a.key === s.type);
                  if (!def) return null;
                  return (
                    <div key={s.id ?? i} className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-[color:var(--text-muted)]">{i + 1}.</span>
                        <span className="font-medium">{def.label}</span>
                        <span className="ml-auto flex gap-1">
                          <GhostButton type="button" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>↑</GhostButton>
                          <GhostButton type="button" aria-label="Move down" disabled={i === draft.actions.length - 1} onClick={() => move(i, 1)}>↓</GhostButton>
                          <GhostButton type="button" aria-label="Remove step" onClick={() => set({ actions: draft.actions.filter((_, j) => j !== i) })}>✕</GhostButton>
                        </span>
                      </div>
                      <StepParams action={def} event={event} params={s.params} people={people} options={options} onChange={(p) => set({ actions: draft.actions.map((x, j) => (j === i ? { ...x, params: p } : x)) })} />
                    </div>
                  );
                })}
                <Select
                  aria-label="Add a step"
                  value=""
                  onChange={(e) => {
                    const def = catalog?.actions.find((a) => a.key === e.target.value);
                    if (def) set({ actions: [...draft.actions, newStep(def)] });
                  }}
                >
                  <option value="">Add a step…</option>
                  {[...new Set(catalog?.actions.map((a) => a.group))].map((g) => (
                    <optgroup key={g} label={g}>
                      {catalog?.actions.filter((a) => a.group === g && fits.has(a.key)).map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
                    </optgroup>
                  ))}
                </Select>
              </section>
            )}

            <section className={box}>
              <h2 className={heading}>Run as</h2>
              <Select aria-label="Run as" value={draft.identityId ?? ''} onChange={(e) => set({ identityId: e.target.value || null })}>
                <option value="">Choose a service account…</option>
                {identities.map((x) => <option key={x._id} value={x._id}>{x.name}{x.role ? ` (${x.role.name})` : ''}</option>)}
              </Select>
              <p className="text-xs text-[color:var(--text-muted)]">
                Every step is checked against what this account may do, like a person. You can only choose an account that may do no more than you. <Link className="text-[color:var(--accent)] hover:underline" to="/core/automations?tab=accounts">Service accounts</Link>
              </p>
            </section>

            {!readOnly && (
              <div className="flex flex-wrap items-center gap-3">
                <PrimaryButton type="button" disabled={busy} onClick={() => save(true)}>{draft.enabled ? 'Save' : 'Save and turn on'}</PrimaryButton>
                <GhostButton type="button" disabled={busy} onClick={() => save(false)}>{draft.enabled ? 'Save and turn off' : 'Save as draft'}</GhostButton>
                {event?.scheduled && !draft.enabled && (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={includePresent} onChange={(e) => setIncludePresent(e.target.checked)} /> Also run for records that already match now
                  </label>
                )}
                {saved && <span role="status" className="text-sm text-emerald-600">{saved}</span>}
              </div>
            )}
          </fieldset>

          {canManage && event && (
            <aside className={`${box} self-start`}>
              <h2 className={heading}>Try it</h2>
              <p className="text-xs text-[color:var(--text-muted)]">See what it would do for a past event. Nothing is changed and nobody is told.</p>
              {past.length ? (
                <Select aria-label="Past event" value={eventId} onChange={(e) => setEventId(e.target.value)}>
                  {past.map((p) => <option key={p.id} value={p.id}>{p.title}{p.at ? ` · ${new Date(p.at).toLocaleDateString()}` : ' · now'}</option>)}
                </Select>
              ) : (
                <p className="text-sm text-[color:var(--text-muted)]">No event or record of this kind yet.</p>
              )}
              <GhostButton type="button" disabled={!eventId} onClick={runTest}>Try it</GhostButton>
              {test && (
                <div className="space-y-3 text-sm">
                  <p className="font-medium">{test.title}</p>
                  <StatusPill label={test.matched ? 'would run' : 'would not run'} tone={test.matched ? 'green' : 'slate'} />
                  <ul className="space-y-0.5">
                    {test.checks.map((c, i) => <li key={i}>{c.ok ? '✓' : '✗'} {c.text} <span className="text-[color:var(--text-muted)]">(it is {c.actual})</span></li>)}
                  </ul>
                  {test.problems.map((p) => <p key={p} className="text-rose-500">{p}</p>)}
                  <ol className="list-decimal space-y-1 pl-5">
                    {test.steps.map((s) => (
                      <li key={s.id}>
                        {s.text}
                        {s.problems.map((p) => <p key={p} className="text-rose-500">{p}</p>)}
                      </li>
                    ))}
                  </ol>
                  <details>
                    <summary className="cursor-pointer text-xs text-[color:var(--text-muted)]">The record's fields</summary>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                      {test.values.map((v) => (
                        <div key={v.label} className="contents">
                          <dt className="text-[color:var(--text-muted)]">{v.label}</dt>
                          <dd>{v.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </SectionPage>
  );
}
