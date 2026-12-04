import { useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { casesApi, type CasePerson, type Grievance, type GrievanceStatus, type HrWarning, type MyCases } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { PersonMultiSelect, PersonSelect, toPeople } from '../../components/people';
import { GRIEVANCE_STATUS, WARNING_STATUS, aboutText, nextGrievanceStatuses } from './casesFormat';

/** Warnings and grievances (AUT-65): HRMS → Cases, and the employee's / manager's side on Me. */

const muted = 'text-xs text-[color:var(--text-muted)]';
const link = 'text-[color:var(--accent)] hover:underline';
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const today = () => new Date().toLocaleDateString('en-CA');
const d = (v?: string | null) => (v ? v.slice(0, 10) : '');

function Alert({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  ) : null;
}

/** HR or a manager records a warning. */
export function IssueWarningModal({ people, levels, onDone, onClose }: { people: CasePerson[]; levels: string[]; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [employeeId, setEmployeeId] = useState('');
  const [level, setLevel] = useState(levels[0] ?? '');
  const [incidentDate, setIncidentDate] = useState(today);
  const [incident, setIncident] = useState('');
  const [letter, setLetter] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (!token) return;
    if (!employeeId) return setError('Choose who the warning is for');
    if (!incident.trim()) return setError('Describe what happened');
    setBusy(true);
    const r = await casesApi.issue({ employeeId, level, incident, incidentDate, letter }, file, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone('Warning recorded; they are asked to acknowledge it on Me.');
  };
  return (
    <Modal
      title="Record a warning"
      onClose={onClose}
      wide
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Saving…' : 'Record warning'}
          </PrimaryButton>
        </>
      }
    >
      <Alert text={error} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Who">
          <PersonSelect value={employeeId} onChange={(v) => setEmployeeId(v ?? '')} people={toPeople(people)} placeholder="Choose a person…" aria-label="Who" />
        </Field>
        <Field label="Level">
          <Select value={level} onChange={(e) => setLevel(e.target.value)} aria-label="Level">
            {levels.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </Select>
        </Field>
        <Field label="Incident date">
          <TextInput type="date" max={today()} value={incidentDate} onChange={(e) => setIncidentDate(e.target.value)} />
        </Field>
      </div>
      <Field label="What happened">
        <TextArea rows={3} value={incident} onChange={(e) => setIncident(e.target.value)} placeholder="Facts, dates, anyone present, what was said before" />
      </Field>
      <Field label="Warning letter (optional)">
        <TextArea rows={4} value={letter} onChange={(e) => setLetter(e.target.value)} />
      </Field>
      <Field label="Signed copy (optional)">
        <input type="file" className="text-xs" accept=".pdf,.jpg,.jpeg,.png,.webp,.doc,.docx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <p className={muted}>Only they, HR and their manager can see it. They can add their side when they acknowledge it.</p>
    </Modal>
  );
}

function WithdrawWarningModal({ warning, onDone, onClose }: { warning: HrWarning; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const save = async () => {
    if (!token) return;
    if (!reason.trim()) return setError('Say why the warning is withdrawn');
    const r = await casesApi.withdraw(warning._id, reason, token);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone('Warning withdrawn; it stays on record as withdrawn.');
  };
  return (
    <Modal
      title={`Withdraw ${warning.level.toLowerCase()}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save}>Withdraw</PrimaryButton>
        </>
      }
    >
      <Alert text={error} />
      <Field label="Why (they are told)">
        <TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}

/** One warning, as HR / the manager or the employee sees it. */
function WarningItem({ w, showWho, actions }: { w: HrWarning; showWho?: boolean; actions?: React.ReactNode }) {
  const { token } = useAuth();
  const s = WARNING_STATUS[w.status];
  return (
    <li className="space-y-1 rounded-xl border border-[color:var(--border-subtle)] p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">
            {showWho && w.employee ? `${w.employee.name} · ` : ''}
            {w.level}
          </p>
          <p className={muted}>
            Incident {d(w.incidentDate)} · issued {d(w.issuedAt)} by {w.issuedBy.name || 'someone'}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <StatusPill label={s.label} tone={s.tone} />
          {actions}
        </div>
      </div>
      <p className="whitespace-pre-wrap text-sm">{w.incident}</p>
      {w.letter && (
        <details className="text-sm">
          <summary className={`${link} cursor-pointer text-xs`}>Letter</summary>
          <p className="mt-1 whitespace-pre-wrap">{w.letter}</p>
        </details>
      )}
      {w.letterFile && token && (
        <button type="button" className={`${link} text-xs`} onClick={() => void (showWho ? casesApi.openLetter(w._id, token) : casesApi.openMyLetter(w._id, token))}>
          Signed copy ({w.letterFile.originalName})
        </button>
      )}
      {w.acknowledgedAt && (
        <p className="text-xs">
          Acknowledged {d(w.acknowledgedAt)}
          {w.employeeComment ? ` · their side: ${w.employeeComment}` : ''}
        </p>
      )}
      {w.withdrawnAt && (
        <p className={muted}>
          Withdrawn {d(w.withdrawnAt)}: {w.withdrawnReason}
        </p>
      )}
    </li>
  );
}

/** Warnings someone may manage (HR page, My team), with record / withdraw. */
export function WarningsList({ rows, canManage, onChanged }: { rows: HrWarning[]; canManage: boolean; onChanged: (message: string) => void }) {
  const [withdrawing, setWithdrawing] = useState<HrWarning | null>(null);
  if (!rows.length) return <p className={muted}>No warnings.</p>;
  return (
    <>
      <ul className="space-y-2">
        {rows.map((w) => (
          <WarningItem
            key={w._id}
            w={w}
            showWho
            actions={
              canManage && w.status !== 'withdrawn' ? (
                <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => setWithdrawing(w)}>
                  Withdraw
                </button>
              ) : null
            }
          />
        ))}
      </ul>
      {withdrawing && (
        <WithdrawWarningModal
          warning={withdrawing}
          onDone={(m) => {
            setWithdrawing(null);
            onChanged(m);
          }}
          onClose={() => setWithdrawing(null)}
        />
      )}
    </>
  );
}

/** HR or the investigator handles a grievance. */
function GrievanceModal({ grievanceId, investigators, onClose }: { grievanceId: string; investigators: CasePerson[]; onClose: () => void }) {
  const { token } = useAuth();
  const [g, setG] = useState<Grievance | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [note, setNote] = useState('');
  const [internal, setInternal] = useState(true);
  const [outcome, setOutcome] = useState('');
  useLoad(token ? `${token}:${grievanceId}` : null, async (active) => {
    const r = await casesApi.grievance(grievanceId, token!);
    if (!active()) return;
    if (r.success && r.data) {
      setG(r.data);
      setOutcome(r.data.outcome ?? '');
    } else setError(r.message ?? 'Could not load the grievance');
  });
  const change = async (body: Parameters<typeof casesApi.updateGrievance>[1], done: string) => {
    if (!token) return;
    const r = await casesApi.updateGrievance(grievanceId, body, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setError('');
    setG(r.data);
    setMessage(done);
  };
  const handler = g?.role === 'handler';
  const live = g && g.status !== 'withdrawn';
  return (
    <Modal title={g ? g.subject : 'Grievance'} onClose={onClose} wide>
      <Alert text={error} />
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      {g && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill label={GRIEVANCE_STATUS[g.status].label} tone={GRIEVANCE_STATUS[g.status].tone} />
            {g.confidential && <StatusPill label="confidential: HR only" tone="red" />}
            <span className={muted}>
              Raised by {g.employee.name} on {d(g.createdAt)}
              {g.category ? ` · ${g.category}` : ''} · about {aboutText(g.about)}
            </span>
          </div>
          <p className="whitespace-pre-wrap text-sm">{g.details}</p>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Investigator">
              {handler && live ? (
                <PersonSelect
                  value={g.investigator?._id ?? ''}
                  onChange={(v) => void change({ investigatorUserId: v || null }, v ? 'Investigator assigned; they are told.' : 'Investigator removed.')}
                  people={toPeople(investigators)}
                  placeholder="Choose who investigates…"
                  aria-label="Investigator"
                />
              ) : (
                <p className="text-sm">{g.investigator?.name ?? 'Not assigned'}</p>
              )}
            </Field>
            {live && nextGrievanceStatuses(g.status).length > 0 && (
              <Field label="Move to">
                <div className="flex flex-wrap gap-2">
                  {nextGrievanceStatuses(g.status).map((s: GrievanceStatus) => (
                    <GhostButton key={s} onClick={() => void change({ status: s, ...(outcome.trim() ? { outcome } : {}) }, `Grievance ${GRIEVANCE_STATUS[s].label}; ${g.employee.name} is told.`)}>
                      {s === 'open' ? 'Reopen' : GRIEVANCE_STATUS[s].label[0].toUpperCase() + GRIEVANCE_STATUS[s].label.slice(1)}
                    </GhostButton>
                  ))}
                </div>
              </Field>
            )}
          </div>
          {live && (
            <Field label="Outcome (shared with them; needed to resolve or close)">
              <div className="flex gap-2">
                <TextArea rows={2} value={outcome} onChange={(e) => setOutcome(e.target.value)} />
                <GhostButton onClick={() => void change({ outcome }, 'Outcome saved.')} disabled={outcome === (g.outcome ?? '')}>
                  Save
                </GhostButton>
              </div>
            </Field>
          )}

          <div>
            <p className="text-sm font-semibold">Notes</p>
            {g.notes.length === 0 && <p className={muted}>No notes yet.</p>}
            <ul className="mt-1 space-y-1.5">
              {g.notes.map((n) => (
                <li key={n._id} className="text-sm">
                  <span className={muted}>
                    {d(n.at)} · {n.by.name}
                    {n.internal ? ' · internal' : ' · shared'}:{' '}
                  </span>
                  {n.text}
                </li>
              ))}
            </ul>
            {live && (
              <div className="mt-2 space-y-1.5">
                <TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" />
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal (not shown to {g.employee.name})
                  </label>
                  <GhostButton
                    disabled={!note.trim()}
                    onClick={() =>
                      void change({ note, internal }, internal ? 'Note added.' : `Note added and shared with ${g.employee.name}.`).then(() => {
                        setNote('');
                      })
                    }
                  >
                    Add note
                  </GhostButton>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function GrievanceRows({ rows, onOpen }: { rows: Grievance[]; onOpen: (g: Grievance) => void }) {
  if (!rows.length) return <p className={muted}>No grievances.</p>;
  return (
    <table className="w-full text-sm">
      <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
        <tr>
          <th className="py-1.5 text-left font-medium">Grievance</th>
          <th className="py-1.5 text-left font-medium">Raised by</th>
          <th className="py-1.5 text-left font-medium">Investigator</th>
          <th className="py-1.5 text-left font-medium">Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((g) => (
          <tr key={g._id} className="border-t border-[color:var(--border-subtle)] align-top">
            <td className="py-2 pr-3">
              <button type="button" className={`${link} font-medium`} onClick={() => onOpen(g)}>
                {g.subject}
              </button>
              <p className={muted}>
                {d(g.createdAt)}
                {g.category ? ` · ${g.category}` : ''}
                {g.confidential ? ' · confidential' : ''}
              </p>
            </td>
            <td className="py-2 pr-3">{g.employee.name}</td>
            <td className="py-2 pr-3">{g.investigator?.name ?? <span className={muted}>not assigned</span>}</td>
            <td className="py-2">
              <StatusPill label={GRIEVANCE_STATUS[g.status].label} tone={GRIEVANCE_STATUS[g.status].tone} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** HRMS → Cases. */
export function HrmsCases() {
  const { token } = useAuth();
  const [tab, setTab] = useState<'warnings' | 'grievances'>(() => (new URLSearchParams(window.location.search).get('tab') === 'grievances' ? 'grievances' : 'warnings'));
  const [warnings, setWarnings] = useState<Awaited<ReturnType<typeof casesApi.warnings>>['data'] | null>(null);
  const [grievances, setGrievances] = useState<Awaited<ReturnType<typeof casesApi.grievances>>['data'] | null>(null);
  const [status, setStatus] = useState('open');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const w = useLoad(token && tab === 'warnings' ? `${token}:w` : null, async (active) => {
    const r = await casesApi.warnings(token!);
    if (!active()) return;
    if (r.success && r.data) setWarnings(r.data);
    else setError(r.message ?? 'Could not load warnings');
  });
  const g = useLoad(token && tab === 'grievances' ? `${token}:g:${status}` : null, async (active) => {
    const r = await casesApi.grievances(token!, status);
    if (!active()) return;
    if (r.success && r.data) setGrievances(r.data);
    else setError(r.message ?? 'Could not load grievances');
  });
  const done = (text: string) => {
    setIssuing(false);
    setMessage(text);
    w.reload();
  };
  return (
    <SectionPage title="Warnings and grievances" subtitle="Disciplinary warnings and the grievances people raise. Only the people involved, HR and (for warnings and non-confidential grievances) the manager can see them, and every view is recorded.">
      <div className="flex flex-wrap items-center gap-2">
        {(['warnings', 'grievances'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`rounded-full px-3 py-1.5 text-sm ${tab === t ? 'bg-[color:var(--accent)]/10 font-semibold' : 'text-[color:var(--text-muted)]'}`}
          >
            {t === 'warnings' ? 'Warnings' : 'Grievances'}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          {tab === 'warnings' && warnings?.canManage && <PrimaryButton onClick={() => setIssuing(true)}>Record a warning</PrimaryButton>}
          {tab === 'grievances' && (
            <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className="!w-44">
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
              <option value="closed">Closed</option>
              <option value="withdrawn">Withdrawn</option>
              <option value="">All</option>
            </Select>
          )}
        </div>
      </div>
      <Alert text={error} />
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      <div className={`${card} px-4 py-3`}>
        {tab === 'warnings' && warnings && <WarningsList rows={warnings.rows} canManage={warnings.canManage} onChanged={done} />}
        {tab === 'grievances' && grievances && <GrievanceRows rows={grievances.rows} onOpen={(x) => setOpened(x._id)} />}
      </div>
      {issuing && warnings && <IssueWarningModal people={warnings.people} levels={warnings.warningLevels} onDone={done} onClose={() => setIssuing(false)} />}
      {opened && (
        <GrievanceModal
          grievanceId={opened}
          investigators={grievances?.investigators ?? []}
          onClose={() => {
            setOpened(null);
            g.reload();
          }}
        />
      )}
    </SectionPage>
  );
}

function RaiseGrievanceModal({ data, onDone, onClose }: { data: MyCases; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [subject, setSubject] = useState('');
  const [details, setDetails] = useState('');
  const [category, setCategory] = useState('');
  const [confidential, setConfidential] = useState(false);
  const [about, setAbout] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (!token) return;
    if (!subject.trim() || !details.trim()) return setError('Give it a subject and say what happened');
    setBusy(true);
    const r = await casesApi.raise({ subject, details, category: category || undefined, confidential, aboutEmployeeIds: about }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone('Grievance raised. HR is told and will update you here.');
  };
  return (
    <Modal
      title="Raise a grievance"
      onClose={onClose}
      wide
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Sending…' : 'Raise grievance'}
          </PrimaryButton>
        </>
      }
    >
      <Alert text={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Subject">
          <TextInput value={subject} onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <Field label="Category">
          <Select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
            <option value="">Choose…</option>
            {data.grievanceCategories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="What happened">
        <TextArea rows={5} value={details} onChange={(e) => setDetails(e.target.value)} />
      </Field>
      <Field label="Who it is about (optional; they never see it)">
        <PersonMultiSelect values={about} onChange={setAbout} people={toPeople(data.colleagues)} placeholder="Add people…" aria-label="Who it is about" />
      </Field>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={confidential} onChange={(e) => setConfidential(e.target.checked)} />
        <span>
          Confidential: HR only
          <span className={`${muted} block`}>Your manager will not see it. Otherwise they see that you raised one and its status, not what it says.</span>
        </span>
      </label>
    </Modal>
  );
}

function AcknowledgeModal({ warning, onDone, onClose }: { warning: HrWarning; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const save = async () => {
    if (!token) return;
    const r = await casesApi.acknowledge(warning._id, comment, token);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone('Acknowledged.');
  };
  return (
    <Modal
      title={`Acknowledge ${warning.level.toLowerCase()}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save}>Acknowledge</PrimaryButton>
        </>
      }
    >
      <Alert text={error} />
      <p className="text-sm">Acknowledging confirms you have received and read it; it does not mean you agree.</p>
      <Field label="Your side (optional; kept with the warning)">
        <TextArea rows={4} value={comment} onChange={(e) => setComment(e.target.value)} />
      </Field>
    </Modal>
  );
}

/** Me → Cases: my warnings, my grievances, ones I investigate. */
export function MyCasesCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyCases | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [raising, setRaising] = useState(false);
  const [acking, setAcking] = useState<HrWarning | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const { reload } = useLoad(token, async (active) => {
    const r = await casesApi.mine(token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load');
  });
  const done = (text: string) => {
    setRaising(false);
    setAcking(null);
    setMessage(text);
    reload();
  };
  const withdraw = async (g: Grievance) => {
    if (!token) return;
    const r = await casesApi.withdrawMine(g._id, token);
    if (r.success) done('Grievance withdrawn.');
    else setError(r.message ?? 'Could not withdraw');
  };
  return (
    <div className={`${card} space-y-5 p-4`}>
      <Alert text={error} />
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      <section>
        <p className="text-sm font-semibold">Warnings</p>
        {data && data.warnings.length === 0 && <p className={muted}>You have no warnings.</p>}
        <ul className="mt-2 space-y-2">
          {(data?.warnings ?? []).map((w) => (
            <WarningItem key={w._id} w={w} actions={w.status === 'issued' ? <PrimaryButton onClick={() => setAcking(w)}>Acknowledge</PrimaryButton> : null} />
          ))}
        </ul>
      </section>
      <section>
        <div className="flex items-center justify-between">
          <p className="text-sm font-semibold">Grievances you raised</p>
          {data && <GhostButton onClick={() => setRaising(true)}>Raise a grievance</GhostButton>}
        </div>
        {data && data.grievances.length === 0 && <p className={muted}>None.</p>}
        <ul className="mt-2 space-y-2">
          {(data?.grievances ?? []).map((g) => (
            <li key={g._id} className="space-y-1 rounded-xl border border-[color:var(--border-subtle)] p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-medium">{g.subject}</p>
                  <p className={muted}>
                    {d(g.createdAt)}
                    {g.category ? ` · ${g.category}` : ''}
                    {g.confidential ? ' · confidential' : ''}
                    {g.investigator ? ` · looked into by ${g.investigator.name}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <StatusPill label={GRIEVANCE_STATUS[g.status].label} tone={GRIEVANCE_STATUS[g.status].tone} />
                  {(g.status === 'open' || g.status === 'investigating') && (
                    <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => void withdraw(g)}>
                      Withdraw
                    </button>
                  )}
                </div>
              </div>
              {g.notes.map((n) => (
                <p key={n._id} className="text-xs">
                  <span className={muted}>{d(n.at)}: </span>
                  {n.text}
                </p>
              ))}
              {g.outcome && <p className="text-sm">Outcome: {g.outcome}</p>}
            </li>
          ))}
        </ul>
      </section>
      {(data?.investigating.length ?? 0) > 0 && (
        <section>
          <p className="text-sm font-semibold">Grievances you are investigating</p>
          <GrievanceRows rows={data!.investigating} onOpen={(g) => setOpened(g._id)} />
        </section>
      )}
      {raising && data && <RaiseGrievanceModal data={data} onDone={done} onClose={() => setRaising(false)} />}
      {acking && <AcknowledgeModal warning={acking} onDone={done} onClose={() => setAcking(null)} />}
      {opened && (
        <GrievanceModal
          grievanceId={opened}
          investigators={[]}
          onClose={() => {
            setOpened(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

/** Me → My team: warnings for my reports (record / withdraw) and their non-confidential grievances' status. */
export function TeamCasesCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyCases | null>(null);
  const [message, setMessage] = useState('');
  const [issuing, setIssuing] = useState(false);
  const { reload } = useLoad(token, async (active) => {
    const r = await casesApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!data?.team) return null;
  const changed = (text: string) => {
    setIssuing(false);
    setMessage(text);
    reload();
  };
  return (
    <div className={`${card} space-y-3 p-4`}>
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold">Warnings and grievances</p>
        <GhostButton onClick={() => setIssuing(true)}>Record a warning</GhostButton>
      </div>
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      <WarningsList rows={data.team.warnings} canManage onChanged={changed} />
      {data.team.grievances.length > 0 && (
        <div>
          <p className="text-xs font-semibold">Open grievances from your team</p>
          <p className={muted}>You see that they exist and where they stand; HR handles them.</p>
          <ul className="mt-1 space-y-1">
            {data.team.grievances.map((g) => (
              <li key={g._id} className="flex items-center gap-2 text-sm">
                {g.employee.name}: {g.subject} <StatusPill label={GRIEVANCE_STATUS[g.status].label} tone={GRIEVANCE_STATUS[g.status].tone} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {issuing && <IssueWarningModal people={data.team.people} levels={data.warningLevels} onDone={changed} onClose={() => setIssuing(false)} />}
    </div>
  );
}
