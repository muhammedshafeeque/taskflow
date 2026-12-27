import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { punchApi, type DateOrder, type HrmsEmployee, type HrmsPunch, type MyClock, type PunchException, type PunchImportSummary } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { useNow } from '../crm/crmFormat';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { PersonSelect, toPeople } from '../../components/people';
import { FLAG_LABEL, FLAG_TONE, SOURCE_LABEL, clockTime, dayLong, minutesText } from './punchFormat';

/**
 * Clock in/out and biometric attendance (AUT-58). People clock in and out from Me → Attendance; HR sees flagged
 * days (late, early, missing punches), corrects punches with a reason, and imports device or CSV exports.
 */

/** The same limit as the server's punch import (punches.service MAX_BYTES). */
const MAX_PUNCH_FILE_BYTES = 3_000_000;
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

type Where = { lat: number; lng: number; accuracy?: number } | null;

/** The browser's location, or null when the person says no or it isn't available. */
function locate(): Promise<Where> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 60_000 }
    );
  });
}

/** Me → Attendance: clock in and out, with today's punches. */
export function MyClockCard({ onChange }: { onChange?: () => void }) {
  const { token } = useAuth();
  const now = useNow(30_000);
  const [data, setData] = useState<MyClock | null>(null);
  const [withLocation, setWithLocation] = useState(() => localStorage.getItem('atrium.clock.location') === '1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLoad(token, async (active) => {
    const r = await punchApi.myClock(token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? '');
  });
  if (!data) return error ? null : <div className={`${card} p-5 text-sm text-[color:var(--text-muted)]`}>Loading clock…</div>;
  const running = data.clockedIn && data.since ? Math.max(0, Math.floor((now - new Date(data.since).getTime()) / 60_000)) : 0;
  const act = async () => {
    if (!token) return;
    setBusy(true);
    const where = withLocation ? await locate() : null;
    const r = await punchApi.clock(data.clockedIn ? 'out' : 'in', where, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not clock');
    setError('');
    setData(r.data);
    onChange?.();
  };
  return (
    <div className={`${card} p-5 space-y-3`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">Clock</div>
          <div className="text-lg font-semibold">
            {data.clockedIn ? `Clocked in since ${clockTime(data.since, data.timeZone)}` : data.punches.length ? 'Clocked out' : 'Not clocked in today'}
          </div>
          <div className="text-xs text-[color:var(--text-muted)]">
            {minutesText(data.workedMinutes + running)} worked {dayLong(`${data.day}T00:00:00Z`)} · times in {data.timeZone}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1.5">
          <PrimaryButton onClick={act} disabled={busy} className={data.clockedIn ? '!bg-rose-600' : ''}>
            {busy ? 'Saving…' : data.clockedIn ? 'Clock out' : 'Clock in'}
          </PrimaryButton>
          <label className="flex items-center gap-1.5 text-xs text-[color:var(--text-muted)]">
            <input
              type="checkbox"
              checked={withLocation}
              onChange={(e) => {
                setWithLocation(e.target.checked);
                localStorage.setItem('atrium.clock.location', e.target.checked ? '1' : '0');
              }}
            />
            Include my location
          </label>
        </div>
      </div>
      <ErrorLine text={error} />
      {data.punches.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {data.punches.map((p) => (
            <span key={p._id} className="inline-flex items-center gap-1 rounded-md border border-[color:var(--border-subtle)] px-2 py-0.5 text-xs tabular-nums" title={p.location ? 'With location' : undefined}>
              <span className={p.kind === 'out' ? 'text-rose-500' : 'text-emerald-600'}>{p.kind === 'auto' ? '•' : p.kind === 'in' ? 'In' : 'Out'}</span> {p.time}
              {p.location && <span aria-label="with location">📍</span>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

type Edit = { mode: 'add'; employeeId: string; at: string; kind: 'in' | 'out' | 'auto'; reason: string } | { mode: 'move'; punch: HrmsPunch; at: string; kind: 'in' | 'out' | 'auto'; reason: string } | { mode: 'void'; punch: HrmsPunch; reason: string };

/** A punch's wall time as a datetime-local value: its HR day plus the shown time (next day when "+1"). */
function editValue(p: HrmsPunch): string {
  const day = p.day.slice(0, 10);
  const next = /\(\+1\)/.test(p.time);
  const d = next ? new Date(new Date(`${day}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10) : day;
  return `${d}T${p.time.slice(0, 5)}`;
}

function EditModal({ edit, setEdit, employees, busy, error, onSave }: { edit: Edit; setEdit: (e: Edit | null) => void; employees: HrmsEmployee[]; busy: boolean; error: string; onSave: () => void }) {
  const title = edit.mode === 'add' ? 'Add a punch' : edit.mode === 'move' ? 'Correct a punch' : 'Void a punch';
  return (
    <Modal
      title={title}
      onClose={() => setEdit(null)}
      footer={
        <>
          <GhostButton onClick={() => setEdit(null)}>Cancel</GhostButton>
          <PrimaryButton onClick={onSave} disabled={busy}>
            {busy ? 'Saving…' : edit.mode === 'void' ? 'Void punch' : 'Save'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {edit.mode === 'add' && (
        <Field label="Employee">
          <PersonSelect value={edit.employeeId} onChange={(v) => setEdit({ ...edit, employeeId: v })} people={toPeople(employees.filter((e) => e.status !== 'terminated'))} placeholder="Search employee…" aria-label="Employee" />
        </Field>
      )}
      {edit.mode !== 'void' ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Time (workspace time zone)">
            <TextInput type="datetime-local" value={edit.at} onChange={(e) => setEdit({ ...edit, at: e.target.value })} />
          </Field>
          <Field label="In or out">
            <Select value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value as 'in' | 'out' | 'auto' })}>
              <option value="in">Clock in</option>
              <option value="out">Clock out</option>
              <option value="auto">Not set (alternates)</option>
            </Select>
          </Field>
        </div>
      ) : (
        <p className="text-sm">
          {nameOf(edit.punch.employeeId, 'Employee')}, {dayLong(edit.punch.day)} at {edit.punch.time}. Voided punches stay on record but no longer count.
        </p>
      )}
      <Field label="Reason (required)">
        <TextInput value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} placeholder="e.g. Forgot to clock out; device clock was wrong" />
      </Field>
    </Modal>
  );
}

function DayPunches({ row, onEdit, canManage, reloadKey }: { row: PunchException; onEdit: (e: Edit) => void; canManage: boolean; reloadKey: number }) {
  const { token } = useAuth();
  const [list, setList] = useState<HrmsPunch[]>([]);
  const employeeId = typeof row.employeeId === 'object' ? row.employeeId._id : row.employeeId;
  const day = row.date.slice(0, 10);
  useLoad(token ? `${employeeId}|${day}|${reloadKey}` : null, async (active) => {
    const r = await punchApi.list(token!, { employeeId, from: day, to: day, includeVoided: 'true' });
    if (active() && r.success && r.data) setList(r.data.sort((a, b) => +new Date(a.at) - +new Date(b.at)));
  });
  return (
    <div className="flex flex-wrap gap-1.5 py-1">
      {list.map((p) => (
        <span key={p._id} className={`inline-flex items-center gap-1.5 rounded-md border border-[color:var(--border-subtle)] px-2 py-0.5 text-xs tabular-nums ${p.voidedAt ? 'line-through opacity-50' : ''}`} title={[p.voidReason, ...(p.corrections ?? []).map((c) => `Moved: ${c.reason}`), p.reason].filter(Boolean).join(' · ')}>
          <span className={p.kind === 'out' ? 'text-rose-500' : p.kind === 'in' ? 'text-emerald-600' : ''}>{p.kind === 'auto' ? '•' : p.kind}</span>
          {p.time}
          <span className="text-[10px] text-[color:var(--text-muted)]">{SOURCE_LABEL[p.source]}{p.corrections?.length ? ' · corrected' : ''}</span>
          {canManage && !p.voidedAt && (
            <>
              <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => onEdit({ mode: 'move', punch: p, at: editValue(p), kind: p.kind, reason: '' })}>
                edit
              </button>
              <button type="button" className="text-rose-500 hover:underline" onClick={() => onEdit({ mode: 'void', punch: p, reason: '' })}>
                void
              </button>
            </>
          )}
        </span>
      ))}
    </div>
  );
}

/** HR → Attendance → Clock & punches: days to look at, corrections, and the device import. */
export function HrPunches({ employees, canManage }: { employees: HrmsEmployee[]; canManage: boolean }) {
  const { token } = useAuth();
  const [range, setRange] = useState(() => {
    const to = new Date().toLocaleDateString('en-CA');
    return { from: new Date(Date.now() - 13 * 86_400_000).toLocaleDateString('en-CA'), to };
  });
  const [flag, setFlag] = useState('');
  const [rows, setRows] = useState<PunchException[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [importing, setImporting] = useState(false);
  const { reload, loading } = useLoad(token ? `${range.from}|${range.to}|${flag}` : null, async (active) => {
    const r = await punchApi.exceptions(token!, { ...range, flag });
    if (active() && r.success && r.data) setRows(r.data);
  });
  const save = async () => {
    if (!token || !edit) return;
    if (!edit.reason.trim()) return setError('Give a reason');
    setBusy(true);
    const r =
      edit.mode === 'add'
        ? edit.employeeId
          ? await punchApi.add({ employeeId: edit.employeeId, at: edit.at, kind: edit.kind, reason: edit.reason }, token)
          : { success: false, message: 'Choose an employee' }
        : edit.mode === 'move'
          ? await punchApi.correct(edit.punch._id, { at: edit.at, kind: edit.kind, reason: edit.reason }, token)
          : await punchApi.void(edit.punch._id, edit.reason, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setEdit(null);
    setTick((t) => t + 1);
    reload();
  };
  return (
    <section className="space-y-3" aria-label="Clock and punches">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Days to look at</h2>
          <p className="text-xs text-[color:var(--text-muted)]">Late arrivals, early leaving and missing punches, against each person’s shift or the default workday in HR settings.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="From">
            <TextInput type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
          </Field>
          <Field label="To">
            <TextInput type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
          </Field>
          <Field label="Flag">
            <Select value={flag} onChange={(e) => setFlag(e.target.value)}>
              <option value="">Any</option>
              {Object.entries(FLAG_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          </Field>
          {canManage && (
            <>
              <GhostButton
                onClick={() => {
                  setError('');
                  setEdit({ mode: 'add', employeeId: '', at: '', kind: 'in', reason: '' });
                }}
              >
                + Add punch
              </GhostButton>
              <PrimaryButton onClick={() => setImporting(true)}>Import punches</PrimaryButton>
            </>
          )}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className={`${card} p-6 text-sm text-[color:var(--text-muted)]`}>{loading ? 'Loading…' : 'Nothing flagged for these dates.'}</div>
      ) : (
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Employee</th>
                <th className="text-left px-4 py-2.5 font-medium">Day</th>
                <th className="text-left px-4 py-2.5 font-medium">In</th>
                <th className="text-left px-4 py-2.5 font-medium">Out</th>
                <th className="text-right px-4 py-2.5 font-medium">Worked</th>
                <th className="text-left px-4 py-2.5 font-medium">Flags</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a._id} className="border-t border-[color:var(--border-subtle)] align-top">
                  <td className="px-4 py-2.5">{nameOf(a.employeeId, 'Employee')}</td>
                  <td className="px-4 py-2.5 whitespace-nowrap">{dayLong(a.date)}</td>
                  <td className="px-4 py-2.5 tabular-nums">{a.firstInText ?? '—'}</td>
                  <td className="px-4 py-2.5 tabular-nums">{a.lastOutText ?? '—'}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{minutesText(a.workedMinutes)}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex flex-wrap gap-1">
                      {(a.punchFlags ?? []).map((f) => (
                        <StatusPill key={f} label={`${FLAG_LABEL[f]}${f === 'late' && a.lateMinutes ? ` ${a.lateMinutes}m` : f === 'early' && a.earlyMinutes ? ` ${a.earlyMinutes}m` : ''}`} tone={FLAG_TONE[f]} />
                      ))}
                    </div>
                    {open === a._id && <DayPunches row={a} onEdit={(e) => (setError(''), setEdit(e))} canManage={canManage} reloadKey={tick} />}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setOpen(open === a._id ? null : a._id)}>
                      {open === a._id ? 'Hide punches' : 'Punches'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <EditModal edit={edit} setEdit={setEdit} employees={employees} busy={busy} error={error} onSave={save} />}
      {importing && (
        <ImportModal
          onClose={() => setImporting(false)}
          onDone={() => {
            setTick((t) => t + 1);
            reload();
          }}
        />
      )}
    </section>
  );
}

/** Upload a device or CSV export, check the preview, then import. */
function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [order, setOrder] = useState<DateOrder>('DMY');
  const [preview, setPreview] = useState<PunchImportSummary | null>(null);
  const [result, setResult] = useState<PunchImportSummary | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const check = async (text: string, o: DateOrder) => {
    if (!token) return;
    setBusy(true);
    const r = await punchApi.preview(text, o, token);
    setBusy(false);
    setPreview(r.success ? (r.data ?? null) : null);
    setError(r.success ? '' : (r.message ?? 'Could not read the file'));
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    // The server takes files up to 3 MB (AUT-229); say so here instead of sending a file it will refuse.
    if (f.size > MAX_PUNCH_FILE_BYTES) {
      setFile(null);
      setPreview(null);
      setResult(null);
      return setError('The file is too large (3 MB at most). Split it into smaller files, for example one per fortnight.');
    }
    const text = await f.text();
    setFile({ name: f.name, text });
    setResult(null);
    void check(text, order);
  };
  const run = async () => {
    if (!token || !file) return;
    setBusy(true);
    const r = await punchApi.import(file.text, order, file.name, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Import failed');
    setResult(r.data);
    onDone();
  };
  const p = result ?? preview;
  return (
    <Modal
      title="Import punches"
      wide
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>{result ? 'Close' : 'Cancel'}</GhostButton>
          {!result && (
            <PrimaryButton onClick={run} disabled={busy || !preview || preview.toImport === 0}>
              {busy ? 'Working…' : preview ? `Import ${preview.toImport} punch${preview.toImport === 1 ? '' : 'es'}` : 'Import'}
            </PrimaryButton>
          )}
        </>
      }
    >
      <p className="text-xs text-[color:var(--text-muted)]">
        A CSV or device log with the employee code and the time of each punch: a header such as <code>Employee Code, Timestamp, Direction</code>, or no header
        with the code first and the time second. Times without a zone are read in the workspace time zone. Importing the same file again adds nothing.
      </p>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <Field label="File">
          <input type="file" accept=".csv,.txt,.dat,.tsv,text/csv,text/plain" onChange={(e) => void pick(e.target.files?.[0])} className="text-sm" />
        </Field>
        <Field label="Dates like 02/11/2026 are">
          <Select
            value={order}
            onChange={(e) => {
              const o = e.target.value as DateOrder;
              setOrder(o);
              if (file) void check(file.text, o);
            }}
          >
            <option value="DMY">Day / month / year</option>
            <option value="MDY">Month / day / year</option>
            <option value="YMD">Year / month / day</option>
          </Select>
        </Field>
      </div>
      <ErrorLine text={error} />
      {p && (
        <div className="space-y-3">
          {result && (
            <p role="status" className="text-sm text-emerald-600">
              Imported {result.created} punch{result.created === 1 ? '' : 'es'}. Attendance for those days has been updated.
            </p>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
            {[
              [result ? 'Imported' : 'To import', result ? result.created : p.toImport],
              ['Already imported', p.alreadyImported],
              ['Unmatched', p.unmatchedCount],
              ['Unreadable', p.invalidCount],
            ].map(([label, n]) => (
              <div key={String(label)} className="rounded-lg border border-[color:var(--border-subtle)] p-2">
                <div className="text-lg font-semibold tabular-nums">{n}</div>
                <div className="text-[11px] text-[color:var(--text-muted)]">{label}</div>
              </div>
            ))}
          </div>
          {p.employees.length > 0 && (
            <p className="text-xs text-[color:var(--text-muted)]">
              {p.employees.map((e) => `${e.name} (${e.punches})`).join(', ')} · {p.from ? new Date(p.from).toLocaleString() : ''} to {p.to ? new Date(p.to).toLocaleString() : ''}
            </p>
          )}
          {[...p.unmatched.map((u) => ({ ...u, value: '' })), ...p.invalid].length > 0 && (
            <div className="max-h-48 overflow-auto rounded-lg border border-[color:var(--border-subtle)]">
              <table className="w-full text-xs">
                <thead className="text-[10px] uppercase text-[color:var(--text-muted)]">
                  <tr>
                    <th className="text-left px-3 py-1.5">Row</th>
                    <th className="text-left px-3 py-1.5">Code</th>
                    <th className="text-left px-3 py-1.5">Problem</th>
                  </tr>
                </thead>
                <tbody>
                  {[...p.unmatched, ...p.invalid]
                    .sort((a, b) => a.row - b.row)
                    .map((x) => (
                      <tr key={`${x.row}-${x.reason}`} className="border-t border-[color:var(--border-subtle)]">
                        <td className="px-3 py-1.5 tabular-nums">{x.row}</td>
                        <td className="px-3 py-1.5">{x.code ?? '—'}</td>
                        <td className="px-3 py-1.5">
                          {x.reason}
                          {'value' in x && x.value ? <span className="text-[color:var(--text-muted)]"> ({String(x.value)})</span> : null}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
