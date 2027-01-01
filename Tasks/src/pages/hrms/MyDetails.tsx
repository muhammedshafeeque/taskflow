import { useState } from 'react';
import PostalCodeField from '../../components/PostalCodeField';
import { findCountry, useCountries } from '../../components/placesData';
import PhoneField from '../../components/PhoneField';
import { useAuth } from '../../contexts/useAuth';
import { myDetailsApi, type DetailChange, type DetailSection, type DetailValues, type MyDetailsData } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput, inputClass } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { fmtDate } from '../../components/crudFormat';
import { CHANGE_STATE, CHANGE_TONE, MODE_LABEL, SECTION_LABEL, SECTION_ORDER, changeWho, valueText } from './myDetailsFormat';

/**
 * My details (AUT-184): people keep their own phone, personal email, emergency contact, address, marital status,
 * legal name, ID numbers and bank account up to date. Some save at once, some wait for HR, and a bank account change
 * needs proof and an approval. HR sees what waits in HR → Detail changes.
 */

const ROUTING = [
  { value: 'ifsc', label: 'IFSC' },
  { value: 'sort_code', label: 'Sort code' },
  { value: 'aba', label: 'Routing number (ABA)' },
  { value: 'bsb', label: 'BSB' },
  { value: 'swift', label: 'SWIFT / BIC' },
  { value: 'other', label: 'Other' },
];
const MARITAL = ['', 'single', 'married', 'divorced', 'widowed', 'separated', 'other'];

type Draft = { section: DetailSection; text: string; contact: { name: string; relationship: string; phone: string }; address: { line1: string; line2: string; city: string; state: string; postalCode: string; country: string }; ids: Array<{ type: string; number: string }>; bank: { accountName: string; accountNumber: string; iban: string; routingType: string; routingCode: string; bankName: string; branch: string }; reason: string; file: File | null };

function draftFor(section: DetailSection, d: DetailValues): Draft {
  return {
    section,
    text: section === 'phone' || section === 'personalEmail' || section === 'legalName' || section === 'maritalStatus' ? String(d[section] ?? '') : '',
    contact: d.emergencyContact ?? { name: '', relationship: '', phone: '' },
    address: d.address ?? { line1: '', line2: '', city: '', state: '', postalCode: '', country: '' },
    // Stored numbers come back masked, so the person types each one again.
    ids: d.idNumbers.length ? d.idNumbers.map((x) => ({ type: x.type, number: '' })) : [{ type: '', number: '' }],
    bank: { accountName: d.bank?.accountName ?? '', accountNumber: '', iban: '', routingType: d.bank?.routingType ?? 'ifsc', routingCode: '', bankName: '', branch: '' },
    reason: '',
    file: null,
  };
}

function valueOf(d: Draft): unknown {
  switch (d.section) {
    case 'emergencyContact':
      return d.contact;
    case 'address':
      return d.address;
    case 'idNumbers':
      return d.ids.filter((x) => x.type.trim() || x.number.trim());
    case 'bank':
      return d.bank;
    default:
      return d.text;
  }
}

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

