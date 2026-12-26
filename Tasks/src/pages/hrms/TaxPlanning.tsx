import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { taxApi, type MyTax, type TaxDeclaration, type TaxItem, type TaxRegime, type TaxSection, type TaxYear } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { nameOf } from '../../components/moduleFormat';
import { ITEM_STATE, ITEM_TONE, bandsToText, showHtml, textToBands, windowText } from './taxFormat';

/**
 * Tax planning (AUT-186): people declare what they plan to claim per section and send proofs; HR checks them; payroll
 * uses the declared amounts (then only the verified ones) to work out each month's income tax.
 */

const fmt = (n?: number | null) => (n === null || n === undefined ? '—' : Math.round(n).toLocaleString());

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

type Row = { _id?: string; section: string; description: string; declared: string; landlordName: string; landlordTaxId: string; landlordAddress: string; monthlyRent: string; locked: boolean };
const rowOf = (i: TaxItem): Row => ({
  _id: i._id,
  section: i.section,
  description: i.description,
  declared: String(i.declared ?? ''),
  landlordName: i.landlord?.name ?? '',
  landlordTaxId: i.landlord?.taxId ?? '',
  landlordAddress: i.landlord?.address ?? '',
  monthlyRent: i.landlord?.monthlyRent ? String(i.landlord.monthlyRent) : '',
  locked: i.status === 'verified' || i.status === 'rejected' || i.proofs.length > 0,
});

