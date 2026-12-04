import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { employeeDocsApi, type DocumentFields, type DocumentList, type EmployeeDocument, type EmployeeDocumentsData, type OfferLetterRecord, type PolicyAcceptanceRecord } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { docName, documentPill, expiryText, fileSize } from './documentFormat';

/** Employee documents (AUT-63): HR's view of one person, the company list, and the employee's own on Me. */

const muted = 'text-xs text-[color:var(--text-muted)]';
const link = 'text-[color:var(--accent)] hover:underline';
const day = (v?: string | null) => (v ? v.slice(0, 10) : '');

type FormMode = { kind: 'add' } | { kind: 'request' } | { kind: 'edit'; doc: EmployeeDocument } | { kind: 'submit'; doc: EmployeeDocument };

/** Upload, request, edit (HR) or send in (the employee) one document. */
export function DocumentFormModal({ mode, employeeId, types, onDone, onClose }: { mode: FormMode; employeeId?: string; types: string[]; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const doc = mode.kind === 'edit' || mode.kind === 'submit' ? mode.doc : null;
  const [f, setF] = useState<DocumentFields>(() => ({
    type: doc?.type ?? types[0] ?? '',
    title: doc?.title ?? '',
    number: doc?.number ?? '',
    issuedOn: day(doc?.issuedOn),
    expiresOn: day(doc?.expiresOn),
    note: doc?.note ?? '',
    dueOn: day(doc?.dueOn),
  }));
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k: keyof DocumentFields) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const needsFile = mode.kind === 'add' || mode.kind === 'submit';
  const title = { add: 'Upload document', request: 'Ask for a document', edit: `Edit ${doc ? docName(doc) : ''}`, submit: `Send in your ${doc ? docName(doc) : ''}` }[mode.kind];
  const save = async () => {
    if (!token) return;
    if (needsFile && !file) return setError('Choose the file');
    setBusy(true);
    const details = { number: f.number, issuedOn: f.issuedOn, expiresOn: f.expiresOn };
    const r =
      mode.kind === 'add'
        ? await employeeDocsApi.add(employeeId!, { type: f.type, title: f.title, ...details }, file, token)
        : mode.kind === 'request'
          ? await employeeDocsApi.request(employeeId!, { type: f.type, title: f.title, note: f.note, dueOn: f.dueOn }, token)
          : mode.kind === 'edit'
            ? await employeeDocsApi.update(mode.doc._id, { type: f.type, title: f.title, ...details, ...(mode.doc.status === 'requested' ? { note: f.note, dueOn: f.dueOn } : {}) }, file, token)
            : await employeeDocsApi.submit(mode.doc._id, details, file, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone({ add: 'Document added.', request: 'Asked for the document; they will see it on Me.', edit: 'Document saved.', submit: 'Sent to HR to check.' }[mode.kind]);
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            {busy ? 'Saving…' : mode.kind === 'request' ? 'Ask for it' : mode.kind === 'submit' ? 'Send to HR' : 'Save'}
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {doc?.note && mode.kind === 'submit' && <p className={muted}>HR asked: {doc.note}</p>}
      {doc?.rejectedReason && mode.kind === 'submit' && <p className="text-xs text-rose-500">Sent back: {doc.rejectedReason}</p>}
      {mode.kind !== 'submit' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Type">
            <Select value={f.type} onChange={set('type')}>
              {(types.includes(f.type ?? '') ? types : [f.type ?? '', ...types]).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Name (optional)">
            <TextInput value={f.title} onChange={set('title')} placeholder="e.g. AWS Solutions Architect" />
          </Field>
        </div>
      )}
      {mode.kind === 'request' || (mode.kind === 'edit' && mode.doc.status === 'requested') ? (
        <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
          <Field label="What exactly (they see this)">
            <TextArea rows={2} value={f.note} onChange={set('note')} placeholder="e.g. Both sides of your national ID" />
          </Field>
          <Field label="Needed by">
            <TextInput type="date" value={f.dueOn} onChange={set('dueOn')} />
          </Field>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Number">
            <TextInput value={f.number} onChange={set('number')} />
          </Field>
          <Field label="Issued on">
            <TextInput type="date" value={f.issuedOn} onChange={set('issuedOn')} />
          </Field>
          <Field label="Expires on">
            <TextInput type="date" value={f.expiresOn} onChange={set('expiresOn')} />
          </Field>
        </div>
      )}
      {mode.kind !== 'request' && (
        <Field label={mode.kind === 'edit' ? 'Replace the file (optional)' : 'File'}>
          <input type="file" className="text-xs" accept=".pdf,.jpg,.jpeg,.png,.webp,.doc,.docx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
      )}
      {mode.kind === 'edit' && file && <p className={muted}>A file you upload counts as checked.</p>}
    </Modal>
  );
}

/** Check what the employee sent in: verify it, or send it back with what is wrong. */
function ReviewModal({ doc, onDone, onClose }: { doc: EmployeeDocument; onDone: (message: string) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const decide = async (decision: 'verify' | 'reject') => {
    if (!token) return;
    if (decision === 'reject' && !reason.trim()) return setError('Say what is wrong, so they can send the right one');
    setBusy(true);
    const r = await employeeDocsApi.review(doc._id, decision, reason, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    onDone(decision === 'verify' ? 'Document verified.' : 'Sent back; they are asked again.');
  };
  return (
    <Modal
      title={`Check ${docName(doc)}`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={() => decide('reject')} disabled={busy}>
            Send back
          </GhostButton>
          <PrimaryButton onClick={() => decide('verify')} disabled={busy}>
            Verify
          </PrimaryButton>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <p className={muted}>
        {doc.number ? `Number ${doc.number} · ` : ''}
        {expiryText(doc.expiresOn)}
        {doc.file ? ` · ${doc.file.originalName}` : ''}
      </p>
      <button type="button" className={`${link} text-xs`} onClick={() => token && void employeeDocsApi.open(doc._id, token)}>
        Open the file
      </button>
      <Field label="If sending back: what is wrong">
        <TextArea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. The photo is blurred" />
      </Field>
    </Modal>
  );
}

/** The accepted offer letter and policy acceptances, which belong with someone's documents. */
export function RecordsFromElsewhere({ offerLetter, policies }: { offerLetter: OfferLetterRecord | null; policies: PolicyAcceptanceRecord[] }) {
  const [showLetter, setShowLetter] = useState(false);
  if (!offerLetter && !policies.length) return null;
  return (
    <div className="space-y-2">
      {offerLetter && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <p>
              <span className="font-medium">Offer letter</span>
              <span className={`${muted} ml-2`}>
                {offerLetter.designation ? `${offerLetter.designation} · ` : ''}accepted {day(offerLetter.acceptedAt)}
                {offerLetter.acceptedName ? ` by ${offerLetter.acceptedName}` : ''}
              </span>
            </p>
            <button type="button" className={`${link} text-xs`} onClick={() => setShowLetter(!showLetter)}>
              {showLetter ? 'Hide' : 'Read'}
            </button>
          </div>
          {showLetter && <pre className="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed">{offerLetter.letter}</pre>}
        </div>
      )}
      {policies.length > 0 && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-3 text-sm">
          <p className="font-medium">Policies accepted</p>
          <ul className="mt-1 space-y-0.5">
            {policies.map((p) => (
              <li key={p._id} className={muted}>
                {p.title} · version {p.version} · {day(p.acceptedAt)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function DocumentRow({ doc, actions }: { doc: EmployeeDocument; actions: React.ReactNode }) {
  const pill = documentPill(doc);
  return (
    <tr className="border-t border-[color:var(--border-subtle)] align-top">
      <td className="py-2 pr-3">
        <p className="font-medium">{docName(doc)}</p>
        <p className={muted}>
          {doc.number ? `No. ${doc.number}` : ''}
          {doc.file ? `${doc.number ? ' · ' : ''}${fileSize(doc.file.size)}` : ''}
          {doc.status === 'requested' && doc.note ? doc.note : ''}
        </p>
        {doc.rejectedReason && doc.status === 'requested' && <p className="text-[11px] text-rose-500">Sent back: {doc.rejectedReason}</p>}
      </td>
      <td className="py-2 pr-3 text-xs whitespace-nowrap">
        {doc.status === 'requested' ? (doc.dueOn ? `needed by ${day(doc.dueOn)}` : '—') : expiryText(doc.expiresOn)}
      </td>
      <td className="py-2 pr-3">
        <StatusPill label={pill.label} tone={pill.tone} />
        {doc.sensitive && (
          <span className="ml-1">
            <StatusPill label="sensitive" tone="slate" />
          </span>
        )}
      </td>
      <td className="py-2 text-right text-xs whitespace-nowrap">{actions}</td>
    </tr>
  );
}

function DocumentTable({ docs, actions }: { docs: EmployeeDocument[]; actions: (d: EmployeeDocument) => React.ReactNode }) {
  return (
    <table className="w-full text-sm">
      <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
        <tr>
          <th className="text-left py-1.5 font-medium">Document</th>
          <th className="text-left py-1.5 font-medium">Valid</th>
          <th className="text-left py-1.5 font-medium">Status</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {docs.map((d) => (
          <DocumentRow key={d._id} doc={d} actions={actions(d)} />
        ))}
      </tbody>
    </table>
  );
}

/** HR: one person's documents. */
export function EmployeeDocumentsModal({ employee, onClose }: { employee: { _id: string; name: string }; onClose: () => void }) {
  const { token } = useAuth();
  const [data, setData] = useState<EmployeeDocumentsData | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState<FormMode | null>(null);
  const [reviewing, setReviewing] = useState<EmployeeDocument | null>(null);
  const { reload } = useLoad(token ? `${token}:${employee._id}` : null, async (active) => {
    const r = await employeeDocsApi.forEmployee(employee._id, token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load documents');
  });
  const done = (text: string) => {
    setForm(null);
    setReviewing(null);
    setMessage(text);
    reload();
  };
  const open = async (d: EmployeeDocument) => {
    const r = token ? await employeeDocsApi.open(d._id, token) : null;
    if (r && !r.success) setError(r.message ?? 'Could not open the file');
  };
  const remove = async (d: EmployeeDocument) => {
    if (!token || !window.confirm(`Remove ${docName(d)} from ${employee.name}'s record?`)) return;
    const r = await employeeDocsApi.remove(d._id, token);
    if (r.success) done('Document removed.');
    else setError(r.message ?? 'Could not remove it');
  };
  const manage = data?.canManage ?? false;
  return (
    <>
      <Modal title={`Documents — ${data?.employee.name ?? employee.name}`} onClose={onClose} wide>
        {error && (
          <p role="alert" className="text-xs text-rose-500">
            {error}
          </p>
        )}
        {message && <p className="text-xs text-emerald-600">{message}</p>}
        {manage && (
          <div className="flex gap-2">
            <PrimaryButton onClick={() => setForm({ kind: 'add' })}>Upload document</PrimaryButton>
            <GhostButton onClick={() => setForm({ kind: 'request' })} disabled={!data?.employee.hasAccount} title={data?.employee.hasAccount ? '' : 'They have no sign-in account, so they cannot upload'}>
              Ask them for one
            </GhostButton>
          </div>
        )}
        {data && data.documents.length === 0 && <p className={muted}>No documents yet.</p>}
        {data && data.documents.length > 0 && (
          <DocumentTable
            docs={data.documents}
            actions={(d) => (
              <>
                {d.file && (
                  <button type="button" className={`${link} mr-3`} onClick={() => void open(d)}>
                    Open
                  </button>
                )}
                {manage && d.status === 'submitted' && (
                  <button type="button" className={`${link} mr-3`} onClick={() => setReviewing(d)}>
                    Check
                  </button>
                )}
                {manage && (
                  <button type="button" className={`${link} mr-3`} onClick={() => setForm({ kind: 'edit', doc: d })}>
                    Edit
                  </button>
                )}
                {manage && (
                  <button type="button" className="text-rose-500 hover:underline" onClick={() => void remove(d)}>
                    Remove
                  </button>
                )}
              </>
            )}
          />
        )}
        {(data?.hiddenSensitive ?? 0) > 0 && (
          <p className={muted}>
            {data!.hiddenSensitive} sensitive document{data!.hiddenSensitive === 1 ? ' is' : 's are'} hidden: seeing them needs the sensitive documents permission.
          </p>
        )}
        {data && <RecordsFromElsewhere offerLetter={data.offerLetter} policies={data.policies} />}
      </Modal>
      {form && data && <DocumentFormModal mode={form} employeeId={employee._id} types={data.types} onDone={done} onClose={() => setForm(null)} />}
      {reviewing && <ReviewModal doc={reviewing} onDone={done} onClose={() => setReviewing(null)} />}
    </>
  );
}

/** HRMS → Documents: what needs attention across everyone HR reaches. */
export function HrmsDocuments() {
  const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<'attention' | 'all'>('attention');
  const [type, setType] = useState('');
  const [data, setData] = useState<DocumentList | null>(null);
  const [error, setError] = useState('');
  const focus = params.get('employee');
  const [person, setPerson] = useState<{ _id: string; name: string } | null>(() => (focus ? { _id: focus, name: 'Employee' } : null));
  const { loading, reload } = useLoad(token ? `${token}:${view}:${type}` : null, async (active) => {
    const r = await employeeDocsApi.list(token!, { view, type });
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load documents');
  });
  const c = data?.counts;
  const close = () => {
    setPerson(null);
    if (focus) setParams({});
    reload();
  };
  return (
    <SectionPage title="Documents" subtitle="Employee documents that need something: expired, expiring, waiting to be checked, or asked for. Types and reminders are in HR settings.">
      <div className="flex flex-wrap items-center gap-3">
        {c && (
          <div className="flex flex-wrap gap-2 text-xs">
            <StatusPill label={`${c.expired} expired`} tone={c.expired ? 'red' : 'slate'} />
            <StatusPill label={`${c.expiring} expiring soon`} tone={c.expiring ? 'amber' : 'slate'} />
            <StatusPill label={`${c.toVerify} to check`} tone={c.toVerify ? 'amber' : 'slate'} />
            <StatusPill label={`${c.requested} asked for`} tone="slate" />
          </div>
        )}
        <div className="ml-auto flex gap-2">
          <Select value={type} onChange={(e) => setType(e.target.value)} aria-label="Type">
            <option value="">All types</option>
            {(data?.types ?? []).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
          <Select value={view} onChange={(e) => setView(e.target.value as 'attention' | 'all')} aria-label="Show">
            <option value="attention">Needs attention</option>
            <option value="all">All documents</option>
          </Select>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto px-4 py-2">
        {!loading && data?.rows.length === 0 && <p className={`${muted} py-3`}>{view === 'attention' ? 'Nothing needs attention.' : 'No documents yet.'}</p>}
        {data && data.rows.length > 0 && (
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left py-2 font-medium">Employee</th>
                <th className="text-left py-2 font-medium">Document</th>
                <th className="text-left py-2 font-medium">Valid</th>
                <th className="text-left py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((d) => {
                const pill = documentPill(d);
                return (
                  <tr key={d._id} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-2 pr-3">
                      <button type="button" className={`${link} font-medium`} onClick={() => setPerson({ _id: d.employee._id, name: d.employee.name })}>
                        {d.employee.name}
                      </button>
                      <p className={muted}>{d.employee.employeeCode}</p>
                    </td>
                    <td className="py-2 pr-3">{docName(d)}</td>
                    <td className="py-2 pr-3 text-xs">{d.status === 'requested' ? (d.dueOn ? `needed by ${day(d.dueOn)}` : '—') : expiryText(d.expiresOn)}</td>
                    <td className="py-2">
                      <StatusPill label={pill.label} tone={pill.tone} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {person && <EmployeeDocumentsModal employee={person} onClose={close} />}
    </SectionPage>
  );
}

/** Me → Documents: your own, and the ones HR asked you for. */
export function MyDocumentsCard() {
  const { token } = useAuth();
  const [data, setData] = useState<{ documents: EmployeeDocument[]; offerLetter: OfferLetterRecord | null; policies: PolicyAcceptanceRecord[] } | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState<EmployeeDocument | null>(null);
  const { reload } = useLoad(token, async (active) => {
    const r = await employeeDocsApi.mine(token!);
    if (!active()) return;
    if (r.success && r.data) setData(r.data);
    else setError(r.message ?? 'Could not load your documents');
  });
  const asked = (data?.documents ?? []).filter((d) => d.status === 'requested');
  const kept = (data?.documents ?? []).filter((d) => d.status !== 'requested');
  return (
    <div className="space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
      {error && (
        <p role="alert" className="text-xs text-rose-500">
          {error}
        </p>
      )}
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      {asked.length > 0 && (
        <div>
          <p className="text-sm font-semibold">HR asked you for</p>
          <DocumentTable
            docs={asked}
            actions={(d) => (
              <button type="button" className={link} onClick={() => setSending(d)}>
                Upload
              </button>
            )}
          />
        </div>
      )}
      <div>
        <p className="text-sm font-semibold">Your documents</p>
        {data && kept.length === 0 && <p className={muted}>None on your record yet.</p>}
        {kept.length > 0 && (
          <DocumentTable
            docs={kept}
            actions={(d) =>
              d.file && (
                <button type="button" className={link} onClick={() => token && void employeeDocsApi.openMine(d._id, token)}>
                  Open
                </button>
              )
            }
          />
        )}
      </div>
      {data && <RecordsFromElsewhere offerLetter={data.offerLetter} policies={data.policies} />}
      {sending && (
        <DocumentFormModal
          mode={{ kind: 'submit', doc: sending }}
          types={[]}
          onDone={(text) => {
            setSending(null);
            setMessage(text);
            reload();
          }}
          onClose={() => setSending(null)}
        />
      )}
    </div>
  );
}