function HistoryTable({ list, who, token, cancel }: { list: DetailChange[]; who: 'me' | 'hr'; token: string; cancel?: (c: DetailChange) => void }) {
  if (!list.length) return <p className="text-sm text-[color:var(--text-muted)]">No changes yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            <th className="px-3 py-2 font-medium">When</th>
            <th className="px-3 py-2 font-medium">Detail</th>
            <th className="px-3 py-2 font-medium">From → to</th>
            <th className="px-3 py-2 font-medium">By</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {list.map((c) => (
            <tr key={c._id} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
              <td className="px-3 py-2 whitespace-nowrap">{fmtDate(c.createdAt)}</td>
              <td className="px-3 py-2">{SECTION_LABEL[c.section]}</td>
              <td className="px-3 py-2 max-w-[320px]">
                <span className="text-[color:var(--text-muted)]">{c.from}</span> → {c.to}
                {c.nearPayroll && <span className="block text-xs text-amber-600">{c.nearPayroll}</span>}
                {c.proof && (
                  <button type="button" className="block text-xs text-[color:var(--accent)] hover:underline" onClick={() => void myDetailsApi.openProof(c._id, who === 'hr', token)}>
                    {c.proof.originalName ?? 'Proof'}
                  </button>
                )}
              </td>
              <td className="px-3 py-2 text-[color:var(--text-muted)]">{changeWho(c)}</td>
              <td className="px-3 py-2">
                <StatusPill label={CHANGE_STATE[c.state]} tone={CHANGE_TONE[c.state]} />
              </td>
              <td className="px-3 py-2 text-right">
                {cancel && c.state === 'pending' && (
                  <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => cancel(c)}>
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EditForm({ draft, set }: { draft: Draft; set: (d: Draft) => void }) {
  const { token } = useAuth();
  const countries = useCountries(token);
  const countryCode = findCountry(countries, draft.address.country)?.iso2 ?? '';
  const s = draft.section;
  if (s === 'emergencyContact') {
    const c = draft.contact;
    return (
      <>
        <Field label="Name">
          <TextInput value={c.name} onChange={(e) => set({ ...draft, contact: { ...c, name: e.target.value } })} />
        </Field>
        <Field label="Relationship">
          <TextInput value={c.relationship} onChange={(e) => set({ ...draft, contact: { ...c, relationship: e.target.value } })} placeholder="Brother, partner, friend…" />
        </Field>
        <Field label="Phone">
          <PhoneField token={token} value={c.phone} onChange={(phone) => set({ ...draft, contact: { ...c, phone } })} inputClass={inputClass} />
        </Field>
      </>
    );
  }
  if (s === 'address') {
    const a = draft.address;
    const line = (k: keyof typeof a, label: string) => (
      <Field key={k} label={label}>
        <TextInput value={a[k]} onChange={(e) => set({ ...draft, address: { ...a, [k]: e.target.value } })} />
      </Field>
    );
    // The postal code suggests the city and state where the country's codes are loaded (AUT-363).
    const postal = (
      <Field key="postalCode" label="Postal code">
        <PostalCodeField
          token={token}
          country={countryCode}
          value={a.postalCode}
          inputClass={inputClass}
          onChange={(postalCode) => set({ ...draft, address: { ...a, postalCode } })}
          onPick={(p) => set({ ...draft, address: { ...a, city: p.place, ...(p.region ? { state: p.region } : {}) } })}
        />
      </Field>
    );
    return <>{[line('line1', 'Address line 1'), line('line2', 'Address line 2'), line('country', 'Country'), postal, line('city', 'City'), line('state', 'State or region')]}</>;
  }
  if (s === 'idNumbers') {
    return (
      <>
        <p className="text-xs text-[color:var(--text-muted)]">Type each number in full. Only the last four characters are shown afterwards.</p>
        {draft.ids.map((x, i) => (
          <div key={i} className="grid grid-cols-2 gap-2">
            <TextInput aria-label="ID type" placeholder="Type, like PAN or passport" value={x.type} onChange={(e) => set({ ...draft, ids: draft.ids.map((y, j) => (j === i ? { ...y, type: e.target.value } : y)) })} />
            <TextInput aria-label="ID number" placeholder="Number" value={x.number} onChange={(e) => set({ ...draft, ids: draft.ids.map((y, j) => (j === i ? { ...y, number: e.target.value } : y)) })} />
          </div>
        ))}
        <GhostButton type="button" onClick={() => set({ ...draft, ids: [...draft.ids, { type: '', number: '' }] })}>
          Add another ID
        </GhostButton>
      </>
    );
  }
  if (s === 'bank') {
    const b = draft.bank;
    const line = (k: keyof typeof b, label: string) => (
      <Field key={k} label={label}>
        <TextInput value={b[k]} onChange={(e) => set({ ...draft, bank: { ...b, [k]: e.target.value } })} />
      </Field>
    );
    return (
      <>
        {line('accountName', 'Name on the account')}
        {line('accountNumber', 'Account number')}
        <Field label="Bank code type">
          <Select value={b.routingType} onChange={(e) => set({ ...draft, bank: { ...b, routingType: e.target.value } })}>
            {ROUTING.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
        {line('routingCode', 'Bank code')}
        {line('iban', 'IBAN (if your bank uses one)')}
        {line('bankName', 'Bank')}
        {line('branch', 'Branch')}
        <Field label="Proof of the new account">
          <input type="file" accept=".pdf,image/*" onChange={(e) => set({ ...draft, file: e.target.files?.[0] ?? null })} className="text-sm" />
        </Field>
        <p className="text-xs text-[color:var(--text-muted)]">A bank statement or a cancelled cheque. Your pay keeps going to the current account until HR approves the change.</p>
      </>
    );
  }
  if (s === 'maritalStatus') {
    return (
      <Field label="Marital status">
        <Select value={draft.text} onChange={(e) => set({ ...draft, text: e.target.value })}>
          {MARITAL.map((m) => (
            <option key={m} value={m}>
              {m ? m[0].toUpperCase() + m.slice(1) : 'Prefer not to say'}
            </option>
          ))}
        </Select>
      </Field>
    );
  }
  if (s === 'phone') {
    return (
      <Field label={SECTION_LABEL[s]}>
        <PhoneField token={token} value={draft.text} onChange={(text) => set({ ...draft, text })} inputClass={inputClass} />
      </Field>
    );
  }
  return (
    <Field label={SECTION_LABEL[s]}>
      <TextInput value={draft.text} onChange={(e) => set({ ...draft, text: e.target.value })} type={s === 'personalEmail' ? 'email' : 'text'} />
    </Field>
  );
}

/** Me → My profile → My details. */
export function MyDetailsCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyDetailsData | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { reload } = useLoad(token ?? null, async (active) => {
    const r = await myDetailsApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!data || !token) return null;
  const pending = new Set(data.changes.filter((c) => c.state === 'pending').map((c) => c.section));
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    const r = await myDetailsApi.change(draft.section, valueOf(draft), draft.reason.trim(), draft.file, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setError('');
    setDraft(null);
    reload();
  };
  const cancel = async (c: DetailChange) => {
    if (!confirm(`Cancel your ${SECTION_LABEL[c.section].toLowerCase()} change?`)) return;
    const r = await myDetailsApi.cancel(c._id, token);
    if (!r.success) alert(r.message);
    reload();
  };
  const mode = draft ? data.policy[draft.section] : 'direct';
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4">
      <h2 className="text-sm font-semibold">My details</h2>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
        {SECTION_ORDER.map((s) => (
          <div key={s} className="flex items-start justify-between gap-3 border-b border-[color:var(--border-subtle)] py-1.5">
            <dt className="text-[color:var(--text-muted)]">
              {SECTION_LABEL[s]}
              <span className="block text-[11px]">{pending.has(s) ? 'Change waiting for HR' : MODE_LABEL[data.policy[s]]}</span>
            </dt>
            <dd className="text-right">
              <span className="font-medium">{valueText(s, data.details) || '—'}</span>
              {data.policy[s] !== 'hr_only' && !pending.has(s) && (
                <button type="button" className="block ml-auto text-xs text-[color:var(--accent)] hover:underline" onClick={() => (setError(''), setDraft(draftFor(s, data.details)))}>
                  Change
                </button>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">History</h3>
      <HistoryTable list={data.changes} who="me" token={token} cancel={cancel} />
      {draft && (
        <Modal
          title={`Change ${SECTION_LABEL[draft.section].toLowerCase()}`}
          onClose={() => setDraft(null)}
          footer={
            <>
              <GhostButton onClick={() => setDraft(null)}>Close</GhostButton>
              <PrimaryButton disabled={busy} onClick={() => void save()}>
                {mode === 'direct' ? 'Save' : 'Send to HR'}
              </PrimaryButton>
            </>
          }
        >
          <EditForm draft={draft} set={setDraft} />
          {mode !== 'direct' && (
            <Field label="Note for HR (optional)">
              <TextArea rows={2} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
            </Field>
          )}
          <p className="text-xs text-[color:var(--text-muted)]">{mode === 'direct' ? 'This saves at once.' : 'HR approves this before it changes your record.'}</p>
          <ErrorLine text={error} />
        </Modal>
      )}
    </div>
  );
}

/** HR → Detail changes: what waits for approval, and the history. */
export function HrDetailChanges() {
  const { token, user } = useAuth();
  const canDecide = canAny(user, 'taskflow.hr.employee.update', 'taskflow.hr.salary.manage', 'taskflow.hr.payroll.manage');
  const [state, setState] = useState('pending');
  const [list, setList] = useState<DetailChange[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const { reload } = useLoad(token ? `${token}|${state}` : null, async (active) => {
    const r = await myDetailsApi.list(token!, state);
    if (active() && r.success && r.data) setList(r.data);
  });
  const decide = async (c: DetailChange, status: 'approved' | 'rejected') => {
    if (!token) return;
    const note = status === 'rejected' ? prompt('Why? The employee sees this.') ?? undefined : undefined;
    if (status === 'rejected' && note === undefined) return;
    setBusy(c._id);
    const r = await myDetailsApi.decide(c._id, status, token, note);
    setBusy('');
    if (!r.success) return setError(r.message ?? 'Could not save');
    setError('');
    reload();
  };
  return (
    <SectionPage
      title="Detail changes"
      subtitle="Changes people asked for from Me: address, legal name, ID numbers, bank accounts. Bank changes close to payroll are flagged; nobody approves their own."
      toolbar={
        <Select value={state} onChange={(e) => setState(e.target.value)} aria-label="Show">
          <option value="pending">Waiting</option>
          <option value="applied">Saved</option>
          <option value="rejected">Rejected</option>
          <option value="all">All</option>
        </Select>
      }
    >
      <ErrorLine text={error} />
      <div className="overflow-x-auto rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
              <th className="px-3 py-2 font-medium">Employee</th>
              <th className="px-3 py-2 font-medium">Detail</th>
              <th className="px-3 py-2 font-medium">From → to</th>
              <th className="px-3 py-2 font-medium">Asked</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {list.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-5 text-center text-[color:var(--text-muted)]">
                  Nothing here.
                </td>
              </tr>
            )}
            {list.map((c) => (
              <tr key={c._id} className="border-b border-[color:var(--border-subtle)] last:border-0 align-top">
                <td className="px-3 py-2">{nameOf(c.employeeId, 'Employee')}</td>
                <td className="px-3 py-2">{SECTION_LABEL[c.section]}</td>
                <td className="px-3 py-2 max-w-[340px]">
                  <span className="text-[color:var(--text-muted)]">{c.from}</span> → {c.to}
                  {c.reason && <span className="block text-xs text-[color:var(--text-muted)]">{c.reason}</span>}
                  {c.nearPayroll && <span className="block text-xs font-medium text-amber-600">Close to payroll: {c.nearPayroll}</span>}
                  {c.proof && token && (
                    <button type="button" className="block text-xs text-[color:var(--accent)] hover:underline" onClick={() => void myDetailsApi.openProof(c._id, true, token)}>
                      {c.proof.originalName ?? 'Proof'}
                    </button>
                  )}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{fmtDate(c.createdAt)}</td>
                <td className="px-3 py-2">
                  <StatusPill label={CHANGE_STATE[c.state]} tone={CHANGE_TONE[c.state]} />
                  {c.state !== 'pending' && <span className="block text-xs text-[color:var(--text-muted)]">{changeWho(c)}</span>}
                </td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  {canDecide && c.state === 'pending' && (
                    <>
                      <button type="button" disabled={busy === c._id} className="text-xs text-emerald-600 hover:underline mr-3" onClick={() => void decide(c, 'approved')}>
                        Approve
                      </button>
                      <button type="button" disabled={busy === c._id} className="text-xs text-rose-500 hover:underline" onClick={() => void decide(c, 'rejected')}>
                        Reject
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionPage>
  );
}
