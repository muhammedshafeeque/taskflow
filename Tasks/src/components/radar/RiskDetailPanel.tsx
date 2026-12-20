import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { coreApi, radarApi, type Risk, type RiskDetail } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, PrimaryButton, TextArea, TextInput } from '../moduleKit';
import { PersonSelect, toPeople, type PersonOption } from '../people';
import { LevelMark } from './RadarChart';
import { dayText, levelOf, ringLabel, trendText } from './radarFormat';

/** One risk: why it scores what it does, how it went over the last weeks, and who looks into it. */
export function RiskDetailPanel({ risk, red, amber, onClose, onChanged }: { risk: Risk; red: number; amber: number; onClose: () => void; onChanged: () => void }) {
  const { token, user } = useAuth();
  const [detail, setDetail] = useState<RiskDetail | null>(null);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const { reload } = useLoad(token ? risk.key : null, async (active) => {
    const r = await radarApi.risk(risk, token!);
    if (!active()) return;
    setDetail(r.data ?? null);
    setError(r.success ? '' : (r.message ?? 'Could not load this risk'));
  });
  const shown = detail?.key === risk.key ? detail : null;
  const trend = trendText(risk.trend);
  return (
    <section aria-label={risk.title} className="space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-[color:var(--text-muted)]">{ringLabel(risk.ring)}</div>
          <h2 className="text-lg font-bold leading-tight">{risk.title}</h2>
          {risk.subtitle && <div className="text-xs text-[color:var(--text-muted)]">{risk.subtitle}</div>}
        </div>
        <button onClick={onClose} aria-label="Back to the list" className="text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]">✕</button>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-1.5 font-semibold"><LevelMark level={risk.level} /> {levelOf(risk.level).label}, {risk.score} of 100</span>
        {trend && <span className={trend.tone}>{trend.icon} {trend.text}</span>}
        <span className="text-[color:var(--text-muted)]">Owner: {risk.owner?.name ?? 'nobody'}</span>
      </div>
      <div>
        <h3 className="mb-1.5 text-sm font-semibold">Why</h3>
        <ul className="space-y-2">
          {risk.reasons.map((r) => (
            <li key={r.signal} className="flex items-baseline justify-between gap-3 text-sm">
              <span>{r.text}<span className="block text-xs text-[color:var(--text-muted)]">{r.label}</span></span>
              <span className="shrink-0 tabular-nums text-[color:var(--text-muted)]">+{r.points}</span>
            </li>
          ))}
        </ul>
      </div>
      {shown && shown.history.length > 1 && <History points={shown.history} red={red} amber={amber} />}
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {risk.link && <Link to={risk.link} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm transition hover:border-[color:var(--accent)]/40">Open record</Link>}
        {!asking && canAny(user, 'taskflow.radar.read', 'taskflow.radar.manage') && <PrimaryButton onClick={() => setAsking(true)}>Assign follow-up</PrimaryButton>}
      </div>
      {asking && <FollowUpForm risk={risk} onCancel={() => setAsking(false)} onDone={() => { setAsking(false); reload(); onChanged(); }} />}
      {shown && shown.followUpList.length > 0 && (
        <div>
          <h3 className="mb-1.5 text-sm font-semibold">Follow-ups</h3>
          <ul className="space-y-2 text-sm">
            {shown.followUpList.map((f) => (
              <li key={f.id}>
                <span className="font-medium">{f.assignee.name}</span>{' '}
                <span className="text-[color:var(--text-muted)]">{f.status === 'done' ? 'is done' : f.dueDate ? `by ${dayText(f.dueDate)}` : 'has it'}, asked by {f.createdBy.name}</span>
                {(f.outcome || f.note) && <span className="block whitespace-pre-wrap text-[color:var(--text-muted)]">{f.outcome || f.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function History({ points, red, amber }: { points: RiskDetail['history']; red: number; amber: number }) {
  const [at, setAt] = useState<number | null>(null);
  const W = 360;
  const H = 72;
  const times = points.map((p) => Date.parse(p.day));
  const span = Math.max(1, times[times.length - 1] - times[0]);
  const x = (i: number) => 4 + ((times[i] - times[0]) / span) * (W - 8);
  const y = (score: number) => H - 4 - (score / 100) * (H - 8);
  const shown = points[at ?? points.length - 1];
  return (
    <div>
      <h3 className="mb-1 flex justify-between text-sm font-semibold">Score over time <span className="font-normal text-[color:var(--text-muted)]">{dayText(shown.day)}: {shown.score}</span></h3>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block w-full"
        role="img"
        aria-label={`Score from ${points[0].score} on ${dayText(points[0].day)} to ${points[points.length - 1].score} now`}
        onMouseLeave={() => setAt(null)}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - box.left) / box.width) * W;
          setAt(points.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0));
        }}
      >
        {[{ v: red, name: 'red' }, { v: amber, name: 'amber' }].map((l) => (
          <g key={l.name}>
            <line x1={0} x2={W} y1={y(l.v)} y2={y(l.v)} stroke="var(--border-subtle)" strokeDasharray="3 3" />
            <text x={2} y={y(l.v) - 3} fontSize={9} fill="var(--text-muted)">{l.name}</text>
          </g>
        ))}
        <polyline points={points.map((p, i) => `${x(i)},${y(p.score)}`).join(' ')} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" />
        <circle cx={x(at ?? points.length - 1)} cy={y(shown.score)} r={4} fill="var(--accent)" stroke="var(--bg-surface)" strokeWidth={2} />
      </svg>
    </div>
  );
}

function FollowUpForm({ risk, onCancel, onDone }: { risk: Risk; onCancel: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [people, setPeople] = useState<PersonOption[]>([]);
  const [assignee, setAssignee] = useState(risk.owner?.id ?? '');
  const [note, setNote] = useState('');
  const [due, setDue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useLoad(token, async (active) => {
    const r = await coreApi.people(token!);
    if (active()) setPeople(toPeople(r.data ?? []));
  });
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!assignee) return setError('Choose who looks into it');
    setBusy(true);
    const r = await radarApi.addFollowUp({ ring: risk.ring, type: risk.type, id: risk.id, assigneeId: assignee, note: note.trim() || undefined, dueDate: due || undefined }, token!);
    setBusy(false);
    if (r.success) onDone();
    else setError(r.message ?? 'Could not assign it');
  };
  return (
    <form onSubmit={send} className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <Field label="Who looks into it">
        <PersonSelect value={assignee} onChange={setAssignee} people={people} aria-label="Who looks into it" />
      </Field>
      <Field label="Due"><TextInput type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
      <Field label="Note"><TextArea rows={2} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></Field>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      <div className="flex gap-2">
        <PrimaryButton type="submit" disabled={busy}>Assign</PrimaryButton>
        <GhostButton type="button" onClick={onCancel}>Cancel</GhostButton>
      </div>
    </form>
  );
}
