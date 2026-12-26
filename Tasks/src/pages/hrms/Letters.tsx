import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { hrmsApi, lettersApi, type HrLetter, type HrmsEmployee, type LetterKind, type LetterSettings, type LetterTemplate, type LetterVerification } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { fmtDate } from '../../components/crudFormat';
import { LETTER_FIELDS, LETTER_STATE, LETTER_TONE, kindLabel } from './letterFormat';

/**
 * HR letters (AUT-185): people ask for a letter in Me; HR issues it from a template, signed, with a verification
 * code, and it is saved to the person's documents. Relieving, experience and promotion letters can go out by
 * themselves.
 */

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

/** Me → My profile → Letters. */
export function MyLettersCard() {
  const { token } = useAuth();
  const [kinds, setKinds] = useState<Array<{ kind: LetterKind; name: string }>>([]);
  const [letters, setLetters] = useState<HrLetter[]>([]);
  const [ask, setAsk] = useState<{ kind: LetterKind | ''; purpose: string } | null>(null);
  const [error, setError] = useState('');
  const { reload } = useLoad(token ?? null, async (active) => {
    const r = await lettersApi.mine(token!);
    if (!active() || !r.success || !r.data) return;
    setKinds(r.data.kinds);
    setLetters(r.data.letters);
  });
  if (!token) return null;
  const send = async () => {
    if (!ask?.kind) return setError('Choose a letter');
    if (!ask.purpose.trim()) return setError('Say what the letter is for');
    const r = await lettersApi.request(ask.kind, ask.purpose.trim(), token);
    if (!r.success) return setError(r.message ?? 'Could not send');
    setError('');
    setAsk(null);
    reload();
  };
  const cancel = async (l: HrLetter) => {
    if (!confirm(`Cancel your request for a ${l.title.toLowerCase()}?`)) return;
    const r = await lettersApi.cancel(l._id, token);
    if (!r.success) alert(r.message);
    reload();
  };
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Letters</h2>
        {kinds.length > 0 && <GhostButton onClick={() => (setError(''), setAsk({ kind: kinds[0].kind, purpose: '' }))}>Request a letter</GhostButton>}
      </div>
      {letters.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No letters yet. You can ask HR for an employment certificate, a salary certificate and more.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {letters.map((l) => (
            <li key={l._id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <span className="font-medium">{l.title}</span>
                {l.number && <span className="text-[color:var(--text-muted)]"> · {l.number}</span>}
                <span className="block text-xs text-[color:var(--text-muted)]">
                  {l.purpose ? `For ${l.purpose} · ` : ''}
                  {fmtDate(l.issuedAt ?? l.createdAt)}
                  {l.verificationCode ? ` · Code ${l.verificationCode}` : ''}
                  {l.decisionNote && l.status === 'rejected' ? ` · ${l.decisionNote}` : ''}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <StatusPill label={LETTER_STATE[l.status]} tone={LETTER_TONE[l.status]} />
                {l.status === 'issued' && (
                  <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void lettersApi.openPdf(l._id, false, token)}>
                    Download
                  </button>
                )}
                {l.status === 'requested' && (
                  <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => void cancel(l)}>
                    Cancel
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {ask && (
        <Modal
          title="Request a letter"
          onClose={() => setAsk(null)}
          footer={
            <>
              <GhostButton onClick={() => setAsk(null)}>Close</GhostButton>
              <PrimaryButton onClick={() => void send()}>Send to HR</PrimaryButton>
            </>
          }
        >
          <Field label="Letter">
            <Select value={ask.kind} onChange={(e) => setAsk({ ...ask, kind: e.target.value as LetterKind })}>
              {kinds.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="What it is for">
            <TextInput value={ask.purpose} onChange={(e) => setAsk({ ...ask, purpose: e.target.value })} placeholder="A home loan, a visa application, a new rental…" />
          </Field>
          <ErrorLine text={error} />
        </Modal>
      )}
    </div>
  );
}

type IssueDraft = { letterId?: string; employeeId: string; templateId: string; title: string; body: string; purpose: string; previewed: boolean };

/** HR → Letters: requests to issue, everything issued, templates and who signs. */
export function HrLetters() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.document.manage');
  const [tab, setTab] = useState<'letters' | 'templates' | 'signing'>('letters');
  const [status, setStatus] = useState('requested');
  const [letters, setLetters] = useState<HrLetter[]>([]);
  const [templates, setTemplates] = useState<LetterTemplate[]>([]);
  const [employees, setEmployees] = useState<HrmsEmployee[]>([]);
  const [settings, setSettings] = useState<LetterSettings | null>(null);
  const [stamp, setStamp] = useState<File | null>(null);
  const [draft, setDraft] = useState<IssueDraft | null>(null);
  const [editing, setEditing] = useState<Partial<LetterTemplate> | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { reload } = useLoad(token ? `${token}|${status}` : null, async (active) => {
    const [l, t, s, e] = await Promise.all([lettersApi.list(token!, status === 'all' ? undefined : status), lettersApi.templates(token!), lettersApi.settings(token!), canManage ? hrmsApi.listEmployees(token!) : Promise.resolve(null)]);
    if (!active()) return;
    if (l.success && l.data) setLetters(l.data);
    if (t.success && t.data) setTemplates(t.data);
    if (s.success && s.data) setSettings(s.data);
    if (e?.success && e.data) setEmployees(e.data);
  });
  if (!token) return null;
  const run = async (fn: () => Promise<{ success: boolean; message?: string }>, after?: () => void) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setError('');
    after?.();
    reload();
  };
  const startIssue = (l?: HrLetter) => {
    const t = templates.find((x) => x.kind === l?.kind) ?? templates[0];
    setError('');
    setDraft({ letterId: l?._id, employeeId: l ? (typeof l.employeeId === 'string' ? l.employeeId : l.employeeId._id) : '', templateId: t?._id ?? '', title: t?.name ?? '', body: '', purpose: l?.purpose ?? '', previewed: false });
  };
  const preview = async () => {
    if (!draft) return;
    if (!draft.letterId && !draft.employeeId) return setError('Choose an employee');
    const r = await lettersApi.preview({ letterId: draft.letterId, employeeId: draft.letterId ? undefined : draft.employeeId, templateId: draft.templateId }, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not fill the template');
    setError('');
    setDraft({ ...draft, title: r.data.title, body: r.data.body, previewed: true });
  };
  const issue = () =>
    draft &&
    void run(
      () => lettersApi.issue({ letterId: draft.letterId, employeeId: draft.letterId ? undefined : draft.employeeId, templateId: draft.templateId, title: draft.title, body: draft.body, purpose: draft.purpose || undefined }, token),
      () => setDraft(null)
    );
  const tabs = [
    ['letters', 'Letters'],
    ['templates', 'Templates'],
    ['signing', 'Signing'],
  ] as const;
  return (
    <SectionPage
      title="Letters"
      subtitle="Employment and salary certificates, address proof, visa, experience, relieving and promotion letters, from your templates. Each is signed, has a code anyone can check, and is saved to the person's documents."
      toolbar={canManage && tab === 'letters' ? <PrimaryButton onClick={() => startIssue()}>Issue a letter</PrimaryButton> : undefined}
    >
      <div className="flex gap-2 border-b border-[color:var(--border-subtle)]">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" onClick={() => setTab(id)} className={`px-3 py-2 text-sm ${tab === id ? 'border-b-2 border-[color:var(--accent)] font-semibold' : 'text-[color:var(--text-muted)]'}`}>
            {label}
          </button>
        ))}
      </div>
      <ErrorLine text={draft || editing ? '' : error} />
      {tab === 'letters' && (
        <>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Show" className="max-w-xs">
            <option value="requested">Asked for</option>
            <option value="issued">Issued</option>
            <option value="rejected">Turned down</option>
            <option value="revoked">Withdrawn</option>
            <option value="all">All</option>
          </Select>
          <div className="overflow-x-auto rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                  <th className="px-3 py-2 font-medium">Employee</th>
                  <th className="px-3 py-2 font-medium">Letter</th>
                  <th className="px-3 py-2 font-medium">Purpose</th>
                  <th className="px-3 py-2 font-medium">Date</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {letters.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-5 text-center text-[color:var(--text-muted)]">
                      Nothing here.
                    </td>
                  </tr>
                )}
                {letters.map((l) => (
                  <tr key={l._id} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
                    <td className="px-3 py-2">{nameOf(l.employeeId, 'Employee')}</td>
                    <td className="px-3 py-2">
                      {l.title}
                      {l.number && <span className="block text-xs text-[color:var(--text-muted)]">{l.number}{l.verificationCode ? ` · code ${l.verificationCode}` : ''}{l.auto ? ' · automatic' : ''}</span>}
                    </td>
                    <td className="px-3 py-2 text-[color:var(--text-muted)]">{l.purpose ?? '—'}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{fmtDate(l.issuedAt ?? l.createdAt)}</td>
                    <td className="px-3 py-2">
                      <StatusPill label={LETTER_STATE[l.status]} tone={LETTER_TONE[l.status]} />
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      {(l.status === 'issued' || l.status === 'revoked') && (
                        <button type="button" className="text-xs text-[color:var(--accent)] hover:underline mr-3" onClick={() => void lettersApi.openPdf(l._id, true, token)}>
                          PDF
                        </button>
                      )}
                      {canManage && l.status === 'requested' && (
                        <>
                          <button type="button" className="text-xs text-emerald-600 hover:underline mr-3" onClick={() => startIssue(l)}>
                            Issue
                          </button>
                          <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => { const note = prompt('Why? The employee sees this.'); if (note !== null) void run(() => lettersApi.reject(l._id, note, token)); }}>
                            Turn down
                          </button>
                        </>
                      )}
                      {canManage && l.status === 'issued' && (
                        <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => { const why = prompt('Why is this letter withdrawn? Its code will stop checking out.'); if (why) void run(() => lettersApi.revoke(l._id, why, token)); }}>
                          Withdraw
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === 'templates' && (
        <div className="space-y-3">
          {canManage && <GhostButton onClick={() => (setError(''), setEditing({ kind: 'other', name: '', body: '', requestable: false, autoOn: null }))}>New template</GhostButton>}
          <div className="grid gap-3 md:grid-cols-2">
            {templates.map((t) => (
              <div key={t._id} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm">{t.name}</span>
                  {canManage && (
                    <span className="flex gap-3">
                      <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => (setError(''), setEditing(t))}>
                        Edit
                      </button>
                      <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => confirm(`Archive ${t.name}?`) && void run(() => lettersApi.archiveTemplate(t._id, token))}>
                        Archive
                      </button>
                    </span>
                  )}
                </div>
                <p className="text-xs text-[color:var(--text-muted)]">
                  {kindLabel(t.kind)}
                  {t.requestable ? ' · people can ask for it in Me' : ''}
                  {t.autoOn === 'exit' ? ' · issued automatically on exit' : t.autoOn === 'promotion' ? ' · issued automatically on promotion' : ''}
                </p>
                <p className="text-xs whitespace-pre-line line-clamp-4 text-[color:var(--text-muted)]">{t.body}</p>
              </div>
            ))}
          </div>
        </div>
      )}
      {tab === 'signing' && settings && (
        <div className="max-w-lg space-y-3 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
          <p className="text-xs text-[color:var(--text-muted)]">Automatic letters go out only once a signatory is set here.</p>
          <Field label="Signatory name">
            <TextInput value={settings.signatoryName} disabled={!canManage} onChange={(e) => setSettings({ ...settings, signatoryName: e.target.value })} />
          </Field>
          <Field label="Signatory title">
            <TextInput value={settings.signatoryTitle} disabled={!canManage} onChange={(e) => setSettings({ ...settings, signatoryTitle: e.target.value })} placeholder="HR Manager" />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings.typedSignature} disabled={!canManage} onChange={(e) => setSettings({ ...settings, typedSignature: e.target.checked })} />
            Show the signatory's name as a typed signature
          </label>
          <Field label={settings.hasStamp ? 'Stamp or signature picture (one is set; choose a file to replace it)' : 'Stamp or signature picture (JPEG, optional)'}>
            <input type="file" accept="image/jpeg" disabled={!canManage} onChange={(e) => setStamp(e.target.files?.[0] ?? null)} className="text-sm" />
          </Field>
          {canManage && (
            <div className="flex gap-2">
              <PrimaryButton disabled={busy} onClick={() => void run(() => lettersApi.saveSettings(settings, stamp, token), () => setStamp(null))}>
                Save
              </PrimaryButton>
              {settings.hasStamp && <GhostButton onClick={() => void run(() => lettersApi.saveSettings({ ...settings, removeStamp: true }, null, token))}>Remove picture</GhostButton>}
            </div>
          )}
        </div>
      )}
      {draft && (
        <Modal
          wide
          title={draft.letterId ? 'Issue the letter asked for' : 'Issue a letter'}
          onClose={() => setDraft(null)}
          footer={
            <>
              <GhostButton onClick={() => setDraft(null)}>Close</GhostButton>
              {draft.previewed ? (
                <PrimaryButton disabled={busy} onClick={issue}>
                  Sign and issue
                </PrimaryButton>
              ) : (
                <PrimaryButton onClick={() => void preview()}>Fill in</PrimaryButton>
              )}
            </>
          }
        >
          {!draft.letterId && (
            <Field label="Employee">
              <Select value={draft.employeeId} onChange={(e) => setDraft({ ...draft, employeeId: e.target.value, previewed: false })}>
                <option value="">Choose…</option>
                {employees.map((e) => (
                  <option key={e._id} value={e._id}>
                    {e.name} ({e.employeeCode})
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Template">
            <Select value={draft.templateId} onChange={(e) => setDraft({ ...draft, templateId: e.target.value, previewed: false })}>
              {templates.map((t) => (
                <option key={t._id} value={t._id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
          {!draft.letterId && (
            <Field label="Purpose (optional)">
              <TextInput value={draft.purpose} onChange={(e) => setDraft({ ...draft, purpose: e.target.value })} />
            </Field>
          )}
          {draft.previewed && (
            <>
              <Field label="Title">
                <TextInput value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
              </Field>
              <Field label="Text (you can adjust it before issuing)">
                <TextArea rows={12} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
              </Field>
              {!settings?.signatoryName && <p className="text-xs text-amber-600">No signatory is set yet, so the letter is signed as Authorised signatory. Set one under Signing.</p>}
            </>
          )}
          <ErrorLine text={error} />
        </Modal>
      )}
      {editing && (
        <Modal
          wide
          title={editing._id ? `Edit ${editing.name}` : 'New template'}
          onClose={() => setEditing(null)}
          footer={
            <>
              <GhostButton onClick={() => setEditing(null)}>Close</GhostButton>
              <PrimaryButton disabled={busy} onClick={() => void run(() => lettersApi.saveTemplate(editing, token), () => setEditing(null))}>
                Save
              </PrimaryButton>
            </>
          }
        >
          <Field label="Name">
            <TextInput value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </Field>
          <Field label="Type">
            <Select value={editing.kind} onChange={(e) => setEditing({ ...editing, kind: e.target.value as LetterKind })}>
              {(['employment', 'salary_certificate', 'address_proof', 'visa', 'experience', 'relieving', 'promotion', 'other'] as LetterKind[]).map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Text">
            <TextArea rows={12} value={editing.body ?? ''} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
          </Field>
          <p className="text-xs text-[color:var(--text-muted)]">
            Fields: {LETTER_FIELDS.map((f) => `{{${f}}}`).join(' ')}. A blank line starts a new paragraph and **text** is bold. Pay fields need salary or payroll rights.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={Boolean(editing.requestable)} onChange={(e) => setEditing({ ...editing, requestable: e.target.checked })} />
            People can ask for this letter in Me
          </label>
          <Field label="Issue automatically">
            <Select value={editing.autoOn ?? ''} onChange={(e) => setEditing({ ...editing, autoOn: (e.target.value || null) as LetterTemplate['autoOn'] })}>
              <option value="">No</option>
              <option value="exit">When someone's exit completes</option>
              <option value="promotion">When a promotion is applied</option>
            </Select>
          </Field>
          <ErrorLine text={error} />
        </Modal>
      )}
    </SectionPage>
  );
}

/** /careers/:slug/verify/:code: anyone checks a letter. Shows only who issued it, to whom, what and when. */
export function PublicLetterCheck() {
  const { slug = '', code = '' } = useParams<{ slug: string; code: string }>();
  const [result, setResult] = useState<LetterVerification | null>(null);
  useLoad(`${slug}|${code}`, async (active) => {
    const r = await lettersApi.verify(slug, code);
    if (active()) setResult(r.success && r.data ? r.data : { valid: false });
  });
  return (
    <div className="min-h-screen bg-[color:var(--bg-page)] text-[color:var(--text-primary)] flex items-start justify-center px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3">
        <h1 className="text-lg font-bold">Letter check</h1>
        <p className="text-xs text-[color:var(--text-muted)]">Code {code.toUpperCase()}</p>
        {!result ? (
          <p className="text-sm text-[color:var(--text-muted)]">Checking…</p>
        ) : result.valid ? (
          <>
            <StatusPill label="Genuine" tone="green" />
            <dl className="text-sm space-y-1">
              <div><dt className="inline text-[color:var(--text-muted)]">Issued by: </dt><dd className="inline font-medium">{result.company}</dd></div>
              <div><dt className="inline text-[color:var(--text-muted)]">Letter: </dt><dd className="inline font-medium">{result.letter} ({result.number})</dd></div>
              <div><dt className="inline text-[color:var(--text-muted)]">Issued to: </dt><dd className="inline font-medium">{result.name}</dd></div>
              <div><dt className="inline text-[color:var(--text-muted)]">Issued on: </dt><dd className="inline font-medium">{fmtDate(result.issuedOn)}</dd></div>
            </dl>
            <p className="text-xs text-[color:var(--text-muted)]">Compare these with the letter you have. No other details are shown here.</p>
          </>
        ) : result.withdrawn ? (
          <>
            <StatusPill label="Withdrawn" tone="red" />
            <p className="text-sm">{result.company} has withdrawn this letter, so it should not be relied on.</p>
          </>
        ) : (
          <>
            <StatusPill label="Not found" tone="red" />
            <p className="text-sm">No letter matches this code. Check that it was typed correctly.</p>
          </>
        )}
      </div>
    </div>
  );
}
