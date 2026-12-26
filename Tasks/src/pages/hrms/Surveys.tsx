import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { surveysApi, type HrSurvey, type MySurvey, type SurveyKind, type SurveyResults, type SurveyTrend } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { KIND_LABEL, enpsTone, missingAnswers, questionFrom, scaleOf, type QKind } from './surveyForm';

/** Pulse and engagement surveys (AUT-190): HR → Surveys, and answering in Me. */

const muted = 'text-xs text-[color:var(--text-muted)]';
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const d = (v?: string | null) => (v ? v.slice(0, 10) : '');
const TONE = { good: 'green', fair: 'amber', poor: 'red', none: 'slate' } as const;

function Alert({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  ) : null;
}

// ── Me: answer surveys ──────────────────────────────────────────────────────

function AnswerForm({ s, onDone }: { s: MySurvey; onDone: (text: string) => void }) {
  const { token } = useAuth();
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (key: string, value: unknown) => setAnswers((a) => ({ ...a, [key]: value }));
  const send = async () => {
    const missing = missingAnswers(s.questions, answers);
    if (missing.length) return setError(`Answer: ${missing.join('; ')}`);
    if (!token) return;
    setBusy(true);
    const r = await surveysApi.answer(s.roundId, answers, token);
    setBusy(false);
    if (r.success) onDone('Thanks, your answers are in. They are saved without your name.');
    else setError(r.message ?? 'Could not send your answers');
  };
  return (
    <div className={`${card} space-y-4 p-4`}>
      <div>
        <p className="font-semibold">{s.title}</p>
        {s.description && <p className={muted}>{s.description}</p>}
        <p className={muted}>Open until {d(s.closesAt)}. Your answers are anonymous: HR sees results only for groups of several people.</p>
      </div>
      {s.questions.map((q) => (
        <div key={q.key} className="space-y-1">
          <p className="text-sm">
            {q.text}
            {!q.required && <span className={muted}> (optional)</span>}
          </p>
          {(q.kind === 'rating' || q.kind === 'enps') && (
            <div className="flex flex-wrap gap-1">
              {scaleOf(q.kind).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => set(q.key, n)}
                  className={`h-8 w-8 rounded-lg border text-sm ${answers[q.key] === n ? 'border-[color:var(--accent)] bg-[color:var(--accent)] text-white' : 'border-[color:var(--border-subtle)]'}`}
                >
                  {n}
                </button>
              ))}
            </div>
          )}
          {q.kind === 'single' && (
            <Select value={String(answers[q.key] ?? '')} onChange={(e) => set(q.key, e.target.value)}>
              <option value="">Choose…</option>
              {q.options.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </Select>
          )}
          {q.kind === 'multi' && (
            <div className="flex flex-wrap gap-3">
              {q.options.map((o) => {
                const list = (answers[q.key] as string[] | undefined) ?? [];
                return (
                  <label key={o} className="flex items-center gap-1 text-sm">
                    <input type="checkbox" checked={list.includes(o)} onChange={(e) => set(q.key, e.target.checked ? [...list, o] : list.filter((x) => x !== o))} />
                    {o}
                  </label>
                );
              })}
            </div>
          )}
          {q.kind === 'text' && <TextArea rows={3} value={String(answers[q.key] ?? '')} onChange={(e) => set(q.key, e.target.value)} />}
        </div>
      ))}
      <Alert text={error} />
      <PrimaryButton disabled={busy} onClick={send}>
        Send answers
      </PrimaryButton>
    </div>
  );
}

export function MySurveysCard() {
  const { token } = useAuth();
  const [list, setList] = useState<MySurvey[] | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await surveysApi.mine(token!);
    if (!active()) return;
    if (r.success && r.data) setList(r.data);
    else setError(r.message ?? 'Could not load');
  });
  return (
    <div className="space-y-3">
      <Alert text={error} />
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      {list && list.length === 0 && <p className={muted}>No surveys are waiting for you.</p>}
      {(list ?? []).map((s) => (
        <AnswerForm
          key={s.roundId}
          s={s}
          onDone={(text) => {
            setMessage(text);
            reload();
          }}
        />
      ))}
    </div>
  );
}

// ── HR: build surveys and read results ──────────────────────────────────────

type Draft = { kind: QKind; text: string; choices: string };