/** Me → Payslips → Tax planning. */
export function MyTaxCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyTax | null>(null);
  const [edit, setEdit] = useState<{ yearId: string; regime: string; rows: Row[] } | null>(null);
  const [proof, setProof] = useState<{ yearId: string; item: TaxItem; amount: string; file: File | null } | null>(null);
  const [error, setError] = useState('');
  const { reload } = useLoad(token ?? null, async (active) => {
    const r = await taxApi.mine(token!);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!token || !data || data.years.length === 0) return null;
  const save = async () => {
    if (!edit) return;
    const items = edit.rows
      .filter((r) => !r.locked && (r.declared || r.description))
      .map((r) => ({ _id: r._id, section: r.section, description: r.description, declared: Number(r.declared) || 0, landlord: r.landlordName ? { name: r.landlordName, taxId: r.landlordTaxId, address: r.landlordAddress, monthlyRent: Number(r.monthlyRent) || 0 } : null }));
    const res = await taxApi.declare(edit.yearId, { regime: edit.regime, items }, token);
    if (!res.success) return setError(res.message ?? 'Could not save');
    setError('');
    setEdit(null);
    reload();
  };
  const sendProof = async () => {
    if (!proof?.file) return setError('Attach the proof');
    const res = await taxApi.proof(proof.yearId, proof.item._id, proof.amount, proof.file, token);
    if (!res.success) return setError(res.message ?? 'Could not upload');
    setError('');
    setProof(null);
    reload();
  };
  const statement = async (yearId: string) => {
    const r = await taxApi.myStatement(yearId, token);
    if (r.success && r.data) showHtml(r.data.html);
    else alert(r.message);
  };
  const p = data.latestProjection;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4">
      <h2 className="text-sm font-semibold">Tax planning</h2>
      {p?.annualTax !== undefined && (
        <p className="text-sm">
          From your {p.period} payslip: tax for {p.taxYear} is {fmt(p.annualTax)} on a projected taxable income of {fmt(p.taxable)}, with {fmt(p.deductions)} in deductions counted. {fmt(p.thisMonth)} was taken that month.
        </p>
      )}
      {data.years.map((y) => {
        const d = y.declaration;
        const regime = y.regimes.find((r) => r.code === (d?.regime || y.defaultRegime));
        return (
          <div key={y._id} className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium text-sm">{y.label}</span>
                <span className="block text-xs text-[color:var(--text-muted)]">
                  Declarations {windowText(y.declarationOpens, y.declarationCloses)} · Proofs {windowText(y.proofOpens, y.proofCloses)}
                </span>
              </div>
              <div className="flex gap-2">
                {y.canDeclare && (
                  <GhostButton onClick={() => (setError(''), setEdit({ yearId: y._id, regime: d?.regime || y.defaultRegime, rows: d?.items.length ? d.items.map(rowOf) : [{ section: y.sections[0]?.code ?? '', description: '', declared: '', landlordName: '', landlordTaxId: '', landlordAddress: '', monthlyRent: '', locked: false }] }))}>
                    {d ? 'Change declaration' : 'Declare'}
                  </GhostButton>
                )}
                <GhostButton onClick={() => void statement(y._id)}>Yearly statement</GhostButton>
              </div>
            </div>
            {d ? (
              <>
                <p className="text-xs text-[color:var(--text-muted)]">Regime: {regime?.name ?? d.regime}{regime && !regime.allowsSections ? ' (no sections count under it)' : ''}</p>
                <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
                  {d.items.map((i) => (
                    <li key={i._id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <span>
                        {y.sections.find((s) => s.code === i.section)?.name ?? i.section}
                        {i.description && <span className="text-[color:var(--text-muted)]"> · {i.description}</span>}
                        <span className="block text-xs text-[color:var(--text-muted)]">
                          Declared {fmt(i.declared)}
                          {i.status === 'verified' ? ` · accepted ${fmt(i.verifiedAmount)}` : ''}
                          {i.reviewNote ? ` · ${i.reviewNote}` : ''}
                        </span>
                      </span>
                      <span className="flex items-center gap-3">
                        <StatusPill label={ITEM_STATE[i.status]} tone={ITEM_TONE[i.status]} />
                        {i.proofs.map((f, n) => (
                          <button key={n} type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void taxApi.openProof(d._id, i._id, n, false, token)}>
                            {f.originalName ?? 'Proof'}
                          </button>
                        ))}
                        {y.canProve && i.status !== 'verified' && (
                          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => (setError(''), setProof({ yearId: y._id, item: i, amount: String(i.declared), file: null }))}>
                            {i.proofs.length ? 'Send another proof' : 'Send proof'}
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-xs text-[color:var(--text-muted)]">Nothing declared yet{y.canDeclare ? '' : ', and declarations are not open now'}. Until you declare, payroll works out tax with no deductions under the {y.regimes.find((r) => r.code === y.defaultRegime)?.name ?? 'default'} regime.</p>
            )}
          </div>
        );
      })}
      {edit && (() => {
        const y = data.years.find((x) => x._id === edit.yearId)!;
        const regime = y.regimes.find((r) => r.code === edit.regime);
        const set = (i: number, patch: Partial<Row>) => setEdit({ ...edit, rows: edit.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
        return (
          <Modal
            wide
            title={`Tax declaration for ${y.label}`}
            onClose={() => setEdit(null)}
            footer={
              <>
                <GhostButton onClick={() => setEdit(null)}>Close</GhostButton>
                <PrimaryButton onClick={() => void save()}>Save declaration</PrimaryButton>
              </>
            }
          >
            {y.regimes.length > 1 && (
              <Field label="Regime">
                <Select value={edit.regime} onChange={(e) => setEdit({ ...edit, regime: e.target.value })}>
                  {y.regimes.map((r) => (
                    <option key={r.code} value={r.code}>
                      {r.name}
                      {!r.allowsSections ? ' (no deductions)' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {regime && !regime.allowsSections && <p className="text-xs text-amber-600">Under this regime the amounts below don't lower your tax.</p>}
            {edit.rows.map((r, i) => {
              const s = y.sections.find((x) => x.code === r.section);
              return (
                <div key={i} className="space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3">
                  {r.locked && <p className="text-xs text-[color:var(--text-muted)]">This item has a proof or was checked, so it stays as it is.</p>}
                  <div className="grid gap-2 sm:grid-cols-3">
                    <Select aria-label="Section" value={r.section} disabled={r.locked} onChange={(e) => set(i, { section: e.target.value })}>
                      {y.sections.map((x) => (
                        <option key={x.code} value={x.code}>
                          {x.name}
                          {x.limit ? ` (up to ${fmt(x.limit)})` : ''}
                        </option>
                      ))}
                    </Select>
                    <TextInput aria-label="What" placeholder="What, like provident fund" value={r.description} disabled={r.locked} onChange={(e) => set(i, { description: e.target.value })} />
                    <TextInput aria-label="Amount for the year" placeholder="Amount for the year" inputMode="decimal" value={r.declared} disabled={r.locked} onChange={(e) => set(i, { declared: e.target.value })} />
                  </div>
                  {s?.help && <p className="text-xs text-[color:var(--text-muted)]">{s.help}</p>}
                  {s?.needsLandlord && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <TextInput aria-label="Landlord name" placeholder="Landlord's name" value={r.landlordName} disabled={r.locked} onChange={(e) => set(i, { landlordName: e.target.value })} />
                      <TextInput aria-label="Landlord tax number" placeholder="Landlord's tax number (if needed)" value={r.landlordTaxId} disabled={r.locked} onChange={(e) => set(i, { landlordTaxId: e.target.value })} />
                      <TextInput aria-label="Rented address" placeholder="Rented address" value={r.landlordAddress} disabled={r.locked} onChange={(e) => set(i, { landlordAddress: e.target.value })} />
                      <TextInput aria-label="Monthly rent" placeholder="Monthly rent" inputMode="decimal" value={r.monthlyRent} disabled={r.locked} onChange={(e) => set(i, { monthlyRent: e.target.value })} />
                    </div>
                  )}
                  {!r.locked && (
                    <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => setEdit({ ...edit, rows: edit.rows.filter((_, j) => j !== i) })}>
                      Remove
                    </button>
                  )}
                </div>
              );
            })}
            <GhostButton onClick={() => setEdit({ ...edit, rows: [...edit.rows, { section: y.sections[0]?.code ?? '', description: '', declared: '', landlordName: '', landlordTaxId: '', landlordAddress: '', monthlyRent: '', locked: false }] })}>
              Add an item
            </GhostButton>
            <ErrorLine text={error} />
          </Modal>
        );
      })()}
      {proof && (
        <Modal
          title="Send a proof"
          onClose={() => setProof(null)}
          footer={
            <>
              <GhostButton onClick={() => setProof(null)}>Close</GhostButton>
              <PrimaryButton onClick={() => void sendProof()}>Send to HR</PrimaryButton>
            </>
          }
        >
          <Field label="Amount on the proof">
            <TextInput inputMode="decimal" value={proof.amount} onChange={(e) => setProof({ ...proof, amount: e.target.value })} />
          </Field>
          <Field label="Proof (receipt, statement, rent receipt)">
            <input type="file" accept=".pdf,image/*" onChange={(e) => setProof({ ...proof, file: e.target.files?.[0] ?? null })} className="text-sm" />
          </Field>
          <ErrorLine text={error} />
        </Modal>
      )}
    </div>
  );
}

const blankYear = (): Partial<TaxYear> => ({
  label: '',
  startPeriod: '',
  taxRuleCode: 'TDS',
  taxIdType: '',
  active: true,
  regimes: [{ code: 'standard', name: 'Standard', bands: [{ from: 0, to: null, rate: 0 }], standardDeduction: 0, allowsSections: true, cessPercent: 0 }],
  defaultRegime: 'standard',
  sections: [],
});
const day = (v?: string | null) => (v ? v.slice(0, 10) : '');

/** HR → Tax planning: set up the year, check proofs, statements and the export. */
export function HrTaxPlanning() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.hr.payroll.manage');
  const [years, setYears] = useState<TaxYear[]>([]);
  const [yearId, setYearId] = useState('');
  const [status, setStatus] = useState('submitted');
  const [decls, setDecls] = useState<TaxDeclaration[]>([]);
  const [editing, setEditing] = useState<{ year: Partial<TaxYear>; bands: string[] } | null>(null);
  const [error, setError] = useState('');
  useLoad(token ? `${token}|years` : null, async (active) => {
    const r = await taxApi.years(token!);
    if (!active() || !r.success || !r.data) return;
    setYears(r.data);
    setYearId((cur) => cur || r.data![0]?._id || '');
  });
  const { reload } = useLoad(token && yearId ? `${token}|${yearId}|${status}` : null, async (active) => {
    const r = await taxApi.declarations(yearId, token!, status || undefined);
    if (active() && r.success && r.data) setDecls(r.data);
  });
  if (!token) return null;
  const year = years.find((y) => y._id === yearId);
  const review = async (d: TaxDeclaration, i: TaxItem, s: 'verified' | 'rejected') => {
    let amount: number | undefined;
    let note: string | undefined;
    if (s === 'verified') {
      const a = prompt('Amount to accept', String(i.proofAmount ?? i.declared));
      if (a === null) return;
      amount = Number(a);
    } else {
      const n = prompt('Why is the proof rejected? The employee sees this.');
      if (!n) return;
      note = n;
    }
    const r = await taxApi.review(d._id, i._id, { status: s, amount, note }, token);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setError('');
    reload();
  };
  const saveYear = async () => {
    if (!editing) return;
    const regimes: TaxRegime[] = [];
    for (const [n, r] of (editing.year.regimes ?? []).entries()) {
      const parsed = textToBands(editing.bands[n] ?? '');
      if (parsed.error) return setError(`${r.name || r.code}: ${parsed.error}`);
      regimes.push({ ...r, bands: parsed.bands });
    }
    const r = await taxApi.saveYear({ ...editing.year, regimes }, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save');
    setError('');
    setEditing(null);
    const list = await taxApi.years(token);
    if (list.success && list.data) setYears(list.data);
    setYearId(r.data._id);
  };
  const statement = async (employeeId: string) => {
    const r = await taxApi.statement(yearId, employeeId, token);
    if (r.success && r.data) showHtml(r.data.html);
    else alert(r.message);
  };
  const y = editing?.year;
  const setY = (patch: Partial<TaxYear>) => editing && setEditing({ ...editing, year: { ...editing.year, ...patch } });
  const setRegime = (n: number, patch: Partial<TaxRegime>) => setY({ regimes: (y?.regimes ?? []).map((r, j) => (j === n ? { ...r, ...patch } : r)) });
  const setSection = (n: number, patch: Partial<TaxSection>) => setY({ sections: (y?.sections ?? []).map((s, j) => (j === n ? { ...s, ...patch } : s)) });
  return (
    <SectionPage
      title="Tax planning"
      subtitle="Declarations and proofs for income tax. Payroll uses each person's declared amounts, then only the verified ones after the proof deadline, to work out the month's tax."
      toolbar={
        <>
          {years.length > 0 && (
            <Select value={yearId} onChange={(e) => setYearId(e.target.value)} aria-label="Year">
              {years.map((x) => (
                <option key={x._id} value={x._id}>
                  {x.label}
                </option>
              ))}
            </Select>
          )}
          {canManage && year && <GhostButton onClick={() => (setError(''), setEditing({ year, bands: year.regimes.map((r) => bandsToText(r.bands)) }))}>Edit year</GhostButton>}
          {canManage && <PrimaryButton onClick={() => (setError(''), setEditing({ year: blankYear(), bands: ['0-: 0'] }))}>New year</PrimaryButton>}
          {canManage && year && <GhostButton onClick={() => void taxApi.exportYear(year._id, token)}>Export CSV</GhostButton>}
        </>
      }
    >
      {!years.length && <p className="text-sm text-[color:var(--text-muted)]">No tax year yet. Set one up with its regimes, sections and windows, and name the statutory income-tax rule payroll should work out from declarations.</p>}
      {year && (
        <p className="text-xs text-[color:var(--text-muted)]">
          Starts {year.startPeriod} · declarations {windowText(year.declarationOpens, year.declarationCloses)} · proofs {windowText(year.proofOpens, year.proofCloses)} · replaces the {year.taxRuleCode} rule in payroll
        </p>
      )}
      <ErrorLine text={editing ? '' : error} />
      {year && (
        <>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Show" className="max-w-xs">
            <option value="submitted">Proofs to check</option>
            <option value="">Everyone who declared</option>
            <option value="rejected">With a rejected proof</option>
          </Select>
          <div className="space-y-3">
            {decls.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Nothing here.</p>}
            {decls.map((d) => (
              <div key={d._id} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-sm">
                    {nameOf(d.employeeId, 'Employee')} <span className="text-[color:var(--text-muted)]">· {year.regimes.find((r) => r.code === d.regime)?.name ?? d.regime}</span>
                  </span>
                  <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void statement(typeof d.employeeId === 'string' ? d.employeeId : d.employeeId._id)}>
                    Yearly statement
                  </button>
                </div>
                <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
                  {d.items.map((i) => (
                    <li key={i._id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <span>
                        {year.sections.find((s) => s.code === i.section)?.name ?? i.section}
                        {i.description && <span className="text-[color:var(--text-muted)]"> · {i.description}</span>}
                        <span className="block text-xs text-[color:var(--text-muted)]">
                          Declared {fmt(i.declared)}
                          {i.proofAmount ? ` · proof for ${fmt(i.proofAmount)}` : ''}
                          {i.status === 'verified' ? ` · accepted ${fmt(i.verifiedAmount)}` : ''}
                          {i.landlord?.name ? ` · landlord ${i.landlord.name}${i.landlord.monthlyRent ? `, ${fmt(i.landlord.monthlyRent)} a month` : ''}` : ''}
                          {i.reviewNote ? ` · ${i.reviewNote}` : ''}
                        </span>
                      </span>
                      <span className="flex items-center gap-3">
                        <StatusPill label={ITEM_STATE[i.status]} tone={ITEM_TONE[i.status]} />
                        {i.proofs.map((f, n) => (
                          <button key={n} type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void taxApi.openProof(d._id, i._id, n, true, token)}>
                            {f.originalName ?? 'Proof'}
                          </button>
                        ))}
                        {canManage && i.status === 'submitted' && (
                          <>
                            <button type="button" className="text-xs text-emerald-600 hover:underline" onClick={() => void review(d, i, 'verified')}>
                              Verify
                            </button>
                            <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => void review(d, i, 'rejected')}>
                              Reject
                            </button>
                          </>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </>
      )}
      {editing && y && (
        <Modal
          wide
          title={y._id ? `Edit ${y.label}` : 'New tax year'}
          onClose={() => setEditing(null)}
          footer={
            <>
              <GhostButton onClick={() => setEditing(null)}>Close</GhostButton>
              <PrimaryButton onClick={() => void saveYear()}>Save</PrimaryButton>
            </>
          }
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Name">
              <TextInput value={y.label ?? ''} placeholder="2026-27" onChange={(e) => setY({ label: e.target.value })} />
            </Field>
            <Field label="First month">
              <TextInput type="month" value={y.startPeriod ?? ''} onChange={(e) => setY({ startPeriod: e.target.value })} />
            </Field>
            <Field label="Statutory income-tax rule code">
              <TextInput value={y.taxRuleCode ?? ''} onChange={(e) => setY({ taxRuleCode: e.target.value })} />
            </Field>
            <Field label="Tax number type on My details (for the export)">
              <TextInput value={y.taxIdType ?? ''} placeholder="PAN, TIN…" onChange={(e) => setY({ taxIdType: e.target.value })} />
            </Field>
            <Field label="Declarations open">
              <TextInput type="date" value={day(y.declarationOpens)} onChange={(e) => setY({ declarationOpens: e.target.value || null })} />
            </Field>
            <Field label="Declarations close">
              <TextInput type="date" value={day(y.declarationCloses)} onChange={(e) => setY({ declarationCloses: e.target.value || null })} />
            </Field>
            <Field label="Proofs open">
              <TextInput type="date" value={day(y.proofOpens)} onChange={(e) => setY({ proofOpens: e.target.value || null })} />
            </Field>
            <Field label="Proofs close">
              <TextInput type="date" value={day(y.proofCloses)} onChange={(e) => setY({ proofCloses: e.target.value || null })} />
            </Field>
          </div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">Regimes</h3>
          {(y.regimes ?? []).map((r, n) => (
            <div key={n} className="space-y-2 rounded-lg border border-[color:var(--border-subtle)] p-3">
              <div className="grid gap-2 sm:grid-cols-3">
                <TextInput aria-label="Regime code" placeholder="Code" value={r.code} onChange={(e) => setRegime(n, { code: e.target.value })} />
                <TextInput aria-label="Regime name" placeholder="Name" value={r.name} onChange={(e) => setRegime(n, { name: e.target.value })} />
                <TextInput aria-label="Standard deduction" placeholder="Standard deduction" inputMode="decimal" value={String(r.standardDeduction ?? 0)} onChange={(e) => setRegime(n, { standardDeduction: Number(e.target.value) || 0 })} />
                <TextInput aria-label="Rebate income limit" placeholder="Rebate if taxable up to" inputMode="decimal" value={r.rebateIncomeLimit ?? ''} onChange={(e) => setRegime(n, { rebateIncomeLimit: e.target.value === '' ? null : Number(e.target.value) })} />
                <TextInput aria-label="Rebate" placeholder="Rebate up to" inputMode="decimal" value={r.rebateMax ?? ''} onChange={(e) => setRegime(n, { rebateMax: e.target.value === '' ? null : Number(e.target.value) })} />
                <TextInput aria-label="Cess percent" placeholder="Cess %" inputMode="decimal" value={String(r.cessPercent ?? 0)} onChange={(e) => setRegime(n, { cessPercent: Number(e.target.value) || 0 })} />
              </div>
              <Field label="Bands, one per line: from-to: rate (leave the last one open, like 1000000-: 30)">
                <TextArea rows={4} value={editing.bands[n] ?? ''} onChange={(e) => setEditing({ ...editing, bands: editing.bands.map((b, j) => (j === n ? e.target.value : b)) })} />
              </Field>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={r.allowsSections} onChange={(e) => setRegime(n, { allowsSections: e.target.checked })} />
                  Declared sections lower the tax
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" checked={y.defaultRegime === r.code} onChange={() => setY({ defaultRegime: r.code })} />
                  Default
                </label>
              </div>
            </div>
          ))}
          <GhostButton onClick={() => (setY({ regimes: [...(y.regimes ?? []), { code: '', name: '', bands: [], standardDeduction: 0, allowsSections: false, cessPercent: 0 }] }), setEditing((cur) => (cur ? { ...cur, bands: [...cur.bands, ''] } : cur)))}>
            Add a regime
          </GhostButton>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">Sections</h3>
          {(y.sections ?? []).map((s, n) => (
            <div key={n} className="grid gap-2 sm:grid-cols-4 items-center">
              <TextInput aria-label="Section code" placeholder="Code" value={s.code} onChange={(e) => setSection(n, { code: e.target.value })} />
              <TextInput aria-label="Section name" placeholder="Name" value={s.name} onChange={(e) => setSection(n, { name: e.target.value })} />
              <TextInput aria-label="Limit" placeholder="Limit (empty: none)" inputMode="decimal" value={s.limit ?? ''} onChange={(e) => setSection(n, { limit: e.target.value === '' ? null : Number(e.target.value) })} />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={Boolean(s.needsLandlord)} onChange={(e) => setSection(n, { needsLandlord: e.target.checked })} />
                Rent (landlord details)
              </label>
              <TextInput aria-label="Regimes" className="sm:col-span-4" placeholder="Regime codes it counts under, comma separated (empty: all)" value={s.regimes.join(', ')} onChange={(e) => setSection(n, { regimes: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
            </div>
          ))}
          <GhostButton onClick={() => setY({ sections: [...(y.sections ?? []), { code: '', name: '', limit: null, regimes: [], needsLandlord: false }] })}>Add a section</GhostButton>
          <ErrorLine text={error} />
        </Modal>
      )}
    </SectionPage>
  );
}
