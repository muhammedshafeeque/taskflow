import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { FiAlertCircle, FiCalendar, FiCheck, FiChevronLeft, FiChevronRight, FiGithub, FiZap } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { timesheetDraftApi, type TimesheetDraftDay, type TimesheetDraftEntry, type TimesheetWeekDraft } from '../../lib/api';
import { todayIsoDate } from '../../lib/dateFormat';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { dayName, dayTotals, edited, hm, moveWeek, overEstimate, toAccept, type Edits, type EntryEdit } from './draftMath';

const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const input = 'rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-xs text-[color:var(--text-primary)]';
const muted = 'text-[color:var(--text-muted)]';

/** The week as Atrium thinks it went (AUT-109). Nothing is logged until the person presses a button here. */
export default function TimesheetDraft({ onChanged }: { onChanged: () => void }) {
  const { token, user } = useAuth();
  const [params, setParams] = useSearchParams();
  const asked = params.get('week');
  const week = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : todayIsoDate();
  const [draft, setDraft] = useState<TimesheetWeekDraft | null>(null);
  const [edits, setEdits] = useState<Edits>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const canSubmit = canAny(user, 'taskflow.timesheet.submit');

  const { loading, reload } = useLoad(token ? `${token}|${week}` : null, async (active) => {
    const r = await timesheetDraftApi.week(week, token!);
    if (!active()) return;
    if (r.success && r.data) {
      setDraft(r.data);
      setError('');
    } else {
      setDraft(null);
      setError(r.message ?? 'The draft could not be loaded');
    }
  });

  const go = (to: string) => {
    setEdits({});
    setProblems({});
    setMessage('');
    const next = new URLSearchParams(params);
    next.set('week', to);
    setParams(next, { replace: true });
  };
  const change = (key: string, edit: EntryEdit) => setEdits((all) => ({ ...all, [key]: { ...all[key], ...edit } }));

  const accept = draft ? toAccept(draft, edits) : [];
  const toLog = accept.reduce((sum, e) => sum + e.minutes, 0);
  const logged = draft?.days.reduce((sum, d) => sum + d.logged, 0) ?? 0;
  const locked = draft?.status === 'submitted' || draft?.status === 'approved';
  const over = draft ? overEstimate(draft, edits) : new Set<string>();
  const toCome = draft?.days.filter((d) => d.state === 'future').length ?? 0;

  const log = async (submit: boolean) => {
    if (!token || !draft || busy) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const failed: Record<string, string> = {};
      let done = 0;
      if (accept.length) {
        const r = await timesheetDraftApi.accept(draft.weekStart, accept, token);
        if (!r.success || !r.data) {
          setError(r.message ?? 'Nothing was logged');
          return;
        }
        done = r.data.logged;
        for (const x of r.data.results) if (!x.ok) failed[x.key] = x.message ?? 'Could not be logged';
      }
      setProblems(failed);
      const problemsLeft = Object.keys(failed).length;
      const part = done ? `${done} ${done === 1 ? 'entry' : 'entries'} logged.` : '';
      if (problemsLeft) setError(`${problemsLeft} could not be logged: see the notes below.${submit ? ' The week was not submitted.' : ''}`);
      if (submit && !problemsLeft) {
        const s = await timesheetDraftApi.submit(draft.weekStart, token);
        if (s.success) setMessage(`${part} Week submitted for approval.`.trim());
        else {
          setMessage(part);
          setError(s.message ?? 'The week could not be submitted');
        }
      } else setMessage(part);
      reload();
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} overflow-hidden`} aria-label="Week draft">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 place-items-center rounded-lg bg-[color:var(--accent)]/15 text-[color:var(--accent)]">
            <FiZap />
          </span>
          <div>
            <h2 className="text-sm font-semibold">Your week, drafted</h2>
            <p className={`text-xs ${muted}`}>From your issues, commits, tickets, meetings and planned projects. Nothing is logged until you say so.</p>
          </div>
        </div>
        <div className="flex items-center gap-1 text-xs">
          <button type="button" aria-label="Previous week" onClick={() => go(moveWeek(draft?.weekStart ?? week, -1))} className="rounded-md p-1.5 hover:bg-[color:var(--bg-surface)]">
            <FiChevronLeft />
          </button>
          <span className="min-w-[9rem] text-center font-medium">{draft ? `${dayName(draft.weekStart, 'short')} – ${dayName(draft.days[6].date, 'short')}` : '…'}</span>
          <button type="button" aria-label="Next week" disabled={!draft || toCome > 0} onClick={() => go(moveWeek(draft?.weekStart ?? week, 1))} className="rounded-md p-1.5 hover:bg-[color:var(--bg-surface)] disabled:opacity-30">
            <FiChevronRight />
          </button>
        </div>
      </header>

      {message && <p role="status" className="px-4 pt-3 text-xs font-medium text-emerald-600">{message}</p>}
      {error && <p role="alert" className="px-4 pt-3 text-xs text-rose-500">{error}</p>}
      {loading && !draft && <p className={`p-4 text-xs ${muted}`}>Reading your week…</p>}

      {draft && locked && <p className={`p-4 text-sm ${muted}`}>This week is {draft.status === 'approved' ? 'approved' : 'waiting for approval'}: {hm(logged)} logged.</p>}
      {draft && !locked && (
        <>
          <div className="divide-y divide-[color:var(--border-subtle)]">
            {draft.days
              .filter((d) => d.state !== 'future' && (d.state === 'work' || d.logged > 0 || d.notes.length > 0 || !d.offReason?.startsWith('Day off')))
              .map((d) => (
                <Day key={d.date} day={d} edits={edits} problems={problems} over={over} token={token!} onChange={change} />
              ))}
          </div>
          <footer className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 border-t border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-4 py-3">
            <div className="space-y-1 text-xs">
              <p>
                <b>{hm(logged)}</b> logged · <b>{hm(toLog)}</b> ticked
              </p>
              {toCome > 0 && canSubmit && <p className={muted}>The week isn't over. Once you submit it, it can't be changed unless it is returned.</p>}
              {draft.usesGithub && <GithubName name={draft.githubName} token={token!} onSaved={reload} />}
            </div>
            <div className="flex gap-2">
              <button type="button" disabled={busy || !accept.length} onClick={() => void log(false)} className="rounded-md border border-[color:var(--border-subtle)] px-3 py-1.5 text-xs disabled:opacity-50">
                {busy ? 'Working…' : `Log ${hm(toLog)}`}
              </button>
              {canSubmit && (
                <button type="button" disabled={busy || (!accept.length && !logged)} onClick={() => void log(true)} className="btn-primary inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs disabled:opacity-50">
                  <FiCheck /> {accept.length ? 'Log and submit week' : 'Submit week'}
                </button>
              )}
            </div>
          </footer>
        </>
      )}
    </section>
  );
}

function Day({ day, edits, problems, over, token, onChange }: { day: TimesheetDraftDay; edits: Edits; problems: Record<string, string>; over: Set<string>; token: string; onChange: (key: string, e: EntryEdit) => void }) {
  const { ticked, gap, over: extra } = dayTotals(day, edits);
  const whole = Math.max(day.target, day.logged + ticked, 1);
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <h3 className="text-sm font-semibold">{dayName(day.date)}</h3>
        <span className={`tabular-nums ${muted}`}>
          {day.state === 'off' ? day.offReason : `${hm(day.logged + ticked)} of ${hm(day.target)}`}
          {day.state === 'off' && day.logged > 0 && ` · ${hm(day.logged)} logged`}
        </span>
      </div>
      {day.state === 'work' && (
        <div className="flex h-2 overflow-hidden rounded-full bg-[color:var(--bg-elevated)]" aria-hidden>
          <span className="bg-emerald-500" style={{ width: `${(day.logged / whole) * 100}%` }} />
          <span className="bg-[color:var(--accent)] transition-[width]" style={{ width: `${(ticked / whole) * 100}%` }} />
        </div>
      )}
      {gap > 0 && (
        <p className="flex items-center gap-1.5 text-xs text-amber-600">
          <FiAlertCircle className="shrink-0" />
          {hm(gap)} unaccounted{day.quiet ? `: nothing found in the ${day.quiet}` : ''}
        </p>
      )}
      {extra > 0 && day.state === 'work' && <p className={`text-xs ${muted}`}>{hm(extra)} more than your working day</p>}
      {day.notes.map((n) => (
        <p key={n} className={`text-xs ${muted}`}>{n}</p>
      ))}
      {day.entries.length > 0 && (
        <ul className="space-y-2">
          {day.entries.map((e) => (
            <Entry key={e.key} entry={e} edit={edits[e.key]} day={day} problem={problems[e.key]} over={over} token={token} onChange={(x) => onChange(e.key, x)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Entry({ entry, edit, day, problem, over, token, onChange }: { entry: TimesheetDraftEntry; edit?: EntryEdit; day: TimesheetDraftDay; problem?: string; over: Set<string>; token: string; onChange: (e: EntryEdit) => void }) {
  const e = edited(entry, edit);
  const [picking, setPicking] = useState(false);
  const name = e.issue ? e.issue.key : entry.description || entry.projectName || 'this time';
  const needsReason = e.on && !!e.issue && over.has(e.issue.id);
  return (
    <li className={`rounded-lg border p-3 ${e.on ? 'border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5' : 'border-[color:var(--border-subtle)]'}`}>
      <div className="flex flex-wrap items-center gap-3">
        <input type="checkbox" aria-label={`Log ${name}`} checked={e.on} disabled={!e.issue} onChange={(x) => onChange({ on: x.target.checked })} />
        <div className="min-w-[12rem] flex-1">
          <p className="truncate text-sm">
            {e.source === 'meeting' && <FiCalendar className={`mr-1 inline ${muted}`} />}
            {e.issue ? (
              <>
                <Link to={`/projects/${e.issue.projectId}/issues/${encodeURIComponent(e.issue.key)}`} className="font-mono text-xs font-medium text-[color:var(--accent)] hover:underline">
                  {e.issue.key}
                </Link>{' '}
                {e.issue.title}
              </>
            ) : (
              <span className="font-medium">{entry.description || entry.projectName}</span>
            )}
          </p>
          <p className={`mt-0.5 text-[11px] ${muted}`}>{e.reasons.join(' · ')}</p>
        </div>
        <input
          type="range"
          aria-label={`Time for ${name}`}
          aria-valuetext={hm(e.minutes)}
          min={5}
          max={Math.max(day.target, entry.minutes, 480)}
          step={5}
          value={e.minutes}
          onChange={(x) => onChange({ minutes: Number(x.target.value), ...(e.issue ? { on: true } : {}) })}
          className="w-40 accent-[color:var(--accent)]"
        />
        <span className="w-14 text-right text-sm font-semibold tabular-nums">{hm(e.minutes)}</span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3 pl-7 text-xs">
        {!e.issue && !picking && <span className="text-amber-600">Choose the issue this belongs to</span>}
        <button type="button" onClick={() => setPicking(!picking)} className="text-[color:var(--accent)] hover:underline">
          {picking ? 'Close' : e.issue ? 'Change issue' : 'Choose issue'}
        </button>
        {e.on && (
          <>
            <input aria-label={`Remark for ${name}`} value={e.description} maxLength={2000} placeholder="Remark" onChange={(x) => onChange({ description: x.target.value })} className={`${input} min-w-[12rem] flex-1`} />
            <label className={`flex items-center gap-1 ${muted}`}>
              <input type="checkbox" checked={e.billable} onChange={(x) => onChange({ billable: x.target.checked })} /> Billable
            </label>
          </>
        )}
      </div>
      {picking && (
        <IssueSearch
          token={token}
          projectId={entry.projectId}
          onPick={(i) => {
            onChange({ issue: { id: i.id, key: i.key, title: i.title, projectId: i.projectId }, lane: i.lane, on: true });
            setPicking(false);
          }}
        />
      )}
      {needsReason && (
        <div className="mt-2 pl-7">
          <input aria-label={`Overrun reason for ${name}`} value={e.overrunReason} maxLength={2000} placeholder="More than the approved estimate: why?" onChange={(x) => onChange({ overrunReason: x.target.value })} className={`${input} w-full border-amber-500/60`} />
        </div>
      )}
      {problem && <p className="mt-2 pl-7 text-xs text-rose-500">{problem}</p>}
    </li>
  );
}

type Found = NonNullable<Awaited<ReturnType<typeof timesheetDraftApi.issues>>['data']>[number];

function IssueSearch({ token, projectId, onPick }: { token: string; projectId: string | null; onPick: (i: Found) => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Found[] | null>(null);
  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(() => {
      timesheetDraftApi.issues(q, projectId, token).then((r) => {
        if (alive) setRows(r.data ?? []);
      });
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, projectId, token]);
  return (
    <div className="mt-2 space-y-1 pl-7">
      <input autoFocus aria-label="Find an issue" value={q} onChange={(x) => setQ(x.target.value)} placeholder="Search by key or title" className={`${input} w-full`} />
      <ul className="max-h-44 overflow-auto">
        {rows?.map((i) => (
          <li key={i.id}>
            <button type="button" onClick={() => onPick(i)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-[color:var(--bg-elevated)]">
              <span className="shrink-0 font-mono text-[color:var(--accent)]">{i.key}</span>
              <span className="min-w-0 flex-1 truncate">{i.title}</span>
              <span className={`shrink-0 ${muted}`}>{i.projectName}</span>
            </button>
          </li>
        ))}
        {rows?.length === 0 && <li className={`px-2 py-1.5 text-xs ${muted}`}>{q ? 'No issue found where you can log time' : 'No issues assigned to you here. Type to search.'}</li>}
      </ul>
    </div>
  );
}

function GithubName({ name, token, onSaved }: { name: string; token: string; onSaved: () => void }) {
  const [value, setValue] = useState(name);
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-1 text-[color:var(--accent)] hover:underline">
        <FiGithub /> {name ? `Commits by ${name}` : 'Add your GitHub name to include commits'}
      </button>
    );
  return (
    <form
      className="flex gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void timesheetDraftApi.setGithubName(value, token).then((r) => {
          if (!r.success) return;
          setOpen(false);
          onSaved();
        });
      }}
    >
      <input autoFocus aria-label="GitHub name" value={value} onChange={(e) => setValue(e.target.value)} placeholder="GitHub user name" className={input} />
      <button type="submit" className="rounded-md border border-[color:var(--border-subtle)] px-2">Save</button>
    </form>
  );
}
