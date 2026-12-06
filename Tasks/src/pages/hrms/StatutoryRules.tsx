import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { hrmsApi, type HrmsEmployee, type PayrollRun, type StatutoryReport, type StatutoryRule, type StatutorySlab } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { downloadCsv } from '../../lib/exportCsv';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextInput } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import { PersonMultiSelect, toPeople } from '../../components/people';
import { BASIS_LABEL, CALC_LABEL, blankRule, numOrNull, ruleSummary } from './statutoryFormat';

/**
 * Statutory deductions and contributions (AUT-59): rules HR sets up (provident fund, state insurance, professional
 * tax, income tax withholding…), and each payroll run's statutory report. Rules only change draft runs.
 */

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="text-xs text-rose-500">
      {text}
    </p>
  );
}

const idOf = (v: string | { _id: string } | null | undefined) => (v && typeof v === 'object' ? v._id : (v ?? ''));

function SlabEditor({ rule, setRule }: { rule: StatutoryRule; setRule: (r: StatutoryRule) => void }) {
  const progressive = rule.calc === 'progressive';
  const patch = (i: number, p: Partial<StatutorySlab>) => setRule({ ...rule, slabs: rule.slabs.map((s, j) => (j === i ? { ...s, ...p } : s)) });
  const numIn = (value: number | null | undefined, on: (v: number | null) => void, label: string, blank = false) => (
    <TextInput type="number" min={0} step="0.01" aria-label={label} placeholder={blank ? 'and up' : '0'} value={value ?? ''} onChange={(e) => on(blank ? numOrNull(e.target.value) : Number(e.target.value))} />
  );
  return (
    <div className="space-y-2">
      <p className="text-xs text-[color:var(--text-muted)]">
        {progressive
          ? 'Yearly wage bands and the rate on the part of the yearly wage inside each band. A twelfth is withheld each month.'
          : 'Monthly wage bands. The band the wage falls in gives the amounts: a fixed amount, a percentage of the wage, or both.'}
      </p>
      <div className={`grid gap-2 text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] ${progressive ? 'grid-cols-[1fr_1fr_1fr_auto]' : 'grid-cols-[1fr_1fr_1fr_1fr_1fr_1fr_auto]'}`}>
        <span>From</span>
        <span>To</span>
        {progressive ? (
          <span>Rate %</span>
        ) : (
          <>
            <span>Employee amt</span>
            <span>Employee %</span>
            <span>Employer amt</span>
            <span>Employer %</span>
          </>
        )}
        <span />
      </div>
      {rule.slabs.map((s, i) => (
        <div key={i} className={`grid gap-2 ${progressive ? 'grid-cols-[1fr_1fr_1fr_auto]' : 'grid-cols-[1fr_1fr_1fr_1fr_1fr_1fr_auto]'}`}>
          {numIn(s.from, (v) => patch(i, { from: v ?? 0 }), 'From')}
          {numIn(s.to, (v) => patch(i, { to: v }), 'To', true)}
          {progressive ? (
            numIn(s.employeeRate, (v) => patch(i, { employeeRate: v ?? 0 }), 'Rate')
          ) : (
            <>
              {numIn(s.employeeAmount, (v) => patch(i, { employeeAmount: v ?? 0 }), 'Employee amount')}
              {numIn(s.employeeRate, (v) => patch(i, { employeeRate: v ?? 0 }), 'Employee percent')}
              {numIn(s.employerAmount, (v) => patch(i, { employerAmount: v ?? 0 }), 'Employer amount')}
              {numIn(s.employerRate, (v) => patch(i, { employerRate: v ?? 0 }), 'Employer percent')}
            </>
          )}
          <GhostButton aria-label="Remove band" onClick={() => setRule({ ...rule, slabs: rule.slabs.filter((_, j) => j !== i) })}>
            ✕
          </GhostButton>
        </div>
      ))}
      <GhostButton
        onClick={() => {
          const last = rule.slabs[rule.slabs.length - 1];
          const from = last ? (last.to ?? last.from) + (last.to ? 1 : 0) : 0;
          setRule({ ...rule, slabs: [...rule.slabs, { from, to: null }] });
        }}
      >
        + Add band
      </GhostButton>
    </div>
  );
}

