import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api, autopilotApi, type SupportLevel, type TriageField } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { CrudPage, type Row } from '../../components/CrudPage';
import { Field, GhostButton, PrimaryButton, SectionPage, Select, TextInput } from '../../components/moduleKit';
import { PersonMultiSelect, toPeople } from '../../components/people';
import { SupportMailboxes } from './SupportMailboxes';

const MANAGE = 'taskflow.service.settings.manage';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

type Settings = {
  defaultSlaPolicyId?: string | null;
  businessHours: { enabled: boolean; utcOffsetMinutes: number; days: { day: number; start: string; end: string }[] };
  assignment: { mode: 'none' | 'round_robin' | 'least_open'; queues: Record<string, string[]> };
  csat: { enabled: boolean; question: string };
  escalation: { levels: SupportLevel[] };
  autopilot: { autoApply: TriageField[]; draftArticles: boolean };
};

const TRIAGE: Array<[TriageField, string]> = [['priority', 'Priority'], ['queue', 'Queue'], ['project', 'Project'], ['level', 'Support level']];

type Team = { _id: string; name: string; color?: string; memberCount: number };

export function ServiceSettingsPage() {
  const { token, user } = useAuth();
  const manage = canAny(user, MANAGE);
  const [s, setS] = useState<Settings | null>(null);
  const [slas, setSlas] = useState<Row[]>([]);
  const [people, setPeople] = useState<Row[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [newQueue, setNewQueue] = useState('');
  const [msg, setMsg] = useState('');
  const [on, setOn] = useState<{ answer: boolean; triage: boolean; article: boolean } | null>(null);
  useLoad(token ?? null, async (active) => {
    const r = await autopilotApi.switches(token!);
    if (active() && r.success && r.data) setOn(r.data);
  });
  useEffect(() => {
    if (!token) return;
    api.get<Settings>('/service/settings', token).then((r) => r.data && setS({ ...r.data, assignment: { mode: r.data.assignment?.mode ?? 'none', queues: r.data.assignment?.queues ?? {} }, escalation: { levels: r.data.escalation?.levels ?? [] }, autopilot: r.data.autopilot ?? { autoApply: [], draftArticles: false } }));
    if (manage) api.get<Team[]>('/service/support-teams', token).then((r) => setTeams(Array.isArray(r.data) ? r.data : []));
    api.get<Row[]>('/service/sla', token).then((r) => setSlas(Array.isArray(r.data) ? r.data : []));
    api.get<Row[]>('/core/people', token).then((r) => setPeople(Array.isArray(r.data) ? r.data : []));
  }, [token, manage]);
  if (!s) return <SectionPage title="Service settings">Loading…</SectionPage>;
  const bh = s.businessHours;
  const save = async () => {
    if (!token) return;
    const r = await api.put('/service/settings', s, token);
    setMsg(r.success ? 'Saved.' : r.message ?? 'Failed');
    setTimeout(() => setMsg(''), 3000);
  };
  const setDay = (day: number, patch: Partial<{ start: string; end: string }> | null) => {
    const rest = bh.days.filter((d) => d.day !== day);
    const cur = bh.days.find((d) => d.day === day) ?? { day, start: '09:00', end: '18:00' };
    setS({ ...s, businessHours: { ...bh, days: patch === null ? rest : [...rest, { ...cur, ...patch }].sort((a, b) => a.day - b.day) } });
  };
  const queues = s.assignment.queues;
  const levels = s.escalation.levels;
  const setLevels = (next: SupportLevel[]) => setS({ ...s, escalation: { levels: next } });
  const setLevel = (i: number, patch: Partial<SupportLevel>) => setLevels(levels.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const moveLevel = (i: number, by: number) => {
    const next = [...levels];
    const [l] = next.splice(i, 1);
    next.splice(i + by, 0, l);
    setLevels(next);
  };
  return (
    <SectionPage title="Service settings" subtitle="SLA clock, default policy, auto-assignment, support autopilot, support levels and satisfaction surveys.">
      <fieldset disabled={!manage} className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
          <h2 className="text-sm font-semibold">SLA</h2>
          <Field label="Default SLA policy for new tickets">
            <Select value={String(s.defaultSlaPolicyId ?? '')} onChange={(e) => setS({ ...s, defaultSlaPolicyId: e.target.value || null })}>
              <option value="">None</option>
              {slas.map((p) => (
                <option key={String(p._id)} value={String(p._id)}>
                  {String(p.name)}
                </option>
              ))}
            </Select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={bh.enabled} onChange={(e) => setS({ ...s, businessHours: { ...bh, enabled: e.target.checked } })} /> SLA clock runs only during business hours
          </label>
          {bh.enabled && (
            <>
              <Field label="Timezone offset from UTC (minutes, e.g. 330 = UTC+5:30)">
                <TextInput type="number" value={bh.utcOffsetMinutes} onChange={(e) => setS({ ...s, businessHours: { ...bh, utcOffsetMinutes: Number(e.target.value) } })} />
              </Field>
              {DAYS.map((label, day) => {
                const d = bh.days.find((x) => x.day === day);
                return (
                  <div key={day} className="grid grid-cols-[4rem_auto_1fr_1fr] items-center gap-2 text-sm">
                    <span>{label}</span>
                    <input type="checkbox" checked={Boolean(d)} onChange={(e) => setDay(day, e.target.checked ? {} : null)} />
                    <TextInput type="time" disabled={!d} value={d?.start ?? ''} onChange={(e) => setDay(day, { start: e.target.value })} />
                    <TextInput type="time" disabled={!d} value={d?.end ?? ''} onChange={(e) => setDay(day, { end: e.target.value })} />
                  </div>
                );
              })}
            </>
          )}
        </div>
        <div className="space-y-4">
          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
            <h2 className="text-sm font-semibold">Auto-assignment</h2>
            <Field label="Mode">
              <Select value={s.assignment.mode} onChange={(e) => setS({ ...s, assignment: { ...s.assignment, mode: e.target.value as Settings['assignment']['mode'] } })}>
                <option value="none">Off — assign manually</option>
                <option value="round_robin">Round robin</option>
                <option value="least_open">Fewest open tickets</option>
              </Select>
            </Field>
            {s.assignment.mode !== 'none' && (
              <>
                {Object.entries(queues).map(([q, ids]) => (
                  <Field key={q} label={q === '*' ? 'Any queue (fallback)' : `Queue: ${q}`}>
                    <div className="flex items-start gap-2">
                      <PersonMultiSelect
                        className="flex-1"
                        values={ids}
                        onChange={(next) => setS({ ...s, assignment: { ...s.assignment, queues: { ...queues, [q]: next } } })}
                        people={toPeople(people)}
                        placeholder="Add agents to this queue…"
                        aria-label={`Agents for ${q === '*' ? 'any queue' : q}`}
                      />
                      <button
                        type="button"
                        className="mt-2 shrink-0 text-xs text-rose-500"
                        onClick={() => {
                          const rest = Object.fromEntries(Object.entries(queues).filter(([name]) => name !== q));
                          setS({ ...s, assignment: { ...s.assignment, queues: rest } });
                        }}
                      >
                        remove
                      </button>
                    </div>
                  </Field>
                ))}
                <div className="flex gap-2">
                  <TextInput placeholder='Queue name (or "*" for any)' value={newQueue} onChange={(e) => setNewQueue(e.target.value)} />
                  <GhostButton
                    onClick={() => {
                      const q = newQueue.trim();
                      if (q && !queues[q]) setS({ ...s, assignment: { ...s.assignment, queues: { ...queues, [q]: [] } } });
                      setNewQueue('');
                    }}
                  >
                    Add queue
                  </GhostButton>
                </div>
              </>
            )}
          </div>
          <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
            <h2 className="text-sm font-semibold">Customer satisfaction (CSAT)</h2>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={s.csat.enabled} onChange={(e) => setS({ ...s, csat: { ...s.csat, enabled: e.target.checked } })} /> Email a 1–5 rating request when a ticket is resolved or closed
            </label>
            <Field label="Question">
              <TextInput value={s.csat.question} onChange={(e) => setS({ ...s, csat: { ...s.csat, question: e.target.value } })} />
            </Field>
          </div>
        </div>
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3 lg:col-span-2">
          <h2 className="text-sm font-semibold">Support autopilot</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            {on && `Answers for customers in the portal: ${on.answer ? 'on' : 'off'}. Triage of new tickets: ${on.triage ? 'on' : 'off'}. Help articles from tickets: ${on.article ? 'on' : 'off'}. `}
            An admin turns these on in Core, AI.
          </p>
          <div>
            <p className="text-sm">Triage may set these by itself. Everything else waits for someone to accept it.</p>
            <div className="mt-2 flex flex-wrap gap-4">
              {TRIAGE.map(([field, label]) => (
                <label key={field} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={s.autopilot.autoApply.includes(field)} onChange={(e) => setS({ ...s, autopilot: { ...s.autopilot, autoApply: e.target.checked ? [...s.autopilot.autoApply, field] : s.autopilot.autoApply.filter((f) => f !== field) } })} /> {label}
                </label>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.autopilot.draftArticles} onChange={(e) => setS({ ...s, autopilot: { ...s.autopilot, draftArticles: e.target.checked } })} /> Draft a help article whenever a ticket is resolved. Someone still checks and publishes it.
          </label>
        </div>
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3 lg:col-span-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold">Support levels and escalation</h2>
            <span className="text-xs text-[color:var(--text-muted)]">Listed in escalation order. New tickets start at the first level.</span>
          </div>
          {levels.length === 0 && (
            <div className="flex flex-wrap items-center gap-3 text-sm text-[color:var(--text-muted)]">
              No support levels yet, so tickets are not escalated.
              <GhostButton
                onClick={() =>
                  setLevels(['First line', 'Second line', 'Third line'].map((name, i) => ({ key: `L${i + 1}`, name, teamIds: [], autoBeforeBreachMinutes: i < 2 ? 30 : null })))
                }
              >
                Start with L1, L2 and L3
              </GhostButton>
            </div>
          )}
          {levels.map((l, i) => (
            <div key={i} className="rounded-xl border border-[color:var(--border-subtle)] p-3 space-y-2">
              <div className="grid gap-2 sm:grid-cols-[6rem_1fr_auto] items-end">
                <Field label="Code">
                  <TextInput value={l.key} maxLength={20} onChange={(e) => setLevel(i, { key: e.target.value })} aria-label={`Level ${i + 1} code`} />
                </Field>
                <Field label="Name">
                  <TextInput value={l.name} maxLength={80} onChange={(e) => setLevel(i, { name: e.target.value })} aria-label={`Level ${i + 1} name`} />
                </Field>
                <div className="flex gap-2 pb-2 text-xs">
                  <button type="button" disabled={i === 0} onClick={() => moveLevel(i, -1)} className="disabled:opacity-30" aria-label="Move up">↑</button>
                  <button type="button" disabled={i === levels.length - 1} onClick={() => moveLevel(i, 1)} className="disabled:opacity-30" aria-label="Move down">↓</button>
                  <button type="button" className="text-rose-500" onClick={() => setLevels(levels.filter((_, j) => j !== i))}>remove</button>
                </div>
              </div>
              <div>
                <span className="text-xs text-[color:var(--text-muted)]">Teams at this level (escalated tickets go to the member with the fewest open tickets)</span>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {teams.map((t) => {
                    const on = l.teamIds.includes(t._id);
                    return (
                      <button
                        key={t._id}
                        type="button"
                        onClick={() => setLevel(i, { teamIds: on ? l.teamIds.filter((x) => x !== t._id) : [...l.teamIds, t._id] })}
                        className={`rounded-full border px-2.5 py-1 text-xs transition ${on ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
                      >
                        {t.name} <span className="opacity-60">· {t.memberCount}</span>
                      </button>
                    );
                  })}
                  {teams.length === 0 && <span className="text-xs text-[color:var(--text-muted)]">No teams yet. Create them under Resources → Teams.</span>}
                </div>
              </div>
              {i < levels.length - 1 ? (
                <label className="flex flex-wrap items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={l.autoBeforeBreachMinutes != null}
                    onChange={(e) => setLevel(i, { autoBeforeBreachMinutes: e.target.checked ? 30 : null })}
                  />
                  Escalate to {levels[i + 1].name || levels[i + 1].key} automatically
                  {l.autoBeforeBreachMinutes != null && (
                    <>
                      <TextInput
                        type="number"
                        min={0}
                        className="w-24"
                        value={l.autoBeforeBreachMinutes}
                        onChange={(e) => setLevel(i, { autoBeforeBreachMinutes: Math.max(0, Number(e.target.value) || 0) })}
                        aria-label={`Minutes before the SLA due time for ${l.key}`}
                      />
                      minutes before an SLA due time
                    </>
                  )}
                </label>
              ) : (
                <p className="text-xs text-[color:var(--text-muted)]">Highest level: tickets are not escalated further automatically.</p>
              )}
            </div>
          ))}
          {levels.length > 0 && (
            <GhostButton onClick={() => setLevels([...levels, { key: `L${levels.length + 1}`, name: '', teamIds: [], autoBeforeBreachMinutes: null }])}>Add level</GhostButton>
          )}
        </div>
      </fieldset>
      {(manage || canAny(user, 'taskflow.service.mailbox.manage')) && (
        <SupportMailboxes token={token ?? null} canManage={canAny(user, 'taskflow.service.mailbox.manage')} queues={['email', ...Object.keys(queues).filter((q) => q !== 'email')]} />
      )}
      {manage && (
        <div className="flex items-center gap-3">
          <PrimaryButton onClick={save}>Save settings</PrimaryButton>
          {msg && <span className="text-sm text-[color:var(--text-muted)]">{msg}</span>}
        </div>
      )}
    </SectionPage>
  );
}

export function SavedRepliesPage() {
  return (
    <CrudPage
      title="Saved replies"
      subtitle="Reusable answers for agents. Shared replies are visible to everyone; private ones only to you."
      endpoint="/service/saved-replies"
      createLabel="New reply"
      columns={[
        { header: 'Title', render: (r) => <span className="font-medium">{String(r.title)}</span> },
        { header: 'Reply', render: (r) => <span className="line-clamp-2 text-[color:var(--text-muted)]">{String(r.body)}</span> },
        { header: 'Shared', render: (r) => (r.shared ? 'Yes' : 'Private') },
      ]}
      fields={[
        { key: 'title', label: 'Title', required: true },
        { key: 'body', label: 'Reply', type: 'textarea', required: true },
        { key: 'shared', label: 'Shared', type: 'checkbox', placeholder: 'Share with all agents (needs service settings permission)' },
      ]}
    />
  );
}
