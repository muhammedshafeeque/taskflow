import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { guardApi, type GuardAlertDetail, type GuardDecision, type GuardOutcome } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, PrimaryButton, Select, TextArea } from '../moduleKit';
import { PersonSelect } from '../people';
import { ACTION_LABEL, areaLabel, levelOf, STATUS_LABEL, when } from './guardFormat';

type Form = GuardDecision['action'] | 'note';
const FORMS: Record<Form, { title: string; hint: string; button: string }> = {
  fine: { title: 'Looks fine', hint: 'Why is this all right?', button: 'Mark as fine' },
  case: { title: 'Open a case', hint: 'What needs looking into?', button: 'Open case' },
  close: { title: 'Close the case', hint: 'What did you find?', button: 'Close case' },
  reopen: { title: 'Open again', hint: 'Why look at it again?', button: 'Open again' },
  note: { title: 'Add a note', hint: 'Note', button: 'Add note' },
};
const ACTIONS: Record<GuardAlertDetail['status'], Form[]> = { open: ['fine', 'case', 'note'], case: ['close', 'note'], fine: ['reopen'], closed: ['reopen'] };
const heading = 'text-xs font-semibold text-[color:var(--text-muted)]';

/** One alert: what was found, the records and audit lines behind it, and what to do about it. */
export function AlertPanel({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { token } = useAuth();
  const [alert, setAlert] = useState<GuardAlertDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [note, setNote] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [outcome, setOutcome] = useState<GuardOutcome | ''>('');
  useLoad(token ? `guard-${id}` : null, async (active) => {
    const r = await guardApi.alert(id, token!);
    if (!active()) return;
    if (r.data) setAlert(r.data);
    else setError(r.message ?? 'Could not load the alert');
  });
  const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5';
  if (!alert) return <aside className={box}><p role={error ? 'alert' : undefined} className="text-sm text-[color:var(--text-muted)]">{error || 'Loading…'}</p></aside>;

  const apply = async (work: ReturnType<typeof guardApi.alert>) => {
    setBusy(true);
    setError('');
    const r = await work;
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setAlert(r.data);
    setForm(null);
    onChanged();
  };
  const start = (next: Form) => {
    setForm(next);
    setNote('');
    setOutcome('');
    setOwnerId(alert.owner?.id ?? '');
  };
  const submit = () => {
    if (!form) return;
    if (form === 'note') return void apply(guardApi.addNote(id, note, token!));
    void apply(guardApi.decide(id, { action: form, note, ...(form === 'case' && ownerId ? { ownerId } : {}), ...(form === 'close' && outcome ? { outcome } : {}) }, token!));
  };
  const level = levelOf(alert.level);
  const decided = alert.status === 'fine' || alert.status === 'closed';

  return (
    <aside aria-label="Alert" className={`${box} space-y-5`}>
      <div>
        <div className="flex items-center gap-2 text-xs">
          <span className={`rounded-full px-2 py-0.5 font-semibold ${level.chip}`}>{level.label} risk</span>
          <span className="text-[color:var(--text-muted)]">{areaLabel(alert.area)}, {STATUS_LABEL[alert.status].toLowerCase()}</span>
          <button onClick={onClose} aria-label="Close" className="ml-auto px-1 text-lg leading-none text-[color:var(--text-muted)]">×</button>
        </div>
        <h2 className="mt-2 text-lg font-semibold">{alert.summary}</h2>
        <p className="text-xs text-[color:var(--text-muted)]">{alert.label}. Found {when(alert.createdAt)}.</p>
        {alert.outcome && <p className="mt-1 text-sm">{alert.outcome === 'confirmed' ? 'Outcome: confirmed, there was a problem.' : 'Outcome: no problem found.'}</p>}
      </div>

      <section>
        <h3 className={heading}>Evidence</h3>
        <ol className="mt-2 space-y-3 border-l-2 border-[color:var(--border-subtle)] pl-4">
          {alert.evidence.map((e, i) => (
            <li key={i} className="text-sm">
              <span>{e.text}</span>
              <span className="block text-xs text-[color:var(--text-muted)]">
                {e.at && when(e.at)} {e.link && <Link to={e.link} className="text-[color:var(--accent)] hover:underline">Open record</Link>}
              </span>
            </li>
          ))}
        </ol>
      </section>

      {alert.audit.length > 0 && (
        <details>
          <summary className={`${heading} cursor-pointer`}>Audit log ({alert.audit.length})</summary>
          <ul className="mt-2 space-y-1 text-xs">
            {alert.audit.map((a) => <li key={a.id}><code>{a.action}</code> by {a.by}, {when(a.at)}</li>)}
          </ul>
        </details>
      )}

      <div>
        <h3 className={`${heading} mb-1`}>Owner</h3>
        <PersonSelect aria-label="Owner" value={alert.owner?.id ?? ''} disabled={busy || decided} onChange={(v) => void apply(guardApi.setOwner(id, v || null, token!))} people={alert.reviewers} specialOptions={[{ value: '', label: 'Nobody yet' }]} clearValue="" />
      </div>

      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {form ? (
        <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
          <h3 className="text-sm font-semibold">{FORMS[form].title}</h3>
          {form === 'case' && <Field label="Who looks into it"><PersonSelect aria-label="Who looks into it" value={ownerId} onChange={setOwnerId} people={alert.reviewers} specialOptions={[{ value: '', label: 'Me' }]} clearValue="" /></Field>}
          {form === 'close' && (
            <Field label="What came of it">
              <Select value={outcome} onChange={(e) => setOutcome(e.target.value as GuardOutcome | '')}>
                <option value="">Choose</option>
                <option value="confirmed">Confirmed: there was a problem</option>
                <option value="no_issue">No problem found</option>
              </Select>
            </Field>
          )}
          <Field label={FORMS[form].hint}><TextArea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <div className="flex gap-2">
            <PrimaryButton disabled={busy || !note.trim() || (form === 'close' && !outcome)} onClick={submit}>{FORMS[form].button}</PrimaryButton>
            <GhostButton onClick={() => setForm(null)}>Cancel</GhostButton>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {ACTIONS[alert.status].map((a, i) => (i === 0 ? <PrimaryButton key={a} onClick={() => start(a)}>{FORMS[a].title}</PrimaryButton> : <GhostButton key={a} onClick={() => start(a)}>{FORMS[a].title}</GhostButton>))}
        </div>
      )}

      <section>
        <h3 className={heading}>History</h3>
        <ul className="mt-2 space-y-2 text-sm">
          {[...alert.history].reverse().map((h, i) => (
            <li key={i}>
              <b className="font-medium">{ACTION_LABEL[h.action]}</b>{h.by && ` by ${h.by}`} <span className="text-xs text-[color:var(--text-muted)]">{when(h.at)}</span>
              {h.note && <p className="whitespace-pre-wrap text-[color:var(--text-muted)]">{h.note}</p>}
            </li>
          ))}
        </ul>
      </section>
    </aside>
  );
}
