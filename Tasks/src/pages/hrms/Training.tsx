import { useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { trainingApi, type MyTraining, type Training, type TrainingAudienceOptions, type TrainingCompletion, type TrainingGaps, type TrainingInput, type TrainingPersonRow } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { PersonMultiSelect, PersonSelect, toPeople } from '../../components/people';
import { TRAINING_STATUS_LABEL, TRAINING_STATUS_TONE, audienceText, statusDateText, validityText } from './trainingFormat';

/** Training records (AUT-64): HR's trainings and who is missing them, and the employee's own on Me. */

const muted = 'text-xs text-[color:var(--text-muted)]';
const link = 'text-[color:var(--accent)] hover:underline';
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const today = () => new Date().toLocaleDateString('en-CA');

/** Pick several from a short list (teams, levels, departments). */
function Chips({ options, values, onChange }: { options: Array<{ id: string; label: string }>; values: string[]; onChange: (v: string[]) => void }) {
  if (!options.length) return <p className={muted}>None set up yet.</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = values.includes(o.id);
        return (
          <button
            key={o.id}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? values.filter((v) => v !== o.id) : [...values, o.id])}
            className={`rounded-full border px-2.5 py-1 text-xs ${on ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10 font-medium' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function TrainingFormModal({ training, options, onDone, onClose }: { training: Training | null; options: TrainingAudienceOptions; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [f, setF] = useState<TrainingInput>(
    () =>
      training ?? { title: '', provider: '', link: '', description: '', mandatory: true, validMonths: 12, dueDays: 30, certificateRequired: false, everyone: false, teamIds: [], levels: [], departments: [], employeeIds: [], active: true }
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof TrainingInput>(k: K, v: TrainingInput[K]) => setF({ ...f, [k]: v });
  const save = async () => {
    if (!token) return;
    setBusy(true);
    const r = training ? await trainingApi.update(training._id, f, token) : await trainingApi.create(f, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone(training ? 'Training saved.' : 'Training added; the people it covers are told.');
  };
  return (
    <Modal
      title={training ? `Edit ${training.title}` : 'New training'}
      onClose={onClose}
      wide
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Course">
          <TextInput value={f.title} onChange={(e) => set('title', e.target.value)} placeholder="e.g. Data protection basics" />
        </Field>
        <Field label="Provider">
          <TextInput value={f.provider ?? ''} onChange={(e) => set('provider', e.target.value)} placeholder="e.g. In-house, Coursera" />
        </Field>
      </div>
      <Field label="Link (optional)">
        <TextInput value={f.link ?? ''} onChange={(e) => set('link', e.target.value)} placeholder="https://…" />
      </Field>
      <Field label="What it covers (optional)">
        <TextArea rows={2} value={f.description ?? ''} onChange={(e) => set('description', e.target.value)} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Valid for (months, 0 = never expires)">
          <TextInput type="number" min={0} value={f.validMonths ?? 0} onChange={(e) => set('validMonths', Number(e.target.value))} />
        </Field>
        <Field label="Days to complete">
          <TextInput type="number" min={0} value={f.dueDays ?? 30} onChange={(e) => set('dueDays', Number(e.target.value))} />
        </Field>
        <div className="space-y-1.5 pt-5 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={Boolean(f.mandatory)} onChange={(e) => set('mandatory', e.target.checked)} /> Mandatory
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={Boolean(f.certificateRequired)} onChange={(e) => set('certificateRequired', e.target.checked)} /> Needs a certificate
          </label>
        </div>
      </div>
      <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-3">
        <p className="text-sm font-semibold">Who takes it</p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={Boolean(f.everyone)} onChange={(e) => set('everyone', e.target.checked)} /> Everyone
        </label>
        {!f.everyone && (
          <>
            <Field label="Departments">
              <Chips options={options.departments.map((d) => ({ id: d, label: d }))} values={f.departments ?? []} onChange={(v) => set('departments', v)} />
            </Field>
            <Field label="Levels">
              <Chips options={options.levels.map((l) => ({ id: l, label: l }))} values={f.levels ?? []} onChange={(v) => set('levels', v)} />
            </Field>
            <Field label="Teams">
              <Chips options={options.teams.map((t) => ({ id: t._id, label: t.name }))} values={f.teamIds ?? []} onChange={(v) => set('teamIds', v)} />
            </Field>
            <Field label="People">
              <PersonMultiSelect values={f.employeeIds ?? []} onChange={(v) => set('employeeIds', v)} people={toPeople(options.employees)} placeholder="Add people…" aria-label="People" />
            </Field>
          </>
        )}
        <p className={muted}>People who join one of these later get it too; they are told and have the days to complete it from then.</p>
      </div>
      {training && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.active !== false} onChange={(e) => set('active', e.target.checked)} /> In use (untick to retire it; records are kept)
        </label>
      )}
    </Modal>
  );
}

/** HR records a completion for someone (a classroom session, a certificate sent by email). */
function RecordCompletionModal({ training, people, onDone, onClose }: { training: Training; people: TrainingPersonRow[]; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [employeeId, setEmployeeId] = useState('');
  const [completedOn, setCompletedOn] = useState(today);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (!token) return;
    if (!employeeId) return setError('Choose who completed it');
    setBusy(true);
    const r = await trainingApi.record(training._id, { employeeId, completedOn }, file, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone('Completion recorded.');
  };
  return (
    <Modal
      title={`Record completion · ${training.title}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Saving…' : 'Record'}
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <Field label="Who">
        <PersonSelect value={employeeId} onChange={(v) => setEmployeeId(v ?? '')} people={toPeople(people.map((p) => p.employee))} placeholder="Choose a person…" aria-label="Who" />
      </Field>
      <Field label="Completed on">
        <TextInput type="date" max={today()} value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} />
      </Field>
      <Field label={training.certificateRequired ? 'Certificate' : 'Certificate (optional)'}>
        <input type="file" className="text-xs" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
    </Modal>
  );
}