function RuleEditor({ rule, setRule, employees, components, busy, error, onSave, onCancel }: {
  rule: StatutoryRule;
  setRule: (r: StatutoryRule) => void;
  employees: HrmsEmployee[];
  components: string[];
  busy: boolean;
  error: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <ErrorLine text={error} />
      <div className="grid gap-3 sm:grid-cols-[8rem_1fr_auto]">
        <Field label="Code">
          <TextInput value={rule.code} onChange={(e) => setRule({ ...rule, code: e.target.value.toUpperCase() })} placeholder="PF" />
        </Field>
        <Field label="Name">
          <TextInput value={rule.name} onChange={(e) => setRule({ ...rule, name: e.target.value })} placeholder="Provident fund" />
        </Field>
        <label className="flex items-center gap-2 text-sm pt-5">
          <input type="checkbox" checked={rule.active} onChange={(e) => setRule({ ...rule, active: e.target.checked })} /> Active
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Worked out on">
          <Select value={rule.basis} onChange={(e) => setRule({ ...rule, basis: e.target.value as StatutoryRule['basis'] })}>
            {Object.entries(BASIS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Calculation">
          <Select value={rule.calc} onChange={(e) => setRule({ ...rule, calc: e.target.value as StatutoryRule['calc'] })}>
            {Object.entries(CALC_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {rule.basis === 'components' && (
        <Field label="Components">
          <div className="flex flex-wrap gap-1.5">
            {components.map((c) => {
              const on = rule.components.includes(c);
              return (
                <button
                  key={c}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setRule({ ...rule, components: on ? rule.components.filter((x) => x !== c) : [...rule.components, c] })}
                  className={`rounded-lg border px-2.5 py-1 text-xs ${on ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10 font-semibold' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
                >
                  {c}
                </button>
              );
            })}
          </div>
        </Field>
      )}
      {rule.calc === 'percent' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Employee share %">
            <TextInput type="number" min={0} max={100} step="0.01" value={rule.employeeRate} onChange={(e) => setRule({ ...rule, employeeRate: Number(e.target.value) })} />
          </Field>
          <Field label="Employer share %">
            <TextInput type="number" min={0} max={100} step="0.01" value={rule.employerRate} onChange={(e) => setRule({ ...rule, employerRate: Number(e.target.value) })} />
          </Field>
        </div>
      )}
      {rule.calc === 'fixed' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Employee amount">
            <TextInput type="number" min={0} step="0.01" value={rule.employeeAmount} onChange={(e) => setRule({ ...rule, employeeAmount: Number(e.target.value) })} />
          </Field>
          <Field label="Employer amount">
            <TextInput type="number" min={0} step="0.01" value={rule.employerAmount} onChange={(e) => setRule({ ...rule, employerAmount: Number(e.target.value) })} />
          </Field>
        </div>
      )}
      {(rule.calc === 'slab' || rule.calc === 'progressive') && <SlabEditor rule={rule} setRule={setRule} />}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Wage cap (blank = none)">
          <TextInput type="number" min={0} value={rule.wageCap ?? ''} onChange={(e) => setRule({ ...rule, wageCap: numOrNull(e.target.value) })} placeholder="e.g. 15000" />
        </Field>
        <Field label="Only while wage is at most">
          <TextInput type="number" min={0} value={rule.applyUpTo ?? ''} onChange={(e) => setRule({ ...rule, applyUpTo: numOrNull(e.target.value) })} placeholder="e.g. 21000" />
        </Field>
        <Field label="Rounding">
          <Select value={rule.rounding} onChange={(e) => setRule({ ...rule, rounding: e.target.value as StatutoryRule['rounding'] })}>
            <option value="nearest">Nearest whole</option>
            <option value="up">Up to whole</option>
            <option value="down">Down to whole</option>
            <option value="none">To the cent</option>
          </Select>
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
        <Field label="Locations / states (comma separated, blank = everyone)">
          <TextInput
            value={rule.locations.join(', ')}
            onChange={(e) => setRule({ ...rule, locations: e.target.value.split(',').map((x) => x.replace(/^\s+/, '')) })}
            placeholder="e.g. Kerala, Karnataka"
          />
        </Field>
        <Field label="Currency">
          <TextInput value={rule.currency ?? ''} onChange={(e) => setRule({ ...rule, currency: e.target.value.toUpperCase().slice(0, 3) })} placeholder="Any" />
        </Field>
      </div>
      <Field label="Exempt employees">
        <PersonMultiSelect
          values={rule.exemptEmployeeIds.map((x) => idOf(x as string | { _id: string }))}
          onChange={(v) => setRule({ ...rule, exemptEmployeeIds: v })}
          people={toPeople(employees.filter((e) => e.status !== 'terminated'))}
          placeholder="People it does not apply to (opted out, exempt)…"
          aria-label="Exempt employees"
        />
      </Field>
      <div className="flex justify-end gap-2">
        <GhostButton onClick={onCancel}>Cancel</GhostButton>
        <PrimaryButton onClick={onSave} disabled={busy}>
          {busy ? 'Saving…' : 'Save rule'}
        </PrimaryButton>
      </div>
    </div>
  );
}

/** Payroll → Statutory rules. */
export function StatutoryRulesModal({ canManage, onClose }: { canManage: boolean; onClose: () => void }) {
  const { token } = useAuth();
  const [rules, setRules] = useState<StatutoryRule[]>([]);
  const [employees, setEmployees] = useState<HrmsEmployee[]>([]);
  const [components, setComponents] = useState<string[]>([]);
  const [editing, setEditing] = useState<StatutoryRule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const [r, e, settings] = await Promise.all([hrmsApi.statutoryRules(token!), canManage ? hrmsApi.listEmployees(token!) : Promise.resolve(null), hrmsApi.payrollSettings(token!)]);
    if (!active()) return;
    if (settings.success && settings.data) setComponents([...settings.data.components.filter((c) => c.kind === 'earning').map((c) => c.name), 'Other allowance']);
    if (r.success && r.data) setRules(r.data);
    if (e?.success && e.data) setEmployees(e.data);
  });
  const save = async () => {
    if (!token || !editing) return;
    setBusy(true);
    const body = {
      ...editing,
      locations: editing.locations.map((l) => l.trim()).filter(Boolean),
      exemptEmployeeIds: editing.exemptEmployeeIds.map((x) => idOf(x as string | { _id: string })),
      payableAccountId: idOf(editing.payableAccountId as string | { _id: string } | null) || null,
    };
    const r = await hrmsApi.saveStatutoryRule(body, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the rule');
    setEditing(null);
    reload();
  };
  const remove = async (rule: StatutoryRule) => {
    if (!token || !rule._id || !window.confirm(`Delete ${rule.code}? Finalized payroll keeps what it worked out; drafts need recalculating.`)) return;
    const r = await hrmsApi.deleteStatutoryRule(rule._id, token);
    setError(r.success ? '' : (r.message ?? 'Could not delete'));
    reload();
  };
  return (
    <Modal title="Statutory deductions and contributions" wide onClose={onClose} footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      <p className="text-xs text-[color:var(--text-muted)]">
        Provident fund, state insurance, professional tax, income tax withholding — whatever your country and states require, as rules. They apply to
        draft runs when they are calculated; finalized runs keep what they worked out. Employer shares are a company cost, not taken from pay.
      </p>
      {!editing && <ErrorLine text={error} />}
      {editing ? (
        <RuleEditor
          rule={editing}
          setRule={setEditing}
          employees={employees}
          components={components}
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
          {rules.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No statutory rules yet.</p>}
          {rules.map((r) => (
            <div key={r._id} className={`flex flex-wrap items-start justify-between gap-2 rounded-xl border border-[color:var(--border-subtle)] px-4 py-3 ${r.active ? '' : 'opacity-60'}`}>
              <div>
                <p className="text-sm font-semibold">
                  {r.code} · {r.name} {!r.active && <StatusPill label="off" tone="slate" />}
                </p>
                <p className="text-xs text-[color:var(--text-muted)]">{ruleSummary(r)}</p>
                {r.exemptEmployeeIds.length > 0 && <p className="text-xs text-[color:var(--text-muted)]">{r.exemptEmployeeIds.length} exempt</p>}
              </div>
              {canManage && (
                <div className="flex gap-3 text-xs">
                  <button
                    type="button"
                    className="text-[color:var(--accent)] hover:underline"
                    onClick={() => {
                      setError('');
                      setEditing({ ...r });
                    }}
                  >
                    Edit
                  </button>
                  <button type="button" className="text-rose-500 hover:underline" onClick={() => remove(r)}>
                    Delete
                  </button>
                </div>
              )}
            </div>
          ))}
          {canManage && (
            <PrimaryButton
              onClick={() => {
                setError('');
                setEditing(blankRule());
              }}
            >
              New rule
            </PrimaryButton>
          )}
        </div>
      )}
    </Modal>
  );
}

/** A run's statutory summary, to check and download (a challan summary). */
export function StatutoryReportModal({ run, onClose }: { run: PayrollRun; onClose: () => void }) {
  const { token } = useAuth();
  const [report, setReport] = useState<StatutoryReport | null>(null);
  const [error, setError] = useState('');
  useLoad(token ? `${run._id}|${run.status}` : null, async (active) => {
    const r = await hrmsApi.statutoryReport(run._id, token!);
    if (!active()) return;
    if (r.success && r.data) setReport(r.data);
    else setError(r.message ?? 'Could not load the report');
  });
  const download = () => {
    if (!report) return;
    type Row = StatutoryReport['rows'][number] & { total?: number; employees?: number | string };
    const rows: Row[] = [
      ...report.rows.map((r) => ({ ...r, total: Math.round((r.employee + r.employer) * 100) / 100 })),
      ...report.totals.map((t) => ({ code: t.code, name: `${t.name} — total`, employeeCode: '', employeeName: `${t.employees} employees`, currency: t.currency, base: t.base, employee: t.employee, employer: t.employer, total: t.total })),
    ];
    downloadCsv(`statutory-${report.period}`, rows, [
      { header: 'Rule', value: (r) => r.code },
      { header: 'Rule name', value: (r) => r.name },
      { header: 'Employee code', value: (r) => r.employeeCode },
      { header: 'Employee', value: (r) => r.employeeName },
      { header: 'Currency', value: (r) => r.currency },
      { header: 'Wage', value: (r) => r.base },
      { header: 'Employee share', value: (r) => r.employee },
      { header: 'Employer share', value: (r) => r.employer },
      { header: 'Total', value: (r) => r.total },
    ]);
  };
  return (
    <Modal
      title={`Statutory report · ${run.period}`}
      wide
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Close</GhostButton>
          <PrimaryButton onClick={download} disabled={!report?.rows.length}>
            Download CSV
          </PrimaryButton>
        </>
      }
    >
      <ErrorLine text={error} />
      {run.status === 'draft' && <p className="text-xs text-amber-600">This run is still a draft; the figures can change until it is finalized.</p>}
      {!report ? (
        !error && <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : report.totals.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No statutory deductions in this run.</p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left py-2">Rule</th>
              <th className="text-right py-2">Employees</th>
              <th className="text-right py-2">Wages</th>
              <th className="text-right py-2">Employee share</th>
              <th className="text-right py-2">Employer share</th>
              <th className="text-right py-2">To pay over</th>
            </tr>
          </thead>
          <tbody>
            {report.totals.map((t) => (
              <tr key={`${t.code}-${t.currency}`} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-2">
                  <span className="font-medium">{t.code}</span> <span className="text-[color:var(--text-muted)]">{t.name}</span>
                </td>
                <td className="py-2 text-right tabular-nums">{t.employees}</td>
                <td className="py-2 text-right tabular-nums">{money(t.base, t.currency)}</td>
                <td className="py-2 text-right tabular-nums">{money(t.employee, t.currency)}</td>
                <td className="py-2 text-right tabular-nums">{money(t.employer, t.currency)}</td>
                <td className="py-2 text-right tabular-nums font-semibold">{money(t.total, t.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}
