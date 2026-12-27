import { useState } from 'react';
import { EMPLOYEE_IMPORT_COLUMNS, EMPLOYEE_IMPORT_TEMPLATE, MAX_EMPLOYEE_IMPORT_ROWS } from '@shared/employeeImport';
import { useAuth } from '../../contexts/useAuth';
import { useLoad } from '../../lib/useLoad';
import { employeeImportApi, type DateOrder, type EmployeeImportPreview, type EmployeeImportRecord, type EmployeeImportResult } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill } from '../../components/moduleKit';

const ACCOUNT = { none: '', invite: 'Invite', join: 'Add their existing account', link: 'Link their account' };
const STATUS = { ready: ['Ready', 'green'], exists: ['Already in HR', 'slate'], error: ['Fix', 'amber'] } as const;
/** The server reads employee imports of up to 1 MB (AUT-229); some of that is the wrapping around the file. */
const MAX_REQUEST = 1_000_000;

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** HRMS → Employees → Import CSV (AUT-102): pick a file, check every row, then add the ones that are ready. */
export default function EmployeeImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [order, setOrder] = useState<DateOrder>('DMY');
  const [preview, setPreview] = useState<EmployeeImportPreview | null>(null);
  const [result, setResult] = useState<EmployeeImportResult | null>(null);
  const [history, setHistory] = useState<EmployeeImportRecord[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useLoad(token ? `${token}|${result?.importId ?? ''}` : null, async (active) => {
    const r = await employeeImportApi.history(token!);
    if (active() && r.success) setHistory(r.data ?? []);
  });

  const check = async (text: string, o: DateOrder) => {
    if (!token) return;
    setPreview(null);
    if (new Blob([JSON.stringify({ csv: text })]).size > MAX_REQUEST) return setError('The file is too large. Split it, with managers in the first file.');
    setBusy(true);
    const r = await employeeImportApi.preview(text, o, token);
    setBusy(false);
    setPreview(r.success ? (r.data ?? null) : null);
    setError(r.success ? '' : (r.message ?? 'Could not read the file'));
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    const text = await f.text();
    setFile({ name: f.name, text });
    setResult(null);
    void check(text, order);
  };
  const run = async () => {
    if (!token || !file) return;
    setBusy(true);
    const r = await employeeImportApi.import(file.text, order, file.name, token);
    setBusy(false);
    onDone();
    if (!r.success || !r.data) return setError(r.message ?? 'No answer from the server. Check the employee list before trying again; people already added are skipped.');
    setError('');
    setResult(r.data);
  };
  const template = () => {
    const url = URL.createObjectURL(new Blob([EMPLOYEE_IMPORT_TEMPLATE], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'employee-import-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const cell = 'px-3 py-1.5 align-top';
  return (
    <Modal
      title="Import employees"
      wide
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>{result ? 'Close' : 'Cancel'}</GhostButton>
          {!result && (
            <PrimaryButton onClick={run} disabled={busy || !preview || preview.ready === 0}>
              {busy ? 'Working…' : preview ? `Import ${people(preview.ready)}` : 'Import'}
            </PrimaryButton>
          )}
        </>
      }
    >
      <p className="text-xs text-[color:var(--text-muted)]">
        One line per person, up to {MAX_EMPLOYEE_IMPORT_ROWS}. Nothing is saved until you press Import. People already in HR are skipped, so you can fix the file and send it again.{' '}
        <button type="button" onClick={template} className="text-[color:var(--accent)] underline">
          Download the template
        </button>
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer">What goes in each column</summary>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {EMPLOYEE_IMPORT_COLUMNS.map((c) => (
            <div key={c.key} className="contents">
              <dt className="font-medium">
                {c.header}
                {c.required && ' (required)'}
              </dt>
              <dd className="text-[color:var(--text-muted)]">{c.help}</dd>
            </div>
          ))}
        </dl>
      </details>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
        <Field label="File">
          <input type="file" aria-label="Employee CSV file" accept=".csv,.tsv,.txt,text/csv" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} className="text-sm" />
        </Field>
        <Field label="Dates like 02/11/2026 are">
          <Select
            value={order}
            disabled={busy || Boolean(result)}
            onChange={(e) => {
              const o = e.target.value as DateOrder;
              setOrder(o);
              if (file) void check(file.text, o);
            }}
          >
            <option value="DMY">Day / month / year</option>
            <option value="MDY">Month / day / year</option>
          </Select>
        </Field>
      </div>
      {error && (
        <p role="alert" className="text-sm text-rose-500">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-emerald-600">
            Added {people(result.created)}.{result.skipped > 0 && ` ${people(result.skipped)} already in HR.`}
            {result.failed > 0 && ` ${people(result.failed)} not added.`}
          </p>
          <Problems items={result.problems} />
        </div>
      )}

      {preview && !result && (
        <div className="space-y-3">
          <p className="text-sm">
            {preview.ready} of {preview.total} ready
            {preview.exists > 0 && `, ${preview.exists} already in HR`}
            {preview.errors > 0 && `, ${preview.errors} to fix (left out of this import)`}.
            {preview.invites > 0 && ` ${people(preview.invites)} will get an invite email or be added to this workspace.`}
          </p>
          {preview.newDepartments.length > 0 && (
            <p className="text-xs text-amber-600">New department names, check the spelling: {preview.newDepartments.join(', ')}</p>
          )}
          {preview.ignoredColumns.length > 0 && <p className="text-xs text-amber-600">Columns not used: {preview.ignoredColumns.join(', ')}</p>}
          <div className="max-h-72 overflow-auto rounded-lg border border-[color:var(--border-subtle)]">
            <table className="w-full text-xs">
              <thead className="text-[10px] uppercase text-[color:var(--text-muted)]">
                <tr>
                  {['Row', 'Person', 'Job', 'Joined', 'Manager', 'Pay', 'Account and teams', 'Status'].map((h) => (
                    <th key={h} className="text-left px-3 py-1.5">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => (
                  <tr key={r.row} className="border-t border-[color:var(--border-subtle)]">
                    <td className={`${cell} tabular-nums`}>{r.row}</td>
                    <td className={cell}>
                      {r.name || '—'}
                      <div className="text-[color:var(--text-muted)]">{[r.email, r.employeeCode].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td className={cell}>{[r.designation, r.department].filter(Boolean).join(', ') || '—'}</td>
                    <td className={`${cell} whitespace-nowrap`}>{r.joinedDate || '—'}</td>
                    <td className={cell}>{r.manager || '—'}</td>
                    <td className={`${cell} whitespace-nowrap tabular-nums`}>{r.annualCtc === null ? '—' : `${r.currency} ${r.annualCtc.toLocaleString()}`}</td>
                    <td className={cell}>
                      {[ACCOUNT[r.account] + (r.account === 'invite' ? ` as ${r.accountRole}` : ''), ...r.teams].filter(Boolean).join(', ') || '—'}
                    </td>
                    <td className={cell}>
                      <StatusPill label={STATUS[r.status][0]} tone={STATUS[r.status][1]} />
                      {r.problems.map((p) => (
                        <div key={p} className={r.status === 'error' ? 'mt-1 text-rose-500' : 'mt-1 text-[color:var(--text-muted)]'}>
                          {p}
                        </div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {history.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer">Earlier imports ({history.length})</summary>
          <ul className="mt-2 space-y-2">
            {history.map((h) => (
              <li key={h._id}>
                {new Date(h.createdAt).toLocaleString()} · {h.fileName || 'File'} · {h.importedBy?.name ?? 'Someone'} ·{' '}
                {h.status === 'done' ? `${h.created} added, ${h.skipped} already in HR, ${h.failed} not added` : h.status === 'running' ? 'running' : 'did not finish'}
                {h.problems.length > 0 && (
                  <details className="ml-4 mt-1">
                    <summary className="cursor-pointer">Notes ({h.problems.length})</summary>
                    <Problems items={h.problems} />
                  </details>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Modal>
  );
}

function Problems({ items }: { items: EmployeeImportResult['problems'] }) {
  if (!items.length) return null;
  return (
    <ul className="max-h-48 space-y-1 overflow-auto text-xs">
      {items.map((p, i) => (
        <li key={i}>
          Row {p.row}, {p.name || 'no name'} ({p.created ? 'added' : 'not added'}): {p.reason}
        </li>
      ))}
    </ul>
  );
}
