import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { IBAN_LENGTHS } from '@shared/ibanLengths';
import {
  hrmsApi,
  type BankDetailsInput,
  type BankDetailsRow,
  type BankFileField,
  type BankFileFormat,
  type BankFilePreview,
  type BankFileRecord,
  type BankRoutingType,
  type PayrollRun,
} from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import {
  DELIMITER_LABEL,
  FIELD_LABEL,
  ROUTING_LABEL,
  ROUTING_PLACEHOLDER,
  blankBankDetails,
  blankBankFormat,
  downloadText,
  latestFilePerCurrency,
  todayIso,
} from './bankFormat';

/**
 * Salary payouts by bank file (AUT-60): employees' bank details (pay rights only, masked, every look and change
 * audited), bank file layouts, the file for a finalized run, and which file paid it.
 */

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

const muted = 'text-xs text-[color:var(--text-muted)]';

// ── Bank details ────────────────────────────────────────────────────────────

function BankDetailsForm({ value, setValue, busy, error, onSave, onCancel, onRemove }: {
  value: BankDetailsInput;
  setValue: (v: BankDetailsInput) => void;
  busy: boolean;
  error: string;
  onSave: () => void;
  onCancel: () => void;
  onRemove?: () => void;
}) {
  const set = (p: Partial<BankDetailsInput>) => setValue({ ...value, ...p });
  const { token } = useAuth();
  // AUT-271: countries that use IBAN (UK sort codes, SWIFT and others) get the IBAN first; the IBAN is shown in
  // groups of four, with the length its country expects. The server checks the layout and the check digits.
  const ibanFirst = value.routingType === 'sort_code' || value.routingType === 'swift' || value.routingType === 'other';
  const ibanRaw = (value.iban ?? '').toUpperCase().replace(/[\s-]/g, '');
  const ibanLength = IBAN_LENGTHS[ibanRaw.slice(0, 2)];
  const ibanHint = !ibanRaw
    ? ''
    : /^[A-Z]{2}/.test(ibanRaw) && !ibanLength
      ? `${ibanRaw.slice(0, 2)} doesn't use IBAN: give the account number and bank code instead`
      : ibanLength && ibanRaw.length !== ibanLength
        ? `An IBAN from ${ibanRaw.slice(0, 2)} has ${ibanLength} characters; this one has ${ibanRaw.length}`
        : '';
  const ibanField = (
    <Field label={ibanFirst ? 'IBAN' : 'IBAN (optional)'}>
      <TextInput value={ibanRaw.replace(/(.{4})(?=.)/g, '$1 ')} onChange={(e) => set({ iban: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} autoComplete="off" spellCheck={false} />
      {ibanHint && <p className="mt-1 text-xs text-amber-600">{ibanHint}</p>}
    </Field>
  );
  // AUT-270: a full IFSC fills the bank and branch left empty, or warns when it isn't in the list.
  const [ifscNote, setIfscNote] = useState('');
  const code = value.routingType === 'ifsc' ? value.routingCode.toUpperCase().replace(/\s/g, '') : '';
  useEffect(() => {
    setIfscNote('');
    if (!token || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(code)) return;
    let live = true;
    hrmsApi.ifscLookup(code, token).then((r) => {
      if (!live || !r.success || !r.data) return;
      const hit = r.data;
      if (hit.known === false) setIfscNote(hit.warning ?? '');
      if (hit.known) {
        setIfscNote([hit.bank, hit.branch, hit.city].filter(Boolean).join(' · '));
        const fill: Partial<BankDetailsInput> = {};
        if (hit.bank && !value.bankName) fill.bankName = hit.bank;
        if (hit.branch && !value.branch) fill.branch = hit.branch;
        if (Object.keys(fill).length) setValue({ ...value, ...fill });
      }
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, token]);
  return (
    <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <ErrorLine text={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name on the account">
          <TextInput value={value.accountName} onChange={(e) => set({ accountName: e.target.value })} autoComplete="off" />
        </Field>
        <Field label="Account number">
          <TextInput value={value.accountNumber} onChange={(e) => set({ accountNumber: e.target.value })} autoComplete="off" inputMode="numeric" />
        </Field>
      </div>
      {ibanFirst && <div className="grid gap-3 sm:grid-cols-2">{ibanField}</div>}
      <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <Field label="Bank code type">
          <Select value={value.routingType} onChange={(e) => set({ routingType: e.target.value as BankRoutingType })}>
            {Object.entries(ROUTING_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={ROUTING_LABEL[value.routingType]}>
          <TextInput value={value.routingCode} onChange={(e) => set({ routingCode: e.target.value })} placeholder={ROUTING_PLACEHOLDER[value.routingType]} autoComplete="off" />
          {ifscNote && <p className={`mt-1 text-xs ${/not in|no longer/.test(ifscNote) ? 'text-amber-600' : 'text-[color:var(--text-muted)]'}`}>{ifscNote}</p>}
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {!ibanFirst && ibanField}
        <Field label="Bank">
          <TextInput value={value.bankName ?? ''} onChange={(e) => set({ bankName: e.target.value })} />
        </Field>
        <Field label="Branch">
          <TextInput value={value.branch ?? ''} onChange={(e) => set({ branch: e.target.value })} />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div>
          {onRemove && (
            <button type="button" className="text-xs text-rose-500 hover:underline" onClick={onRemove}>
              Remove bank details
            </button>
          )}
        </div>
        <div className="flex gap-2">
          <GhostButton onClick={onCancel}>Cancel</GhostButton>
          <PrimaryButton onClick={onSave} disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </PrimaryButton>
        </div>
      </div>
    </div>
  );
}

/**
 * Everyone's bank details, masked. Opening one to edit shows the full numbers (and is audited). `only` limits the
 * list to one person (from the employee list).
 */
export function BankDetailsModal({ canEdit, only, onClose }: { canEdit: boolean; only?: { employeeId: string; name: string }; onClose: () => void }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<BankDetailsRow[]>([]);
  const [query, setQuery] = useState('');
  const [missingOnly, setMissingOnly] = useState(false);
  const [editing, setEditing] = useState<{ row: BankDetailsRow; value: BankDetailsInput } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { loading, reload } = useLoad(token, async (active) => {
    const r = await hrmsApi.bankDetailsList(token!);
    if (!active()) return;
    if (r.success && r.data) setRows(r.data);
    else setError(r.message ?? 'Could not load bank details');
  });

  const open = async (row: BankDetailsRow) => {
    if (!token) return;
    setError('');
    if (!row.bank) return setEditing({ row, value: { ...blankBankDetails(), accountName: row.name } });
    const r = await hrmsApi.bankDetails(row.employeeId, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not open the bank details');
    const d = r.data;
    setEditing({ row, value: { accountName: d.accountName, accountNumber: d.accountNumber, iban: d.iban, routingType: d.routingType, routingCode: d.routingCode, bankName: d.bankName, branch: d.branch } });
  };
  const save = async () => {
    if (!token || !editing) return;
    setBusy(true);
    const r = await hrmsApi.setBankDetails(editing.row.employeeId, editing.value, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save');
    setEditing(null);
    setError('');
    reload();
  };
  const remove = async () => {
    if (!token || !editing || !window.confirm(`Remove ${editing.row.name}'s bank details? They will be left out of bank files until new ones are added.`)) return;
    const r = await hrmsApi.deleteBankDetails(editing.row.employeeId, token);
    if (!r.success) return setError(r.message ?? 'Could not remove');
    setEditing(null);
    reload();
  };

  const q = query.trim().toLowerCase();
  const shown = rows.filter(
    (r) =>
      (!only || r.employeeId === only.employeeId) &&
      (!missingOnly || !r.bank) &&
      (!q || r.name.toLowerCase().includes(q) || (r.employeeCode ?? '').toLowerCase().includes(q))
  );
  const missing = rows.filter((r) => !r.bank && r.status !== 'terminated').length;

  return (
    <Modal title={only ? `Bank details · ${only.name}` : 'Bank details'} wide onClose={onClose} footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      <p className={muted}>
        Where salaries are paid. Only people with salary or payroll rights see this; numbers are stored encrypted, and every look and change is recorded in the
        audit log.
      </p>
      {!editing && <ErrorLine text={error} />}
      {editing ? (
        <>
          <p className="text-sm font-semibold">
            {editing.row.name} <span className={muted}>{editing.row.employeeCode}</span>
          </p>
          <BankDetailsForm
            value={editing.value}
            setValue={(value) => setEditing({ ...editing, value })}
            busy={busy}
            error={error}
            onSave={save}
            onCancel={() => {
              setEditing(null);
              setError('');
            }}
            onRemove={editing.row.bank ? remove : undefined}
          />
        </>
      ) : (
        <div className="space-y-3">
          {!only && (
            <div className="flex flex-wrap items-center gap-3">
              <TextInput className="max-w-xs" placeholder="Search name or code…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search people" />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} /> Missing only
              </label>
              {missing > 0 && <StatusPill label={`${missing} missing`} tone="amber" />}
            </div>
          )}
          {loading && rows.length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
          ) : shown.length === 0 ? (
            <p className="text-sm text-[color:var(--text-muted)]">{only ? 'This person is outside your HR access.' : 'Nobody to show.'}</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
                <tr>
                  <th className="text-left py-2">Employee</th>
                  <th className="text-left py-2">Account</th>
                  <th className="text-left py-2">Bank code</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.employeeId} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-2">
                      <p className="font-medium">{r.name}</p>
                      <p className="text-[11px] text-[color:var(--text-muted)]">
                        {r.employeeCode} {r.department ? `· ${r.department}` : ''}
                      </p>
                    </td>
                    <td className="py-2">
                      {r.bank ? (
                        <>
                          <p className="tabular-nums">{r.bank.accountNumber}</p>
                          <p className="text-[11px] text-[color:var(--text-muted)]">
                            {r.bank.accountName}
                            {r.bank.bankName ? ` · ${r.bank.bankName}` : ''}
                            {r.bank.hasIban ? ' · IBAN' : ''}
                          </p>
                        </>
                      ) : (
                        <StatusPill label="no bank details" tone="amber" />
                      )}
                    </td>
                    <td className="py-2 text-xs">{r.bank?.routingCode ? `${ROUTING_LABEL[r.bank.routingType]} ${r.bank.routingCode}` : '—'}</td>
                    <td className="py-2 text-right">
                      {canEdit && (
                        <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => open(r)}>
                          {r.bank ? 'Edit' : 'Add'}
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
    </Modal>
  );
}

// ── Formats ─────────────────────────────────────────────────────────────────

function FormatEditor({ format, setFormat, busy, error, onSave, onCancel }: {
  format: BankFileFormat;
  setFormat: (f: BankFileFormat) => void;
  busy: boolean;
  error: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  const set = (p: Partial<BankFileFormat>) => setFormat({ ...format, ...p });
  const patchCol = (i: number, p: Partial<BankFileFormat['columns'][number]>) => set({ columns: format.columns.map((c, j) => (j === i ? { ...c, ...p } : c)) });
  const move = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= format.columns.length) return;
    const cols = [...format.columns];
    [cols[i], cols[j]] = [cols[j], cols[i]];
    set({ columns: cols });
  };
  return (
    <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <ErrorLine text={error} />
      <div className="grid gap-3 sm:grid-cols-[1fr_9rem_7rem]">
        <Field label="Name">
          <TextInput value={format.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. HDFC bulk upload" />
        </Field>
        <Field label="Separator">
          <Select value={format.delimiter} onChange={(e) => set({ delimiter: e.target.value as BankFileFormat['delimiter'] })}>
            {Object.entries(DELIMITER_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="File type">
          <Select value={format.fileExtension} onChange={(e) => set({ fileExtension: e.target.value as BankFileFormat['fileExtension'] })}>
            <option value="csv">.csv</option>
            <option value="txt">.txt</option>
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-[9rem_10rem_1fr]">
        <Field label="Amount decimals">
          <Select value={format.amountDecimals} onChange={(e) => set({ amountDecimals: Number(e.target.value) })}>
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Date format">
          <Select value={format.dateFormat} onChange={(e) => set({ dateFormat: e.target.value as BankFileFormat['dateFormat'] })}>
            {(['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYYMMDD'] as const).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Reference ({period}, {code}, {name})">
          <TextInput value={format.referenceTemplate} onChange={(e) => set({ referenceTemplate: e.target.value })} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={format.header} onChange={(e) => set({ header: e.target.checked })} /> First row is column headings
      </label>
      <div className="space-y-2">
        <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Columns, in order</p>
        {format.columns.map((c, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
            <Select aria-label={`Column ${i + 1} field`} value={c.field} onChange={(e) => patchCol(i, { field: e.target.value as BankFileField })}>
              {Object.entries(FIELD_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
            <TextInput aria-label={`Column ${i + 1} heading`} placeholder="Heading" value={c.header} disabled={!format.header} onChange={(e) => patchCol(i, { header: e.target.value })} />
            {c.field === 'text' ? (
              <TextInput aria-label={`Column ${i + 1} text`} placeholder="Text in every row" value={c.value ?? ''} onChange={(e) => patchCol(i, { value: e.target.value })} />
            ) : (
              <span className="hidden sm:block" />
            )}
            <div className="flex gap-1">
              <GhostButton aria-label="Move up" onClick={() => move(i, -1)} disabled={i === 0}>
                ↑
              </GhostButton>
              <GhostButton aria-label="Move down" onClick={() => move(i, 1)} disabled={i === format.columns.length - 1}>
                ↓
              </GhostButton>
              <GhostButton aria-label="Remove column" onClick={() => set({ columns: format.columns.filter((_, j) => j !== i) })}>
                ✕
              </GhostButton>
            </div>
          </div>
        ))}
        <GhostButton onClick={() => set({ columns: [...format.columns, { header: '', field: 'text', value: '' }] })}>+ Add column</GhostButton>
      </div>
      <div className="flex justify-end gap-2">
        <GhostButton onClick={onCancel}>Cancel</GhostButton>
        <PrimaryButton onClick={onSave} disabled={busy}>
          {busy ? 'Saving…' : 'Save format'}
        </PrimaryButton>
      </div>
    </div>
  );
}

/** Payroll → Bank file formats: the built-in generic CSV, plus layouts for each bank's upload. */
export function BankFormatsModal({ canManage, onClose }: { canManage: boolean; onClose: () => void }) {
  const { token } = useAuth();
  const [formats, setFormats] = useState<BankFileFormat[]>([]);
  const [editing, setEditing] = useState<BankFileFormat | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await hrmsApi.bankFormats(token!);
    if (active() && r.success && r.data) setFormats(r.data);
  });
  const save = async () => {
    if (!token || !editing) return;
    setBusy(true);
    const r = await hrmsApi.saveBankFormat(editing, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the format');
    setEditing(null);
    setError('');
    reload();
  };
  const remove = async (f: BankFileFormat) => {
    if (!token || !f._id || !window.confirm(`Delete the format ${f.name}? Files already made keep their record.`)) return;
    const r = await hrmsApi.deleteBankFormat(f._id, token);
    setError(r.success ? '' : (r.message ?? 'Could not delete'));
    reload();
  };
  return (
    <Modal title="Bank file formats" wide onClose={onClose} footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      <p className={muted}>
        The layout your bank wants for a bulk salary upload. The generic CSV is always there; add your bank&apos;s layout to match its template column by
        column.
      </p>
      {!editing && <ErrorLine text={error} />}
      {editing ? (
        <FormatEditor
          format={editing}
          setFormat={setEditing}
          busy={busy}
          error={error}
          onSave={save}
          onCancel={() => {
            setEditing(null);
            setError('');
          }}
        />
      ) : (
        <div className="space-y-2">
          {formats.map((f) => (
            <div key={String(f._id)} className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-[color:var(--border-subtle)] px-4 py-3">
              <div>
                <p className="text-sm font-semibold">
                  {f.name} {f.builtIn && <StatusPill label="built in" tone="slate" />}
                </p>
                <p className={muted}>
                  {DELIMITER_LABEL[f.delimiter]} separated .{f.fileExtension} · {f.columns.map((c) => (c.field === 'text' ? `"${c.value ?? ''}"` : FIELD_LABEL[c.field])).join(', ')}
                </p>
              </div>
              {canManage && (
                <div className="flex gap-3 text-xs">
                  <button
                    type="button"
                    className="text-[color:var(--accent)] hover:underline"
                    onClick={() => {
                      setError('');
                      setEditing(f.builtIn ? { ...f, _id: undefined, builtIn: false, name: `${f.name} (copy)` } : { ...f });
                    }}
                  >
                    {f.builtIn ? 'Copy' : 'Edit'}
                  </button>
                  {!f.builtIn && (
                    <button type="button" className="text-rose-500 hover:underline" onClick={() => remove(f)}>
                      Delete
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
          {canManage && (
            <PrimaryButton
              onClick={() => {
                setError('');
                setEditing(blankBankFormat());
              }}
            >
              New format
            </PrimaryButton>
          )}
        </div>
      )}
    </Modal>
  );
}

// ── The file for a run ──────────────────────────────────────────────────────

function PeopleList({ title, tone, people }: { title: string; tone: 'amber' | 'slate'; people: Array<{ employeeId: string; name: string; detail?: string }> }) {
  if (!people.length) return null;
  return (
    <div className="space-y-1">
      <p className="text-sm font-semibold">
        {title} <StatusPill label={String(people.length)} tone={tone} />
      </p>
      <ul className="max-h-40 overflow-y-auto text-sm">
        {people.map((p) => (
          <li key={p.employeeId} className="flex justify-between gap-2 border-t border-[color:var(--border-subtle)] py-1">
            <span>{p.name}</span>
            {p.detail && <span className={`${muted} tabular-nums`}>{p.detail}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Make the bank payment file for a finalized run: pick the currency and layout, see who is missing bank details
 * first, then download. Each file made is listed, so marking the run paid can say which one was used.
 */
export function BankFileModal({ run, canEditDetails, onClose }: { run: PayrollRun; canEditDetails: boolean; onClose: () => void }) {
  const { token } = useAuth();
  const [currency, setCurrency] = useState('');
  const [formatId, setFormatId] = useState('generic');
  const [paymentDate, setPaymentDate] = useState(todayIso);
  const [excludeMissing, setExcludeMissing] = useState(false);
  const [preview, setPreview] = useState<BankFilePreview | null>(null);
  const [formats, setFormats] = useState<BankFileFormat[]>([]);
  const [files, setFiles] = useState<BankFileRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { loading, reload } = useLoad(token ? `${run._id}|${currency}` : null, async (active) => {
    const [p, f, list] = await Promise.all([hrmsApi.bankFileCheck(run._id, currency || undefined, token!), hrmsApi.bankFormats(token!), hrmsApi.bankFiles(run._id, token!)]);
    if (!active()) return;
    if (p.success && p.data) setPreview(p.data);
    else setError(p.message ?? 'Could not check the run');
    if (f.success && f.data) setFormats(f.data);
    if (list.success && list.data) setFiles(list.data);
  });

  const make = async () => {
    if (!token || !preview) return;
    setBusy(true);
    setError('');
    setMade('');
    const r = await hrmsApi.makeBankFile(run._id, { formatId, currency: preview.currency, paymentDate, excludeMissing }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not make the file');
    const { file, summary } = r.data;
    downloadText(file.fileName, file.content, file.mimeType);
    setMade(
      `${file.fileName}: ${summary.employees} ${summary.employees === 1 ? 'person' : 'people'}, ${money(summary.total, summary.currency)}` +
        (summary.excluded.length ? ` · ${summary.excluded.length} left out` : '')
    );
    reload();
  };

  const missing = preview?.missing ?? [];
  const blocked = missing.length > 0 && !excludeMissing;
  return (
    <Modal
      title={`Bank payment file · ${run.period}`}
      wide
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Close</GhostButton>
          <PrimaryButton onClick={make} disabled={busy || loading || !preview?.canMake || !preview.ready.length || blocked}>
            {busy ? 'Making…' : 'Make and download'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {made && <p className="text-xs text-emerald-600">Downloaded {made}.</p>}
      {!preview ? (
        !error && <p className="text-sm text-[color:var(--text-muted)]">Checking…</p>
      ) : (
        <div className="space-y-4">
          {!preview.canMake && <p className="text-xs text-amber-600">Finalize the run before making its bank file.</p>}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Currency">
              <Select value={preview.currency} onChange={(e) => setCurrency(e.target.value)}>
                {preview.currencies.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Format">
              <Select value={formatId} onChange={(e) => setFormatId(e.target.value)}>
                {formats.map((f) => (
                  <option key={String(f._id)} value={String(f._id)}>
                    {f.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Payment date">
              <TextInput type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
            </Field>
          </div>
          <div className="flex flex-wrap gap-6 rounded-xl border border-[color:var(--border-subtle)] px-4 py-3">
            <div>
              <p className={muted}>To pay by this file</p>
              <p className="text-xl font-bold">{preview.ready.length}</p>
            </div>
            <div>
              <p className={muted}>Total</p>
              <p className="text-xl font-bold">{money(preview.total, preview.currency)}</p>
            </div>
          </div>
          {missing.length > 0 && (
            <div className="space-y-2 rounded-xl border border-amber-300/60 bg-amber-50/40 p-3 dark:bg-amber-500/5">
              <PeopleList title="No bank details" tone="amber" people={missing.map((m) => ({ employeeId: m.employeeId, name: m.name, detail: money(m.net, preview.currency) }))} />
              <div className="flex flex-wrap items-center gap-4">
                {canEditDetails && <GhostButton onClick={() => setDetailsOpen(true)}>Add bank details</GhostButton>}
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={excludeMissing} onChange={(e) => setExcludeMissing(e.target.checked)} /> Leave them out and pay them another way
                </label>
              </div>
            </div>
          )}
          <PeopleList
            title={`Paid in another currency (make a file for each)`}
            tone="slate"
            people={preview.otherCurrency.map((m) => ({ employeeId: m.employeeId, name: m.name, detail: money(m.net, m.currency) }))}
          />
          <PeopleList title="Nothing to pay" tone="slate" people={preview.nothingToPay} />
          <PeopleList
            title="IFSC to check (not in the bank branch list; they are still in the file)"
            tone="amber"
            people={(preview.ifscWarnings ?? []).map((w) => ({ employeeId: w.employeeId, name: w.name, detail: `${w.ifsc}${w.retired ? ' (retired)' : ''}` }))}
          />
          {files.length > 0 && (
            <div className="space-y-1">
              <p className="text-sm font-semibold">Files made for this run</p>
              <ul className="text-sm">
                {files.map((f) => (
                  <li key={f._id} className="flex flex-wrap justify-between gap-2 border-t border-[color:var(--border-subtle)] py-1">
                    <span>
                      {f.fileName} <span className={muted}>· {f.formatName}</span>
                    </span>
                    <span className={`${muted} tabular-nums`}>
                      {f.employees} · {money(f.total, f.currency)} · {new Date(f.createdAt).toLocaleString()}
                      {typeof f.createdBy === 'object' && f.createdBy ? ` · ${f.createdBy.name}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className={muted}>Files are not kept: make one again to download it again. Each is recorded, so marking the run paid can name it.</p>
            </div>
          )}
        </div>
      )}
      {detailsOpen && (
        <BankDetailsModal
          canEdit={canEditDetails}
          onClose={() => {
            setDetailsOpen(false);
            reload();
          }}
        />
      )}
    </Modal>
  );
}

// ── Marking paid ────────────────────────────────────────────────────────────

/** Mark a finalized run paid: name the bank file used for each currency, or say it was paid another way. */
export function MarkPaidModal({ run, onPaid, onClose }: { run: PayrollRun; onPaid: (run: PayrollRun) => void; onClose: () => void }) {
  const { token } = useAuth();
  const [files, setFiles] = useState<BankFileRecord[]>([]);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [other, setOther] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { loading } = useLoad(token ? run._id : null, async (active) => {
    const r = await hrmsApi.bankFiles(run._id, token!);
    if (!active() || !r.success || !r.data) return;
    setFiles(r.data);
    setPicked(latestFilePerCurrency(r.data));
    setOther(r.data.length === 0);
  });
  const currencies = [...new Set(files.map((f) => f.currency))];
  const chosen = Object.values(picked).filter(Boolean);

  const submit = async () => {
    if (!token) return;
    setBusy(true);
    const r = await hrmsApi.markPayrollPaid(run._id, other ? { method: 'other', note } : { bankFileIds: chosen, note }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not mark the run paid');
    onPaid(r.data);
  };

  return (
    <Modal
      title={`Mark ${run.period} paid`}
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={submit} disabled={busy || loading || (!other && chosen.length === 0)}>
            {busy ? 'Saving…' : 'Mark paid'}
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {loading ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : (
        <div className="space-y-3">
          {files.length > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" checked={!other} onChange={() => setOther(false)} /> Paid with the bank file
            </label>
          )}
          {!other &&
            currencies.map((c) => (
              <Field key={c} label={`${c} file`}>
                <Select value={picked[c] ?? ''} onChange={(e) => setPicked({ ...picked, [c]: e.target.value })}>
                  <option value="">Not paid by file</option>
                  {files
                    .filter((f) => f.currency === c)
                    .map((f) => (
                      <option key={f._id} value={f._id}>
                        {f.fileName} · {f.employees} · {money(f.total, f.currency)} · {new Date(f.createdAt).toLocaleString()}
                      </option>
                    ))}
                </Select>
              </Field>
            ))}
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" checked={other} onChange={() => setOther(true)} /> Paid another way (cheque, cash, the bank&apos;s own screen…)
          </label>
          {files.length === 0 && <p className={muted}>No bank file was made for this run.</p>}
          <Field label="Note (optional)">
            <TextInput value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="e.g. uploaded to the bank on 30 Nov, batch 4471" />
          </Field>
        </div>
      )}
    </Modal>
  );
}