function SurveyEditor({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<SurveyKind>('pulse');
  const [repeat, setRepeat] = useState<'once' | 'monthly'>('once');
  const [openDays, setOpenDays] = useState(7);
  const [departments, setDepartments] = useState('');
  const [questions, setQuestions] = useState<Draft[]>([{ kind: 'enps', text: 'How likely are you to recommend working here to a friend?', choices: '' }]);
  const [error, setError] = useState('');
  const change = (i: number, patch: Partial<Draft>) => setQuestions((qs) => qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const save = async () => {
    if (!token) return;
    const depts = departments.split(',').map((x) => x.trim()).filter(Boolean);
    const r = await surveysApi.create(
      {
        title,
        kind,
        questions: questions.map((q, i) => questionFrom(i, q.kind, q.text, q.choices)),
        schedule: { repeat, dayOfMonth: 1, openDays },
        audience: { everyone: depts.length === 0, departments: depts, teamIds: [], levels: [] },
      },
      token
    );
    if (r.success) onSaved();
    else setError(r.message ?? 'Could not save');
  };
  return (
    <Modal title="New survey" onClose={onClose} wide footer={<PrimaryButton onClick={save}>Save as draft</PrimaryButton>}>
      <div className="space-y-3">
        <Field label="Title">
          <TextInput value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="When to ask">
            <Select value={kind} onChange={(e) => setKind(e.target.value as SurveyKind)}>
              <option value="pulse">Pulse (everyone in the audience)</option>
              <option value="onboarding_30">30 days after joining</option>
              <option value="onboarding_60">60 days after joining</option>
              <option value="onboarding_90">90 days after joining</option>
              <option value="training">After a training</option>
            </Select>
          </Field>
          {kind === 'pulse' && (
            <Field label="Repeat">
              <Select value={repeat} onChange={(e) => setRepeat(e.target.value as 'once' | 'monthly')}>
                <option value="once">Once</option>
                <option value="monthly">Every month</option>
              </Select>
            </Field>
          )}
          <Field label="Days open">
            <TextInput type="number" min={1} max={60} value={openDays} onChange={(e) => setOpenDays(Number(e.target.value) || 7)} />
          </Field>
        </div>
        <Field label="Departments (comma separated, empty for everyone)">
          <TextInput value={departments} onChange={(e) => setDepartments(e.target.value)} />
        </Field>
        <p className="text-sm font-semibold">Questions</p>
        {questions.map((q, i) => (
          <div key={i} className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3">
            <div className="flex gap-2">
              <Select value={q.kind} onChange={(e) => change(i, { kind: e.target.value as QKind })}>
                {(Object.keys(KIND_LABEL) as QKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </Select>
              <GhostButton onClick={() => setQuestions((qs) => qs.filter((_, j) => j !== i))}>Remove</GhostButton>
            </div>
            <TextInput placeholder="Question" value={q.text} onChange={(e) => change(i, { text: e.target.value })} />
            {(q.kind === 'single' || q.kind === 'multi') && <TextArea rows={3} placeholder="One choice per line" value={q.choices} onChange={(e) => change(i, { choices: e.target.value })} />}
          </div>
        ))}
        <GhostButton onClick={() => setQuestions((qs) => [...qs, { kind: 'rating', text: '', choices: '' }])}>Add a question</GhostButton>
        <Alert text={error} />
      </div>
    </Modal>
  );
}

function ResultsView({ s }: { s: HrSurvey }) {
  const { token } = useAuth();
  const [groupBy, setGroupBy] = useState('all');
  const [results, setResults] = useState<SurveyResults | null>(null);
  const [trend, setTrend] = useState<SurveyTrend | null>(null);
  const [themes, setThemes] = useState<Record<string, Array<{ theme: string; summary: string }>>>({});
  const [error, setError] = useState('');
  const [action, setAction] = useState({ group: 'Everyone', text: '' });
  const [actions, setActions] = useState(s.actions);
  useLoad(token ? `${s._id}:${groupBy}` : null, async (active) => {
    const [r, t] = await Promise.all([surveysApi.results(s._id, groupBy, token!), surveysApi.trend(s._id, token!)]);
    if (!active()) return;
    if (r.success && r.data) setResults(r.data);
    else setError(r.message ?? 'Could not load results');
    if (t.success && t.data) setTrend(t.data);
  });
  const summarize = async (group: string) => {
    if (!token) return;
    const r = await surveysApi.themes(s._id, { groupBy, group }, token);
    if (r.success && r.data) setThemes((x) => ({ ...x, [group]: r.data!.themes }));
    else setError(r.message ?? 'Could not sum up the answers');
  };
  const addAction = async () => {
    if (!token || !action.text.trim()) return;
    const r = await surveysApi.addAction(s._id, action, token);
    if (r.success && r.data) {
      setActions(r.data);
      setAction({ ...action, text: '' });
    } else setError(r.message ?? 'Could not add the action');
  };
  const toggle = async (id: string, done: boolean) => {
    if (!token) return;
    const r = await surveysApi.setActionDone(s._id, id, done, token);
    if (r.success && r.data) setActions(r.data);
  };
  return (
    <div className="space-y-4">
      <Alert text={error} />
      {trend && trend.rounds.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {trend.rounds.map((r) => (
            <div key={r.label} className={`${card} px-3 py-2 text-sm`}>
              <p className={muted}>{r.label === 'once' ? 'Round' : r.label}</p>
              {r.hidden ? (
                <p className={muted}>Too few answers to show</p>
              ) : (
                <p>
                  eNPS <StatusPill label={r.enps === null || r.enps === undefined ? 'none' : String(r.enps)} tone={TONE[enpsTone(r.enps)]} /> · {r.responses} of {r.invited} answered
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <span className={muted}>Show by</span>
        <Select value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
          <option value="all">Everyone</option>
          <option value="department">Department</option>
          <option value="team">Team</option>
          <option value="level">Level</option>
        </Select>
        {results && <span className={muted}>Groups under {results.minGroupSize} answers stay hidden.</span>}
      </div>
      {(results?.groups ?? []).length === 0 && <p className={muted}>No answers yet.</p>}
      {(results?.groups ?? []).map((g) => (
        <div key={g.group} className={`${card} space-y-2 p-3`}>
          <p className="font-medium">
            {g.group} {g.responses !== null && <span className={muted}>· {g.responses} answers</span>}
          </p>
          {g.hidden && <p className={muted}>{g.note}</p>}
          {(g.questions ?? []).map((q) => (
            <div key={q.key} className="text-sm">
              <p>{q.text}</p>
              {q.kind === 'enps' && <StatusPill label={`eNPS ${q.enps ?? 'none'}`} tone={TONE[enpsTone(q.enps)]} />}
              {q.kind === 'rating' && <p className={muted}>Average {q.average ?? 'none'} of 5</p>}
              {q.counts && <p className={muted}>{Object.entries(q.counts).map(([k, v]) => `${k}: ${v}`).join(' · ')}</p>}
              {q.texts && (
                <ul className="list-disc pl-5 text-xs">
                  {q.texts.slice(0, 20).map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          {!g.hidden && (g.questions ?? []).some((q) => q.kind === 'text') && <GhostButton onClick={() => summarize(g.group)}>Sum up written answers</GhostButton>}
          {(themes[g.group] ?? []).map((t) => (
            <p key={t.theme} className="text-xs">
              <span className="font-medium">{t.theme}:</span> {t.summary}
            </p>
          ))}
        </div>
      ))}
      <div className={`${card} space-y-2 p-3`}>
        <p className="text-sm font-semibold">Actions agreed</p>
        {actions.length === 0 && <p className={muted}>None yet.</p>}
        {actions.map((a) => (
          <label key={a._id} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={a.done} onChange={(e) => toggle(a._id, e.target.checked)} />
            <span className={a.done ? 'line-through' : ''}>
              {a.group}: {a.text}
            </span>
          </label>
        ))}
        <div className="flex flex-wrap gap-2">
          <TextInput placeholder="Group" value={action.group} onChange={(e) => setAction({ ...action, group: e.target.value })} />
          <TextInput placeholder="What the team will do" value={action.text} onChange={(e) => setAction({ ...action, text: e.target.value })} />
          <GhostButton onClick={addAction}>Add action</GhostButton>
        </div>
      </div>
    </div>
  );
}

export function HrmsSurveys() {
  const { token } = useAuth();
  const [list, setList] = useState<HrSurvey[] | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<HrSurvey | null>(null);
  const { reload } = useLoad(token, async (active) => {
    const r = await surveysApi.list(token!);
    if (!active()) return;
    if (r.success && r.data) setList(r.data);
    else setError(r.message ?? 'Could not load');
  });
  const act = async (s: HrSurvey, what: 'activate' | 'close') => {
    if (!token) return;
    const r = await surveysApi[what](s._id, token);
    if (r.success) reload();
    else setError(r.message ?? 'Could not change the survey');
  };
  return (
    <SectionPage title="Surveys" subtitle="Anonymous pulse and engagement surveys with eNPS. Results show only for groups big enough to keep answers anonymous." toolbar={<PrimaryButton onClick={() => setCreating(true)}>New survey</PrimaryButton>}>
      <Alert text={error} />
      {list && list.length === 0 && <p className={muted}>No surveys yet.</p>}
      <div className="space-y-2">
        {(list ?? []).map((s) => {
          const last = s.rounds?.[0];
          return (
            <div key={s._id} className={`${card} flex flex-wrap items-center justify-between gap-2 p-3`}>
              <div>
                <p className="font-medium">
                  {s.title} <StatusPill label={s.status} tone={s.status === 'active' ? 'green' : s.status === 'closed' ? 'slate' : 'amber'} />
                </p>
                <p className={muted}>
                  {s.kind.replace('_', ' ')} · {s.questions.length} questions{last ? ` · last round ${last.answered} of ${last.invited} answered` : ''}
                </p>
              </div>
              <div className="flex gap-2">
                {s.status === 'draft' && <PrimaryButton onClick={() => act(s, 'activate')}>Start</PrimaryButton>}
                {s.status === 'active' && <GhostButton onClick={() => act(s, 'close')}>Close</GhostButton>}
                <GhostButton onClick={() => setOpen(s)}>Results</GhostButton>
              </div>
            </div>
          );
        })}
      </div>
      {creating && (
        <SurveyEditor
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            reload();
          }}
        />
      )}
      {open && (
        <Modal title={open.title} onClose={() => setOpen(null)} wide>
          <ResultsView s={open} />
        </Modal>
      )}
    </SectionPage>
  );
}
