import { useMemo, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { hrmsApi, shiftApi } from '../../lib/api';
import type { HrmsEmployee, HrmsRoster, HrmsRosterCell, HrmsShift, HrmsShiftAssignment, HrmsShiftInput, HrmsShiftTeam } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { PersonSelect, toPeople } from '../../components/people';
import { canAny } from '../../utils/moduleAccess';
import {
  SHIFT_COLORS, SHIFT_PERMISSION, WEEKDAYS_SHORT, WEEK_ORDER, addDays, cellText, colorOf, dayHeading, hoursLabel, longDay, minutesBetween, mondayOf,
  rangeLabel, timeRange, todayYmd, weekdayOf, workingDaysLabel,
} from './shiftFormat';

/**
 * Shifts and the roster (AUT-56). HR defines shifts and gives them to people or teams for a date range; the roster
 * shows who works when. A person's own shift beats their team's, which beats the company weekend.
 */

type Tab = 'roster' | 'shifts' | 'assignments';
type ShiftDraft = HrmsShiftInput & { _id?: string };
type AssignDraft = { _id?: string; target: 'person' | 'team'; employeeId: string; teamId: string; shiftId: string; startDate: string; endDate: string; note: string };

const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const blankShift = (): ShiftDraft => ({ name: '', startTime: '09:00', endTime: '17:30', breakMinutes: 30, workingDays: [1, 2, 3, 4, 5], color: '' });
const refName = (v: { name?: string } | string | null | undefined) => (v && typeof v === 'object' ? v.name ?? '' : '');
const refId = (v: { _id: string } | string | null | undefined) => (v && typeof v === 'object' ? v._id : v ?? '');

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function ShiftChip({ shift, index, muted = false }: { shift: HrmsShift | undefined; index: number; muted?: boolean }) {
  const color = colorOf(shift, index);
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${muted ? 'opacity-60' : ''}`} style={{ background: `${color}1f`, color }}>
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} aria-hidden />
      {shift?.name ?? 'Shift'}
    </span>
  );
}

function RosterCellView({ cell, shift, index, onPick }: { cell: HrmsRosterCell; shift: HrmsShift | undefined; index: number; onPick?: () => void }) {
  const text = cellText(cell, shift);
  const body = cell.holiday ? (
    <span className="text-[11px] font-medium text-amber-600">Holiday</span>
  ) : cell.off ? (
    <span className="text-[11px] text-[color:var(--text-muted)]">Off</span>
  ) : (
    <div className="space-y-0.5">
      {shift ? <ShiftChip shift={shift} index={index} muted={Boolean(cell.leave)} /> : <span className="text-[11px] text-[color:var(--text-muted)]">Company hours</span>}
      {shift && <div className="text-[10px] tabular-nums text-[color:var(--text-muted)]">{timeRange(shift)}</div>}
      {cell.leave && <div className="text-[10px] font-medium text-rose-500">{cell.leave.halfDay ? '½ ' : ''}Leave</div>}
    </div>
  );
  const shade = cell.holiday ? 'bg-amber-500/5' : cell.off ? 'bg-[color:var(--bg-subtle,rgba(127,127,127,0.06))]' : '';
  if (!onPick) {
    return (
      <td className={`px-2 py-2 align-top border-l border-[color:var(--border-subtle)] ${shade}`} title={text}>
        {body}
      </td>
    );
  }
  return (
    <td className={`p-0 align-top border-l border-[color:var(--border-subtle)] ${shade}`}>
      <button type="button" onClick={onPick} title={`${text} · click to change`} aria-label={text} className="w-full h-full min-h-[52px] px-2 py-2 text-left hover:bg-[color:var(--accent)]/5">
        {body}
        {cell.source === 'team' && !cell.off && !cell.holiday && <div className="text-[10px] text-[color:var(--text-muted)]">via team</div>}
      </button>
    </td>
  );
}

function RosterView({ canManage, teams, onAssign }: { canManage: boolean; teams: HrmsShiftTeam[]; onAssign: (employeeId: string, date: string) => void }) {
  const { token } = useAuth();
  const [today] = useState(todayYmd);
  const [from, setFrom] = useState(() => mondayOf(todayYmd()));
  const [days, setDays] = useState(7);
  const [teamId, setTeamId] = useState('');
  const [search, setSearch] = useState('');
  const [roster, setRoster] = useState<HrmsRoster | null>(null);
  const [error, setError] = useState('');
  const key = token ? `${from}|${days}|${teamId}|${search}` : null;
  const { loading } = useLoad(key, async (active) => {
    const r = await shiftApi.roster(token!, { from, days, teamId, search: search.trim() });
    if (!active()) return;
    setError(r.success ? '' : (r.message ?? 'Could not load the roster'));
    if (r.success && r.data) setRoster(r.data);
  });
  const shiftIndex = useMemo(() => new Map((roster?.shifts ?? []).map((s, i) => [s._id, i])), [roster]);
  const shiftById = useMemo(() => new Map((roster?.shifts ?? []).map((s) => [s._id, s])), [roster]);
  const working = (cells: HrmsRosterCell[]) => cells.filter((c) => !c.off && !c.holiday && !c.leave).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex items-center gap-1">
          <GhostButton aria-label="Earlier" onClick={() => setFrom(addDays(from, -days))}>
            ←
          </GhostButton>
          <GhostButton onClick={() => setFrom(mondayOf(today))}>This week</GhostButton>
          <GhostButton aria-label="Later" onClick={() => setFrom(addDays(from, days))}>
            →
          </GhostButton>
        </div>
        <div className="text-sm font-semibold px-2 pb-2">{rangeLabel(from, days)}</div>
        <div className="flex-1" />
        <Field label="Show">
          <Select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Days shown">
            <option value={7}>1 week</option>
            <option value={14}>2 weeks</option>
          </Select>
        </Field>
        <Field label="Team">
          <Select value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Team">
            <option value="">Everyone</option>
            {teams.map((t) => (
              <option key={t._id} value={t._id}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Search">
          <TextInput value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name…" aria-label="Search people" />
        </Field>
      </div>
      <ErrorLine text={error} />
      {!roster && loading ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading roster…</p>
      ) : !roster || roster.rows.length === 0 ? (
        <div className={`${card} p-6 text-sm text-[color:var(--text-muted)]`}>No one to show for these filters.</div>
      ) : (
        <div className={`${card} overflow-x-auto ${loading ? 'opacity-70' : ''}`}>
          <table className="w-full text-sm border-collapse">
            <thead>
              <tr className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                <th className="sticky left-0 z-10 bg-[color:var(--bg-surface)] text-left px-3 py-2 font-medium min-w-[180px]">Person</th>
                {roster.dates.map((d) => {
                  const h = dayHeading(d);
                  const isToday = d === today;
                  const weekend = roster.weekendDays.includes(weekdayOf(d));
                  return (
                    <th key={d} className={`px-2 py-2 font-medium text-left min-w-[96px] border-l border-[color:var(--border-subtle)] ${isToday ? 'text-[color:var(--accent)]' : ''} ${weekend ? 'opacity-70' : ''}`}>
                      <div>{h.weekday}</div>
                      <div className="normal-case tracking-normal text-[12px] font-semibold">{h.date}</div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {roster.rows.map((row) => (
                <tr key={row.employeeId} className="border-t border-[color:var(--border-subtle)]">
                  <th scope="row" className="sticky left-0 z-10 bg-[color:var(--bg-surface)] text-left px-3 py-2 font-normal align-top">
                    <div className="font-medium">{row.employee.name}</div>
                    <div className="text-[11px] text-[color:var(--text-muted)]">
                      {[row.employee.department, `${working(row.cells)} working day${working(row.cells) === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
                    </div>
                  </th>
                  {row.cells.map((c) => (
                    <RosterCellView
                      key={c.date}
                      cell={c}
                      shift={c.shiftId ? shiftById.get(c.shiftId) : undefined}
                      index={c.shiftId ? (shiftIndex.get(c.shiftId) ?? 0) : 0}
                      onPick={canManage ? () => onAssign(row.employeeId, c.date) : undefined}
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {roster && roster.shifts.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-[color:var(--text-muted)]">
          {roster.shifts.map((s, i) => (
            <span key={s._id} className="inline-flex items-center gap-1.5">
              <ShiftChip shift={s} index={i} /> {timeRange(s)} · {hoursLabel(s.minutes)} paid · {workingDaysLabel(s.workingDays)}
            </span>
          ))}
          <span>People with no shift work the company week (weekend: {roster.weekendDays.map((d) => WEEKDAYS_SHORT[d]).join(', ') || 'none'}).</span>
        </div>
      )}
    </div>
  );
}

function ShiftModal({ draft, setDraft, error, busy, onSave }: { draft: ShiftDraft; setDraft: (d: ShiftDraft | null) => void; error: string; busy: boolean; onSave: () => void }) {
  const span = minutesBetween(draft.startTime || '00:00', draft.endTime || '00:00');
  const crosses = Boolean(draft.startTime && draft.endTime && draft.endTime < draft.startTime);
  const paid = span - (Number(draft.breakMinutes) || 0);
  const toggle = (d: number) => setDraft({ ...draft, workingDays: draft.workingDays.includes(d) ? draft.workingDays.filter((x) => x !== d) : [...draft.workingDays, d] });
  return (
    <Modal
      title={draft._id ? `Edit ${draft.name || 'shift'}` : 'New shift'}
      onClose={() => setDraft(null)}
      footer={
        <>
          <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSave} disabled={busy}>
            {busy ? 'Saving…' : 'Save shift'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      <Field label="Name">
        <TextInput value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Morning, Night, Weekend support" />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Starts">
          <TextInput type="time" value={draft.startTime} onChange={(e) => setDraft({ ...draft, startTime: e.target.value })} />
        </Field>
        <Field label="Ends">
          <TextInput type="time" value={draft.endTime} onChange={(e) => setDraft({ ...draft, endTime: e.target.value })} />
        </Field>
        <Field label="Break (minutes)">
          <TextInput type="number" min={0} step={5} value={draft.breakMinutes} onChange={(e) => setDraft({ ...draft, breakMinutes: Number(e.target.value) })} />
        </Field>
      </div>
      <p className="text-xs text-[color:var(--text-muted)]">
        {draft.startTime === draft.endTime ? 'Start and end must differ.' : `${hoursLabel(Math.max(0, paid))} paid${crosses ? ' · crosses midnight, counted on the day it starts' : ''}.`}
      </p>
      <Field label="Working days">
        <div className="flex flex-wrap gap-1.5">
          {WEEK_ORDER.map((d) => {
            const on = draft.workingDays.includes(d);
            return (
              <button
                key={d}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(d)}
                className={`rounded-lg border px-2.5 py-1 text-xs ${on ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10 font-semibold' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
              >
                {WEEKDAYS_SHORT[d]}
              </button>
            );
          })}
        </div>
      </Field>
      <Field label="Colour">
        <div className="flex flex-wrap gap-1.5">
          {SHIFT_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Colour ${c}`}
              aria-pressed={draft.color === c}
              onClick={() => setDraft({ ...draft, color: c })}
              className={`h-6 w-6 rounded-full border-2 ${draft.color === c ? 'border-[color:var(--text-primary,#111)]' : 'border-transparent'}`}
              style={{ background: c }}
            />
          ))}
        </div>
      </Field>
    </Modal>
  );
}

function ShiftsView({ shifts, canManage, reload }: { shifts: HrmsShift[]; canManage: boolean; reload: () => void }) {
  const { token } = useAuth();
  const [draft, setDraft] = useState<ShiftDraft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!token || !draft) return;
    setBusy(true);
    const { _id, ...data } = draft;
    const body = { ...data, color: data.color || undefined };
    const r = _id ? await shiftApi.update(_id, body, token) : await shiftApi.create(body, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the shift');
    setDraft(null);
    reload();
  };
  const remove = async (s: HrmsShift) => {
    if (!token || !window.confirm(`Remove ${s.name}? A shift used in past rosters is retired instead, so those days keep their hours.`)) return;
    const r = await shiftApi.remove(s._id, token);
    setError(r.success ? '' : (r.message ?? 'Could not remove the shift'));
    reload();
  };
  const restore = async (s: HrmsShift) => {
    if (!token) return;
    const r = await shiftApi.update(s._id, { active: true }, token);
    setError(r.success ? '' : (r.message ?? 'Could not restore the shift'));
    reload();
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-[color:var(--text-muted)]">Hours, unpaid break and the weekdays each shift is worked. Leave and attendance count each person's own working days.</p>
        {canManage && (
          <PrimaryButton
            onClick={() => {
              setError('');
              setDraft(blankShift());
            }}
          >
            New shift
          </PrimaryButton>
        )}
      </div>
      {!draft && <ErrorLine text={error} />}
      {shifts.length === 0 ? (
        <div className={`${card} p-6 text-sm text-[color:var(--text-muted)]`}>No shifts yet. Everyone works the company week set in HR settings.</div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shifts.map((s, i) => (
            <div key={s._id} className={`${card} p-4 space-y-2 ${s.active ? '' : 'opacity-60'}`} style={{ borderLeft: `4px solid ${colorOf(s, i)}` }}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold">{s.name}</div>
                  <div className="text-sm tabular-nums">{timeRange(s)}</div>
                </div>
                {!s.active && <StatusPill label="retired" tone="slate" />}
              </div>
              <div className="flex flex-wrap gap-1">
                {WEEK_ORDER.map((d) => (
                  <span key={d} className={`rounded px-1.5 py-0.5 text-[10px] ${s.workingDays.includes(d) ? 'bg-[color:var(--accent)]/10 font-semibold' : 'text-[color:var(--text-muted)] line-through'}`}>
                    {WEEKDAYS_SHORT[d]}
                  </span>
                ))}
              </div>
              <div className="text-xs text-[color:var(--text-muted)]">
                {hoursLabel(s.minutes)} paid · {s.breakMinutes} min break{s.crossesMidnight ? ' · overnight' : ''} · {s.assignments ?? 0} assignment{s.assignments === 1 ? '' : 's'}
              </div>
              {canManage && (
                <div className="flex gap-3 pt-1 text-xs">
                  {s.active ? (
                    <>
                      <button
                        type="button"
                        className="text-[color:var(--accent)] hover:underline"
                        onClick={() => {
                          setError('');
                          setDraft({ _id: s._id, name: s.name, startTime: s.startTime, endTime: s.endTime, breakMinutes: s.breakMinutes, workingDays: s.workingDays, color: s.color ?? '' });
                        }}
                      >
                        Edit
                      </button>
                      <button type="button" className="text-rose-500 hover:underline" onClick={() => remove(s)}>
                        Remove
                      </button>
                    </>
                  ) : (
                    <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => restore(s)}>
                      Bring back
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {draft && <ShiftModal draft={draft} setDraft={setDraft} error={error} busy={busy} onSave={save} />}
    </div>
  );
}

function AssignModal({
  draft, setDraft, error, busy, onSave, shifts, teams, employees,
}: {
  draft: AssignDraft;
  setDraft: (d: AssignDraft | null) => void;
  error: string;
  busy: boolean;
  onSave: () => void;
  shifts: HrmsShift[];
  teams: HrmsShiftTeam[];
  employees: HrmsEmployee[];
}) {
  const editing = Boolean(draft._id);
  return (
    <Modal
      title={editing ? 'Change shift assignment' : 'Assign a shift'}
      onClose={() => setDraft(null)}
      footer={
        <>
          <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSave} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {!editing && (
        <div className="flex gap-4 text-sm">
          {(['person', 'team'] as const).map((t) => (
            <label key={t} className="flex items-center gap-1.5">
              <input type="radio" name="target" checked={draft.target === t} onChange={() => setDraft({ ...draft, target: t })} /> {t === 'person' ? 'A person' : 'A whole team'}
            </label>
          ))}
        </div>
      )}
      {draft.target === 'person' ? (
        <Field label="Person">
          <PersonSelect
            value={draft.employeeId}
            onChange={(v) => setDraft({ ...draft, employeeId: v })}
            people={toPeople(employees.filter((e) => e.status !== 'terminated'))}
            placeholder="Search employee…"
            aria-label="Person"
            disabled={editing}
          />
        </Field>
      ) : (
        <Field label="Team">
          <Select value={draft.teamId} onChange={(e) => setDraft({ ...draft, teamId: e.target.value })} disabled={editing} aria-label="Team">
            <option value="">Choose a team…</option>
            {teams.map((t) => (
              <option key={t._id} value={t._id}>
                {t.name} ({t.members})
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="Shift">
        <Select value={draft.shiftId} onChange={(e) => setDraft({ ...draft, shiftId: e.target.value })} aria-label="Shift">
          <option value="">Choose a shift…</option>
          {shifts
            .filter((s) => s.active || s._id === draft.shiftId)
            .map((s) => (
              <option key={s._id} value={s._id}>
                {s.name} · {timeRange(s)} · {workingDaysLabel(s.workingDays)}
              </option>
            ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From">
          <TextInput type="date" value={draft.startDate} onChange={(e) => setDraft({ ...draft, startDate: e.target.value })} />
        </Field>
        <Field label="Until (optional)">
          <TextInput type="date" value={draft.endDate} min={draft.startDate || undefined} onChange={(e) => setDraft({ ...draft, endDate: e.target.value })} />
        </Field>
      </div>
      <Field label="Note">
        <TextInput value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} placeholder="Optional, e.g. covering the night desk" />
      </Field>
      <p className="text-xs text-[color:var(--text-muted)]">
        A person's own shift beats their team's. Where two of the same kind overlap, the one starting later applies. Leave already booked keeps its day count.
      </p>
    </Modal>
  );
}

function AssignmentsView({ list, canManage, onEdit, onNew, reload }: { list: HrmsShiftAssignment[]; canManage: boolean; onEdit: (a: HrmsShiftAssignment) => void; onNew: () => void; reload: () => void }) {
  const { token } = useAuth();
  const [error, setError] = useState('');
  const [today] = useState(todayYmd);
  const [showPast, setShowPast] = useState(false);
  const shown = list.filter((a) => showPast || !a.endDate || a.endDate.slice(0, 10) >= today);
  const remove = async (a: HrmsShiftAssignment) => {
    if (!token || !window.confirm('Remove this shift assignment? Those days go back to the team shift or the company week.')) return;
    const r = await shiftApi.removeAssignment(a._id, token);
    setError(r.success ? '' : (r.message ?? 'Could not remove it'));
    reload();
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
          <input type="checkbox" checked={showPast} onChange={(e) => setShowPast(e.target.checked)} /> Show ended assignments
        </label>
        {canManage && <PrimaryButton onClick={onNew}>Assign shift</PrimaryButton>}
      </div>
      <ErrorLine text={error} />
      {shown.length === 0 ? (
        <div className={`${card} p-6 text-sm text-[color:var(--text-muted)]`}>No shift assignments{showPast ? '' : ' in effect'}.</div>
      ) : (
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Who</th>
                <th className="text-left px-4 py-2.5 font-medium">Shift</th>
                <th className="text-left px-4 py-2.5 font-medium">From</th>
                <th className="text-left px-4 py-2.5 font-medium">Until</th>
                <th className="text-left px-4 py-2.5 font-medium">Note</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => {
                const shift = typeof a.shiftId === 'object' ? a.shiftId : undefined;
                return (
                  <tr key={a._id} className="border-t border-[color:var(--border-subtle)]">
                    <td className="px-4 py-2.5">
                      {a.teamId ? (
                        <>
                          <span className="font-medium">{refName(a.teamId)}</span> <StatusPill label="team" tone="blue" />
                        </>
                      ) : (
                        <span className="font-medium">{refName(a.employeeId) || 'Employee'}</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {shift ? (
                        <span className="inline-flex items-center gap-2">
                          <span className="h-2 w-2 rounded-full" style={{ background: colorOf(shift as HrmsShift) }} aria-hidden />
                          {shift.name} <span className="text-xs text-[color:var(--text-muted)]">{timeRange(shift)}</span>
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">{longDay(a.startDate)}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-[color:var(--text-muted)]">{a.endDate ? longDay(a.endDate) : 'Until changed'}</td>
                    <td className="px-4 py-2.5 text-[color:var(--text-muted)]">{a.note || '—'}</td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap text-xs">
                      {canManage && (
                        <>
                          <button type="button" className="text-[color:var(--accent)] hover:underline mr-3" onClick={() => onEdit(a)}>
                            Edit
                          </button>
                          <button type="button" className="text-rose-500 hover:underline" onClick={() => remove(a)}>
                            Remove
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function HrmsShifts() {
  const { token, user } = useAuth();
  const canManage = canAny(user, SHIFT_PERMISSION);
  const [tab, setTab] = useState<Tab>('roster');
  const [shifts, setShifts] = useState<HrmsShift[]>([]);
  const [teams, setTeams] = useState<HrmsShiftTeam[]>([]);
  const [employees, setEmployees] = useState<HrmsEmployee[]>([]);
  const [assignments, setAssignments] = useState<HrmsShiftAssignment[]>([]);
  const [draft, setDraft] = useState<AssignDraft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [rosterKey, setRosterKey] = useState(0);
  const { reload } = useLoad(token, async (active) => {
    const [s, t, a] = await Promise.all([shiftApi.list(token!, true), shiftApi.teams(token!), shiftApi.assignments(token!)]);
    if (!active()) return;
    if (s.success && s.data) setShifts(s.data);
    if (t.success && t.data) setTeams(t.data);
    if (a.success && a.data) setAssignments(a.data);
  });
  useLoad(token && canManage ? token : null, async (active) => {
    const r = await hrmsApi.listEmployees(token!);
    if (active() && r.success && r.data) setEmployees(r.data);
  });
  const activeShifts = shifts.filter((s) => s.active);
  const openNew = (employeeId = '', date = '') => {
    setError('');
    setDraft({ target: 'person', employeeId, teamId: '', shiftId: activeShifts[0]?._id ?? '', startDate: date, endDate: date, note: '' });
  };
  const openEdit = (a: HrmsShiftAssignment) => {
    setError('');
    setDraft({
      _id: a._id,
      target: a.teamId ? 'team' : 'person',
      employeeId: refId(a.employeeId),
      teamId: refId(a.teamId),
      shiftId: refId(a.shiftId),
      startDate: a.startDate.slice(0, 10),
      endDate: a.endDate ? a.endDate.slice(0, 10) : '',
      note: a.note ?? '',
    });
  };
  const save = async () => {
    if (!token || !draft) return;
    if (!draft.shiftId) return setError('Choose a shift');
    if (!draft.startDate) return setError('Choose the first day');
    setBusy(true);
    const common = { shiftId: draft.shiftId, startDate: draft.startDate, endDate: draft.endDate || null, note: draft.note };
    const r = draft._id
      ? await shiftApi.updateAssignment(draft._id, common, token)
      : await shiftApi.assign({ ...common, ...(draft.target === 'person' ? { employeeId: draft.employeeId } : { teamId: draft.teamId }) }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the assignment');
    setDraft(null);
    reload();
    setRosterKey((k) => k + 1);
  };
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'roster', label: 'Roster' },
    { id: 'shifts', label: `Shifts (${activeShifts.length})` },
    { id: 'assignments', label: 'Assignments' },
  ];
  return (
    <SectionPage title="Shifts & roster" subtitle="Define working shifts, give them to people or teams, and see who works when. Leave, loss of pay, comp-off and attendance hours follow each person's shift.">
      <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === t.id ? 'border-[color:var(--accent)] font-semibold' : 'border-transparent text-[color:var(--text-muted)]'}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'roster' && <RosterView key={rosterKey} canManage={canManage && activeShifts.length > 0} teams={teams} onAssign={openNew} />}
      {tab === 'shifts' && <ShiftsView shifts={shifts} canManage={canManage} reload={reload} />}
      {tab === 'assignments' && <AssignmentsView list={assignments} canManage={canManage && activeShifts.length > 0} onEdit={openEdit} onNew={() => openNew()} reload={reload} />}
      {draft && <AssignModal draft={draft} setDraft={setDraft} error={error} busy={busy} onSave={save} shifts={shifts} teams={teams} employees={employees} />}
    </SectionPage>
  );
}

/** Me: my shift for the next two weeks (AUT-56). */
export function MyShiftCard() {
  const { token } = useAuth();
  const [data, setData] = useState<Awaited<ReturnType<typeof shiftApi.mine>>['data'] | null>(null);
  const [error, setError] = useState('');
  useLoad(token, async (active) => {
    const r = await shiftApi.mine(token!, { days: 14 });
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load your shift');
  });
  if (error) return <p className="text-sm text-[color:var(--text-muted)]">{error}</p>;
  if (!data) return <p className="text-sm text-[color:var(--text-muted)]">Loading your shift…</p>;
  const byId = new Map(data.shifts.map((s) => [s._id, s]));
  const index = new Map(data.shifts.map((s, i) => [s._id, i]));
  const todayCell = data.cells[0];
  const todayShift = todayCell?.shiftId ? byId.get(todayCell.shiftId) : undefined;
  return (
    <div className="space-y-4">
      <div className={`${card} p-5`}>
        <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">Today</div>
        <div className="mt-1 text-lg font-semibold">
          {todayCell ? (todayCell.holiday ? `Holiday: ${todayCell.holiday}` : todayCell.off ? 'Day off' : todayShift ? `${todayShift.name}, ${timeRange(todayShift)}` : 'Company working day') : '—'}
        </div>
        {todayShift && !todayCell.off && (
          <div className="text-xs text-[color:var(--text-muted)]">
            {hoursLabel(todayShift.minutes)} paid · {todayShift.breakMinutes} min break{todayCell.source === 'team' ? ' · from your team' : ''}
          </div>
        )}
      </div>
      <div className={`${card} p-5 space-y-3`}>
        <h2 className="text-sm font-semibold">Next two weeks</h2>
        <div className="grid grid-cols-7 gap-1.5">
          {data.cells.map((c) => {
            const s = c.shiftId ? byId.get(c.shiftId) : undefined;
            const h = dayHeading(c.date);
            return (
              <div key={c.date} title={cellText(c, s)} className={`rounded-lg border border-[color:var(--border-subtle)] p-2 min-h-[72px] ${c.off || c.holiday ? 'opacity-60' : ''}`}>
                <div className="text-[10px] uppercase text-[color:var(--text-muted)]">{h.weekday}</div>
                <div className="text-xs font-semibold">{h.date}</div>
                <div className="mt-1">
                  {c.holiday ? (
                    <span className="text-[11px] text-amber-600">Holiday</span>
                  ) : c.off ? (
                    <span className="text-[11px] text-[color:var(--text-muted)]">Off</span>
                  ) : s ? (
                    <>
                      <ShiftChip shift={s} index={index.get(s._id) ?? 0} muted={Boolean(c.leave)} />
                      <div className="text-[10px] tabular-nums text-[color:var(--text-muted)]">{timeRange(s)}</div>
                    </>
                  ) : (
                    <span className="text-[11px] text-[color:var(--text-muted)]">Working</span>
                  )}
                  {c.leave && <div className="text-[10px] font-medium text-rose-500">On leave</div>}
                </div>
              </div>
            );
          })}
        </div>
        {data.shifts.length === 0 && (
          <p className="text-xs text-[color:var(--text-muted)]">
            You have no shift set, so you work the company week (weekend: {data.weekendDays.map((d) => WEEKDAYS_SHORT[d]).join(', ') || 'none'}).
          </p>
        )}
      </div>
    </div>
  );
}