function RemoveCompletionModal({ row, onDone, onClose }: { row: TrainingPersonRow; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const save = async () => {
    if (!token || !row.completion) return;
    if (!reason.trim()) return setError('Say why, so they know what to do');
    const r = await trainingApi.remove(row.completion._id, reason, token);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone(`${row.employee.name}'s completion was taken back.`);
  };
  return (
    <Modal
      title={`Take back ${row.employee.name}'s completion`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} className="!bg-rose-600">
            Take back
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <Field label="Why (they are told)">
        <TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. The certificate is for another course" />
      </Field>
    </Modal>
  );
}

function StatusCell({ status, date }: { status: TrainingPersonRow['status']; date: string | null }) {
  return (
    <>
      <StatusPill label={TRAINING_STATUS_LABEL[status]} tone={TRAINING_STATUS_TONE[status]} />
      <p className="mt-0.5 text-[11px] text-[color:var(--text-muted)]">{statusDateText(status, date)}</p>
    </>
  );
}

/** One training: everyone it covers and where they stand. */
function TrainingPeopleModal({ trainingId, onClose }: { trainingId: string; onClose: () => void }) {
  const { token } = useAuth();
  const [data, setData] = useState<{ training: Training; people: TrainingPersonRow[]; canManage: boolean } | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [recording, setRecording] = useState(false);
  const [removing, setRemoving] = useState<TrainingPersonRow | null>(null);
  const { reload } = useLoad(token ? `${token}:${trainingId}` : null, async (active) => {
    const r = await trainingApi.get(trainingId, token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load the training');
  });
  const done = (text: string) => {
    setRecording(false);
    setRemoving(null);
    setMessage(text);
    reload();
  };
  const openCert = async (c: TrainingCompletion) => {
    const r = token ? await trainingApi.openCertificate(c._id, token) : null;
    if (r && !r.success) setError(r.message ?? 'Could not open the certificate');
  };
  return (
    <>
      <Modal title={data?.training.title ?? 'Training'} onClose={onClose} wide>
        {error && (
          <p role="alert" className="text-xs text-rose-500">
            {error}
          </p>
        )}
        {message && <p className="text-xs text-emerald-600">{message}</p>}
        {data && (
          <>
            <p className={muted}>
              {data.training.mandatory ? 'Mandatory' : 'Optional'} · {validityText(data.training.validMonths)} · {data.training.dueDays} days to complete · {audienceText(data.training)}
            </p>
            {data.canManage && data.training.active && (
              <div>
                <GhostButton onClick={() => setRecording(true)}>Record a completion</GhostButton>
              </div>
            )}
            {data.people.length === 0 ? (
              <p className={muted}>Nobody you look after is covered by it.</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                  <tr>
                    <th className="text-left py-1.5 font-medium">Person</th>
                    <th className="text-left py-1.5 font-medium">Status</th>
                    <th className="text-left py-1.5 font-medium">Completed</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.people.map((p) => (
                    <tr key={p.employee._id} className="border-t border-[color:var(--border-subtle)] align-top">
                      <td className="py-2 pr-3">
                        <p className="font-medium">{p.employee.name}</p>
                        <p className={muted}>{p.employee.employeeCode}</p>
                      </td>
                      <td className="py-2 pr-3">
                        <StatusCell status={p.status} date={p.date} />
                      </td>
                      <td className="py-2 pr-3 text-xs">{p.completion ? p.completion.completedOn.slice(0, 10) : '—'}</td>
                      <td className="py-2 text-right text-xs whitespace-nowrap">
                        {p.completion?.certificate && (
                          <button type="button" className={`${link} mr-3`} onClick={() => void openCert(p.completion!)}>
                            Certificate
                          </button>
                        )}
                        {data.canManage && p.completion && (
                          <button type="button" className="text-rose-500 hover:underline" onClick={() => setRemoving(p)}>
                            Take back
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </Modal>
      {recording && data && <RecordCompletionModal training={data.training} people={data.people} onDone={done} onClose={() => setRecording(false)} />}
      {removing && <RemoveCompletionModal row={removing} onDone={done} onClose={() => setRemoving(null)} />}
    </>
  );
}

/** People against mandatory trainings; by default only those missing one. */
export function MandatoryGapsTable({ gaps }: { gaps: TrainingGaps }) {
  if (!gaps.trainings.length) return <p className={muted}>No mandatory trainings are set up.</p>;
  if (!gaps.rows.length) return <p className={muted}>Nobody is missing a mandatory training.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
          <tr>
            <th className="text-left py-1.5 pr-3 font-medium">Person</th>
            {gaps.trainings.map((t) => (
              <th key={t._id} className="text-left py-1.5 pr-3 font-medium">
                {t.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {gaps.rows.map((r) => (
            <tr key={r.employee._id} className="border-t border-[color:var(--border-subtle)] align-top">
              <td className="py-2 pr-3">
                <p className="font-medium">{r.employee.name}</p>
                <p className={muted}>{r.missing ? `missing ${r.missing}` : 'all done'}</p>
              </td>
              {gaps.trainings.map((t) => {
                const c = r.cells[t._id];
                return (
                  <td key={t._id} className="py-2 pr-3">
                    {c ? <StatusCell status={c.status} date={c.date} /> : <span className={muted}>not assigned</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** HRMS → Training. */
export function HrmsTraining() {
  const { token } = useAuth();
  const [tab, setTab] = useState<'trainings' | 'gaps'>('trainings');
  const [data, setData] = useState<Awaited<ReturnType<typeof trainingApi.list>>['data'] | null>(null);
  const [options, setOptions] = useState<TrainingAudienceOptions | null>(null);
  const [gaps, setGaps] = useState<TrainingGaps | null>(null);
  const [teamId, setTeamId] = useState('');
  const [department, setDepartment] = useState('');
  const [missingOnly, setMissingOnly] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [editing, setEditing] = useState<Training | 'new' | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const { reload } = useLoad(token, async (active) => {
    const [list, opts] = await Promise.all([trainingApi.list(token!), trainingApi.options(token!)]);
    if (!active()) return;
    if (list.success && list.data) setData(list.data);
    else setError(list.message ?? 'Could not load trainings');
    if (opts.success && opts.data) setOptions(opts.data);
  });
  useLoad(token && tab === 'gaps' ? `${token}:${teamId}:${department}:${missingOnly}` : null, async (active) => {
    const r = await trainingApi.gaps(token!, { teamId, department, missingOnly });
    if (!active()) return;
    if (r.success && r.data) setGaps(r.data);
    else setError(r.message ?? 'Could not load who is missing training');
  });
  return (
    <SectionPage title="Training" subtitle="Courses people must or may take, who has done them, and who is missing mandatory ones. Reminders are set in HR settings.">
      <div className="flex flex-wrap items-center gap-2">
        {(['trainings', 'gaps'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`rounded-full px-3 py-1.5 text-sm ${tab === t ? 'bg-[color:var(--accent)]/10 font-semibold' : 'text-[color:var(--text-muted)]'}`}
          >
            {t === 'trainings' ? 'Trainings' : 'Missing mandatory'}
          </button>
        ))}
        {tab === 'trainings' && data?.canManage && options && (
          <div className="ml-auto">
            <PrimaryButton onClick={() => setEditing('new')}>New training</PrimaryButton>
          </div>
        )}
        {tab === 'gaps' && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Select value={teamId} onChange={(e) => setTeamId(e.target.value)} className="!w-44" aria-label="Team">
              <option value="">All teams</option>
              {(options?.teams ?? []).map((t) => (
                <option key={t._id} value={t._id}>
                  {t.name}
                </option>
              ))}
            </Select>
            <Select value={department} onChange={(e) => setDepartment(e.target.value)} className="!w-44" aria-label="Department">
              <option value="">All departments</option>
              {(options?.departments ?? []).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} /> Only people missing one
            </label>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      {tab === 'trainings' && (
        <div className={`${card} overflow-x-auto px-4 py-2`}>
          {data && data.trainings.length === 0 && <p className={`${muted} py-3`}>No trainings yet.</p>}
          {data && data.trainings.length > 0 && (
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                <tr>
                  <th className="text-left py-2 font-medium">Training</th>
                  <th className="text-left py-2 font-medium">For</th>
                  <th className="text-left py-2 font-medium">Done</th>
                  <th className="text-left py-2 font-medium">Missing</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.trainings.map((t) => (
                  <tr key={t._id} className={`border-t border-[color:var(--border-subtle)] align-top ${t.active ? '' : 'opacity-60'}`}>
                    <td className="py-2 pr-3">
                      <button type="button" className={`${link} font-medium`} onClick={() => setViewing(t._id)}>
                        {t.title}
                      </button>
                      <p className={muted}>
                        {t.mandatory ? 'Mandatory' : 'Optional'}
                        {t.provider ? ` · ${t.provider}` : ''} · {validityText(t.validMonths)}
                        {t.active ? '' : ' · retired'}
                      </p>
                    </td>
                    <td className="py-2 pr-3 text-xs">{audienceText(t)}</td>
                    <td className="py-2 pr-3 text-xs tabular-nums">{t.counts ? `${t.counts.done} of ${t.counts.assigned}` : '—'}</td>
                    <td className="py-2 pr-3">
                      {t.counts && t.counts.missing > 0 ? (
                        <StatusPill label={`${t.counts.missing} missing${t.counts.overdue ? ` · ${t.counts.overdue} late` : ''}`} tone={t.counts.overdue ? 'red' : 'amber'} />
                      ) : (
                        <span className={muted}>—</span>
                      )}
                    </td>
                    <td className="py-2 text-right text-xs">
                      {data.canManage && options && (
                        <button type="button" className={link} onClick={() => setEditing(t)}>
                          Edit
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {tab === 'gaps' && <div className={`${card} px-4 py-3`}>{gaps && <MandatoryGapsTable gaps={gaps} />}</div>}
      {editing && options && (
        <TrainingFormModal
          training={editing === 'new' ? null : editing}
          options={options}
          onDone={(text) => {
            setEditing(null);
            setMessage(text);
            reload();
          }}
          onClose={() => setEditing(null)}
        />
      )}
      {viewing && (
        <TrainingPeopleModal
          trainingId={viewing}
          onClose={() => {
            setViewing(null);
            reload();
          }}
        />
      )}
    </SectionPage>
  );
}

function CompleteModal({ item, onDone, onClose }: { item: MyTraining; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [completedOn, setCompletedOn] = useState(today);
  const [note, setNote] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const t = item.training;
  const save = async () => {
    if (!token) return;
    if (t.certificateRequired && !file) return setError('Attach your certificate');
    setBusy(true);
    const r = await trainingApi.complete(t._id, { completedOn, note }, file, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone(`${t.title} marked done.`);
  };
  return (
    <Modal
      title={`Mark done · ${t.title}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Saving…' : 'Mark done'}
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <Field label="Completed on">
        <TextInput type="date" max={today()} value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} />
      </Field>
      <Field label={t.certificateRequired ? 'Certificate' : 'Certificate (optional)'}>
        <input type="file" className="text-xs" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <Field label="Note (optional)">
        <TextInput value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}

/** Me → Training. */
export function MyTrainingCard() {
  const { token } = useAuth();
  const [data, setData] = useState<Awaited<ReturnType<typeof trainingApi.mine>>['data'] | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [completing, setCompleting] = useState<MyTraining | null>(null);
  const { reload } = useLoad(token, async (active) => {
    const r = await trainingApi.mine(token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load your trainings');
  });
  return (
    <div className={`${card} space-y-4 p-4`}>
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      <div>
        <p className="text-sm font-semibold">Assigned to you</p>
        {data && data.trainings.length === 0 && <p className={muted}>No trainings are assigned to you.</p>}
        <ul className="mt-2 space-y-2">
          {(data?.trainings ?? []).map((item) => (
            <li key={item.training._id} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[color:var(--border-subtle)] p-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {item.training.title}
                  {item.training.mandatory && <span className={`${muted} ml-2`}>mandatory</span>}
                </p>
                <p className={muted}>
                  {item.training.provider ? `${item.training.provider} · ` : ''}
                  {validityText(item.training.validMonths)}
                  {item.training.certificateRequired ? ' · certificate needed' : ''}
                </p>
                {item.training.description && <p className="mt-1 text-xs">{item.training.description}</p>}
                {item.training.link && (
                  <a href={item.training.link} target="_blank" rel="noreferrer noopener" className={`${link} text-xs`}>
                    Open the course
                  </a>
                )}
              </div>
              <div className="flex items-center gap-3">
                <StatusCell status={item.status} date={item.date} />
                {item.status !== 'done' && <PrimaryButton onClick={() => setCompleting(item)}>{item.completion ? 'Renew' : 'Mark done'}</PrimaryButton>}
              </div>
            </li>
          ))}
        </ul>
      </div>
      {(data?.history.length ?? 0) > 0 && (
        <div>
          <p className="text-sm font-semibold">Completed</p>
          <ul className="mt-1 space-y-1">
            {data!.history.map((h) => (
              <li key={h._id} className="text-xs">
                {h.training.title} · {h.completedOn.slice(0, 10)}
                {h.expiresOn ? ` · valid to ${h.expiresOn.slice(0, 10)}` : ''}
                {h.certificate && (
                  <button type="button" className={`${link} ml-2`} onClick={() => token && void trainingApi.openMyCertificate(h._id, token)}>
                    Certificate
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {completing && (
        <CompleteModal
          item={completing}
          onDone={(text) => {
            setCompleting(null);
            setMessage(text);
            reload();
          }}
          onClose={() => setCompleting(null)}
        />
      )}
    </div>
  );
}
