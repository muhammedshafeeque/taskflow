/**
 * Statutory rules HR sets up (AUT-59), and the monthly statutory report (a challan summary) for a payroll run.
 * Rules only change what draft runs work out: finalized runs keep the lines they were finalized with.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { LedgerAccount } from '../ledger/ledger.models';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsStatutoryRule, type StatutorySlab } from './models/hrmsStatutoryRule.model';

const BASES = ['basic', 'salary', 'gross', 'components'] as const;
const CALCS = ['percent', 'fixed', 'slab', 'progressive'] as const;
const ROUNDINGS = ['nearest', 'up', 'down', 'none'] as const;
const round2 = (n: number) => Math.round(n * 100) / 100;

function num(v: unknown, label: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, `${label} must be a number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ' up'}`);
  return round2(n);
}
const optionalLimit = (v: unknown, label: string) => (v === undefined || v === null || v === '' ? null : num(v, label, { min: 0.01 }));
const oneOf = <T extends string>(v: unknown, list: readonly T[], label: string, fallback: T): T => {
  if (v === undefined || v === null || v === '') return fallback;
  if (!(list as readonly string[]).includes(String(v))) throw new ApiError(400, `${label} must be one of: ${list.join(', ')}`);
  return v as T;
};

function cleanSlabs(raw: unknown, calc: string): StatutorySlab[] {
  if (calc !== 'slab' && calc !== 'progressive') return [];
  if (!Array.isArray(raw) || !raw.length) throw new ApiError(400, calc === 'slab' ? 'Add at least one wage slab' : 'Add at least one tax band');
  if (raw.length > 30) throw new ApiError(400, 'Up to 30 slabs');
  const slabs = raw.map((s: Record<string, unknown>, i) => {
    const from = num(s.from, `Slab ${i + 1} from`);
    const to = s.to === undefined || s.to === null || s.to === '' ? null : num(s.to, `Slab ${i + 1} to`);
    if (to !== null && to < from) throw new ApiError(400, `Slab ${i + 1} ends before it starts`);
    return {
      from,
      to,
      employeeAmount: num(s.employeeAmount, `Slab ${i + 1} employee amount`),
      employerAmount: calc === 'progressive' ? 0 : num(s.employerAmount, `Slab ${i + 1} employer amount`),
      employeeRate: num(s.employeeRate, `Slab ${i + 1} employee %`, { max: 100 }),
      employerRate: calc === 'progressive' ? 0 : num(s.employerRate, `Slab ${i + 1} employer %`, { max: 100 }),
    };
  });
  const sorted = [...slabs].sort((a, b) => a.from - b.from);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    if (prev.to === null || sorted[i].from <= prev.to) throw new ApiError(400, `Slabs overlap around ${sorted[i].from}`);
  }
  return sorted;
}

async function cleanRule(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>) {
  const code = String(input.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,11}$/.test(code)) throw new ApiError(400, 'Code is 1–12 letters, digits, - or _, e.g. PF');
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new ApiError(400, 'Give the rule a name');
  const basis = oneOf(input.basis, BASES, 'Basis', 'basic');
  const components = Array.isArray(input.components) ? [...new Set(input.components.map((c) => String(c).trim()).filter(Boolean))].slice(0, 30) : [];
  if (basis === 'components' && !components.length) throw new ApiError(400, 'Choose the salary components it is worked out on');
  const calc = oneOf(input.calc, CALCS, 'Calculation', 'percent');
  const employeeRate = calc === 'percent' ? num(input.employeeRate, 'Employee %', { max: 100 }) : 0;
  const employerRate = calc === 'percent' ? num(input.employerRate, 'Employer %', { max: 100 }) : 0;
  const employeeAmount = calc === 'fixed' ? num(input.employeeAmount, 'Employee amount') : 0;
  const employerAmount = calc === 'fixed' ? num(input.employerAmount, 'Employer amount') : 0;
  const slabs = cleanSlabs(input.slabs, calc);
  if (calc === 'percent' && !employeeRate && !employerRate) throw new ApiError(400, 'Set an employee or employer percentage');
  if (calc === 'fixed' && !employeeAmount && !employerAmount) throw new ApiError(400, 'Set an employee or employer amount');
  const locations = Array.isArray(input.locations) ? [...new Set(input.locations.map((l) => String(l).trim()).filter(Boolean))].slice(0, 100) : [];
  const exempt = Array.isArray(input.exemptEmployeeIds) ? [...new Set(input.exemptEmployeeIds.map(String))] : [];
  if (exempt.some((id) => !mongoose.isValidObjectId(id))) throw new ApiError(400, 'Unknown employee in exemptions');
  if (exempt.length && (await HrmsEmployee.countDocuments({ _id: { $in: exempt }, taskflowOrganizationId: orgOid })) !== exempt.length) {
    throw new ApiError(400, 'Unknown employee in exemptions');
  }
  const currency = String(input.currency ?? '').trim().toUpperCase();
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new ApiError(400, 'Currency is a 3-letter code such as INR, or blank for any');
  let payableAccountId: mongoose.Types.ObjectId | null = null;
  if (input.payableAccountId) {
    const acct = mongoose.isValidObjectId(input.payableAccountId)
      ? await LedgerAccount.findOne({ _id: input.payableAccountId, taskflowOrganizationId: orgOid }).select('type').lean()
      : null;
    if (!acct) throw new ApiError(400, 'Unknown ledger account');
    if (acct.type !== 'liability') throw new ApiError(400, 'Contributions are owed, so the account must be a liability account');
    payableAccountId = acct._id as mongoose.Types.ObjectId;
  }
  return {
    code,
    name,
    active: input.active === undefined ? true : Boolean(input.active),
    basis,
    components: basis === 'components' ? components : [],
    calc,
    employeeRate,
    employerRate,
    employeeAmount,
    employerAmount,
    slabs,
    wageCap: optionalLimit(input.wageCap, 'Wage cap'),
    applyUpTo: optionalLimit(input.applyUpTo, 'Applies up to'),
    locations,
    exemptEmployeeIds: exempt.map((id) => new mongoose.Types.ObjectId(id)),
    rounding: oneOf(input.rounding, ROUNDINGS, 'Rounding', 'nearest'),
    currency,
    payableAccountId,
  };
}

export async function listStatutoryRules(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return HrmsStatutoryRule.find({ taskflowOrganizationId: orgOid }).populate('exemptEmployeeIds', 'name employeeCode').populate('payableAccountId', 'code name').sort({ active: -1, code: 1 }).lean();
}

export async function saveStatutoryRule(workspaceId: string | null | undefined, input: Record<string, unknown>, actorId: string, id?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const fields = await cleanRule(orgOid, input);
  try {
    if (!id) {
      const rule = await HrmsStatutoryRule.create({ taskflowOrganizationId: orgOid, ...fields });
      logAudit({ userId: actorId, action: 'hr.statutory_rule.create', resourceType: 'hr_statutory_rule', resourceId: String(rule._id), meta: { code: fields.code, calc: fields.calc } });
      return rule.toObject();
    }
    if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Rule not found');
    const before = await HrmsStatutoryRule.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
    if (!before) throw new ApiError(404, 'Rule not found');
    const rule = await HrmsStatutoryRule.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: fields }, { new: true }).lean();
    const changed = (Object.keys(fields) as Array<keyof typeof fields>).filter((k) => JSON.stringify(before[k as keyof typeof before] ?? null) !== JSON.stringify(fields[k] ?? null));
    logAudit({ userId: actorId, action: 'hr.statutory_rule.update', resourceType: 'hr_statutory_rule', resourceId: id, meta: { code: fields.code, changed } });
    return rule;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `There is already a rule with code ${fields.code}`);
    throw err;
  }
}

/** Finalized runs keep their lines (stored on the payslips), so a rule can always be deleted. */
export async function deleteStatutoryRule(workspaceId: string | null | undefined, id: string, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Rule not found');
  const rule = await HrmsStatutoryRule.findOneAndDelete({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!rule) throw new ApiError(404, 'Rule not found');
  logAudit({ userId: actorId, action: 'hr.statutory_rule.delete', resourceType: 'hr_statutory_rule', resourceId: id, meta: { code: rule.code } });
  return { deleted: true };
}

// ── Report ──────────────────────────────────────────────────────────────────

type ReportRow = { code: string; name: string; employeeCode: string; employeeName: string; currency: string; base: number; employee: number; employer: number };

/** A run's statutory lines by rule, with totals per rule and currency: what to pay over (a challan summary). */
export async function statutoryReport(workspaceId: string | null | undefined, runId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(runId)) throw new ApiError(404, 'Payroll run not found');
  const run = await HrmsPayrollRun.findOne({ _id: runId, taskflowOrganizationId: orgOid }).lean();
  if (!run) throw new ApiError(404, 'Payroll run not found');
  const rows: ReportRow[] = run.payslips.flatMap((p) =>
    (p.statutory ?? []).map((l) => ({
      code: l.code ?? '',
      name: l.name ?? '',
      employeeCode: p.employeeCode ?? '',
      employeeName: p.name ?? '',
      currency: p.currency || 'USD',
      base: l.base ?? 0,
      employee: l.employee ?? 0,
      employer: l.employer ?? 0,
    }))
  );
  rows.sort((a, b) => a.code.localeCompare(b.code) || a.employeeCode.localeCompare(b.employeeCode));
  const totals = new Map<string, { code: string; name: string; currency: string; employees: number; base: number; employee: number; employer: number; total: number }>();
  for (const r of rows) {
    const k = `${r.code}|${r.currency}`;
    const t = totals.get(k) ?? { code: r.code, name: r.name, currency: r.currency, employees: 0, base: 0, employee: 0, employer: 0, total: 0 };
    t.employees++;
    t.base = round2(t.base + r.base);
    t.employee = round2(t.employee + r.employee);
    t.employer = round2(t.employer + r.employer);
    t.total = round2(t.employee + t.employer);
    totals.set(k, t);
  }
  return { period: run.period, status: run.status, rows, totals: [...totals.values()] };
}

const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  // Leading = + - @ would be read as a formula by spreadsheets.
  const safe = /^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function statutoryReportCsv(report: Awaited<ReturnType<typeof statutoryReport>>): string {
  const lines = [['Rule', 'Rule name', 'Employee code', 'Employee', 'Currency', 'Wage', 'Employee share', 'Employer share', 'Total'].join(',')];
  for (const r of report.rows) lines.push([r.code, r.name, r.employeeCode, r.employeeName, r.currency, r.base, r.employee, r.employer, round2(r.employee + r.employer)].map(csvCell).join(','));
  lines.push('');
  lines.push(['Totals', '', 'Employees', '', 'Currency', 'Wage', 'Employee share', 'Employer share', 'Total'].join(','));
  for (const t of report.totals) lines.push([t.code, t.name, t.employees, '', t.currency, t.base, t.employee, t.employer, t.total].map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
}
