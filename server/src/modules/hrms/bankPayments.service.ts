/**
 * Bank payment files for salary payouts (AUT-60): employees' bank details (pay rights only, encrypted, audited),
 * bank file formats HR sets up, and the file for a finalized run with net pay per employee. People missing bank
 * details are listed before a file is made, and marking a run paid records which file was used.
 */
import { roundMoney } from '../../shared/money';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { guardSoon } from '../guard/guard.realtime';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { BANK_FILE_FIELDS, HrmsBankAccount, HrmsBankFile, HrmsBankFileFormat, type BankFileField, type IHrmsBankAccount, type IHrmsBankFileFormat } from './models/hrmsBank.model';
import type { PayAccess } from './payAccess';
import { type Reach, assertReaches, employeeFilter } from './dataScope';
import { lookupIfsc } from './ifsc';
import { checkIban } from './iban';

type Oid = mongoose.Types.ObjectId;
const round2 = (n: number) => Math.round(n * 100) / 100;
const ROUTING_TYPES = ['ifsc', 'sort_code', 'aba', 'bsb', 'swift', 'other'] as const;
type RoutingType = (typeof ROUTING_TYPES)[number];

function needSee(access: PayAccess) {
  if (!access.see) throw new ApiError(403, 'Bank details need the salary or payroll permission');
}
function needSet(access: PayAccess) {
  if (!access.set) throw new ApiError(403, 'Changing bank details needs the manage salary or payroll permission');
}

// ── Validation ──────────────────────────────────────────────────────────────

/** Is the IBAN valid for its country (AUT-271: country, length, layout and check digits)? */
export function validIban(iban: string): boolean {
  return checkIban(iban).ok;
}

const ROUTING_RULES: Record<RoutingType, { re: RegExp; clean: (s: string) => string; message: string }> = {
  ifsc: { re: /^[A-Z]{4}0[A-Z0-9]{6}$/, clean: (s) => s.toUpperCase().replace(/\s/g, ''), message: 'An IFSC is 11 characters, like HDFC0001234' },
  sort_code: { re: /^\d{6}$/, clean: (s) => s.replace(/[\s-]/g, ''), message: 'A sort code is 6 digits, like 12-34-56' },
  aba: { re: /^\d{9}$/, clean: (s) => s.replace(/\s/g, ''), message: 'A routing number is 9 digits' },
  bsb: { re: /^\d{6}$/, clean: (s) => s.replace(/[\s-]/g, ''), message: 'A BSB is 6 digits, like 062-000' },
  swift: { re: /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/, clean: (s) => s.toUpperCase().replace(/\s/g, ''), message: 'A SWIFT/BIC code is 8 or 11 characters' },
  other: { re: /^[A-Za-z0-9 ./-]{0,34}$/, clean: (s) => s.trim(), message: 'The bank code can be up to 34 letters and digits' },
};

/** `savedIban`: the IBAN already on file. If it is sent again unchanged and fails the newer check, it is kept with a warning, not refused (AUT-271). */
export function cleanBankInput(input: Record<string, unknown>, opts: { savedIban?: string } = {}) {
  const accountName = String(input.accountName ?? '').trim().slice(0, 100);
  if (!accountName) throw new ApiError(400, 'Give the name on the account');
  const accountNumber = String(input.accountNumber ?? '').replace(/[\s-]/g, '');
  if (!/^[A-Za-z0-9]{4,34}$/.test(accountNumber)) throw new ApiError(400, 'The account number is 4 to 34 letters and digits');
  const routingType = (ROUTING_TYPES as readonly string[]).includes(String(input.routingType)) ? (input.routingType as RoutingType) : 'other';
  const rule = ROUTING_RULES[routingType];
  const routingCode = rule.clean(String(input.routingCode ?? ''));
  if (routingType !== 'other' && !routingCode) throw new ApiError(400, rule.message);
  if (routingCode && !rule.re.test(routingCode)) throw new ApiError(400, rule.message);
  const iban = String(input.iban ?? '').toUpperCase().replace(/\s/g, '');
  let ibanWarning: string | undefined;
  if (iban) {
    const check = checkIban(iban);
    if (!check.ok && iban === opts.savedIban) ibanWarning = `The IBAN on file fails the check: ${check.message}`;
    else if (!check.ok) throw new ApiError(400, check.message, { field: 'iban', reason: check.reason, ...(check.expectedLength ? { expectedLength: check.expectedLength } : {}) });
  }
  return {
    accountName,
    accountNumber,
    iban,
    routingType,
    routingCode,
    bankName: String(input.bankName ?? '').trim().slice(0, 100) || undefined,
    branch: String(input.branch ?? '').trim().slice(0, 100) || undefined,
    ibanWarning,
  };
}

const mask = (last4: string) => `••••${last4}`;

function masked(a: Pick<IHrmsBankAccount, 'accountName' | 'last4' | 'routingType' | 'routingCode' | 'bankName' | 'branch' | 'ibanEnc' | 'updatedAt'>) {
  return {
    accountName: a.accountName,
    accountNumber: mask(a.last4),
    hasIban: Boolean(a.ibanEnc),
    routingType: a.routingType,
    routingCode: a.routingCode,
    bankName: a.bankName ?? '',
    branch: a.branch ?? '',
    updatedAt: a.updatedAt,
  };
}

// ── Bank details ────────────────────────────────────────────────────────────

/** Everyone in reach, with masked bank details (or none yet). */
export async function listBankDetails(workspaceId: string | null | undefined, access: PayAccess, reach: Reach = null) {
  needSee(access);
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const employees = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, ...employeeFilter(reach) }).select('name employeeCode department status').sort({ name: 1 }).lean();
  const accounts = await HrmsBankAccount.find({ taskflowOrganizationId: orgOid, employeeId: { $in: employees.map((e) => e._id) } }).lean();
  const byEmployee = new Map(accounts.map((a) => [String(a.employeeId), a]));
  return employees.map((e) => {
    const a = byEmployee.get(String(e._id));
    return { employeeId: String(e._id), name: e.name, employeeCode: e.employeeCode, department: e.department, status: e.status, bank: a ? masked(a) : null };
  });
}

/** One person's full bank details. Every look is audited. */
export async function getBankDetails(workspaceId: string | null | undefined, employeeId: string, access: PayAccess, actorId: string, reach: Reach = null) {
  needSee(access);
  assertReaches(reach, employeeId);
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  const a = await HrmsBankAccount.findOne({ taskflowOrganizationId: orgOid, employeeId }).lean();
  if (!a) return null;
  logAudit({ userId: actorId, action: 'hr.bank.view', resourceType: 'employee', resourceId: employeeId, meta: { account: mask(a.last4) } });
  const iban = a.ibanEnc ? decryptSecret(a.ibanEnc) : '';
  // Saved before the country check (AUT-271): marked, never blocked.
  const check = iban ? checkIban(iban) : null;
  return { ...masked(a), accountNumber: decryptSecret(a.accountNumberEnc), iban, ...(check && !check.ok ? { ibanWarning: check.message } : {}) };
}

export async function setBankDetails(
  workspaceId: string | null | undefined,
  employeeId: string,
  input: Record<string, unknown>,
  access: PayAccess,
  actorId: string,
  reach: Reach = null,
  opts: { viaDetailChange?: boolean } = {}
) {
  needSet(access);
  assertReaches(reach, employeeId);
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  const employee = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('_id').lean();
  if (!employee) throw new ApiError(404, 'Employee not found');
  const before = await HrmsBankAccount.findOne({ taskflowOrganizationId: orgOid, employeeId }).lean();
  const savedIban = (() => {
    try {
      return before?.ibanEnc ? decryptSecret(before.ibanEnc) : undefined;
    } catch {
      return undefined;
    }
  })();
  const clean = cleanBankInput(input, { savedIban });
  // AUT-270: a known IFSC fills the bank and branch left empty; an unknown one is saved with a warning.
  const ifsc = clean.routingType === 'ifsc' ? await lookupIfsc(clean.routingCode) : null;
  if (ifsc?.bank && !clean.bankName) clean.bankName = ifsc.bank.slice(0, 100);
  if (ifsc?.branch && !clean.branch) clean.branch = ifsc.branch.slice(0, 100);
  const fields = {
    accountName: clean.accountName,
    accountNumberEnc: encryptSecret(clean.accountNumber),
    ibanEnc: clean.iban ? encryptSecret(clean.iban) : undefined,
    last4: clean.accountNumber.slice(-4),
    routingType: clean.routingType,
    routingCode: clean.routingCode,
    bankName: clean.bankName,
    branch: clean.branch,
    updatedBy: new mongoose.Types.ObjectId(actorId),
  };
  const saved = await HrmsBankAccount.findOneAndUpdate(
    { taskflowOrganizationId: orgOid, employeeId },
    { $set: fields, ...(clean.iban ? {} : { $unset: { ibanEnc: 1 } }) },
    { upsert: true, new: true }
  ).lean();
  // What changed, never the numbers themselves.
  const changed: string[] = [];
  if (!before) changed.push('added');
  else {
    if (before.accountName !== clean.accountName) changed.push('account name');
    // A stored value that can't be read (older or damaged data) counts as changed; it must not block the new details.
    const readable = (enc?: string | null) => { if (!enc) return ''; try { return decryptSecret(enc); } catch { return null; } };
    if (readable(before.accountNumberEnc) !== clean.accountNumber) changed.push('account number');
    if (readable(before.ibanEnc) !== (clean.iban ?? '')) changed.push('IBAN');
    if (before.routingType !== clean.routingType || before.routingCode !== clean.routingCode) changed.push('bank code');
    if ((before.bankName ?? undefined) !== clean.bankName || (before.branch ?? undefined) !== clean.branch) changed.push('bank or branch');
  }
  logAudit({
    userId: actorId,
    action: before ? 'hr.bank.update' : 'hr.bank.add',
    resourceType: 'employee',
    resourceId: employeeId,
    meta: { changed, from: before ? mask(before.last4) : null, to: mask(fields.last4) },
  });
  guardSoon(orgOid, 'payroll_bank_change', 'access_own_record');
  // HR's own edits go in the same history as changes asked for from Me (AUT-184).
  if (!opts.viaDetailChange && changed.length) {
    const line = (a: { accountName?: string; last4: string; bankName?: string | null; routingCode?: string | null }) => [a.accountName, mask(a.last4), a.bankName, a.routingCode].filter(Boolean).join(' · ');
    await (await import('./myDetails.service')).recordBankEdit(orgOid, employee._id, before ? line(before) : '—', line(fields), actorId).catch(() => undefined);
  }
  const warning = [ifsc?.warning, clean.ibanWarning].filter(Boolean).join(' ');
  return { ...masked(saved!), ...(warning ? { warning } : {}) };
}

export async function deleteBankDetails(workspaceId: string | null | undefined, employeeId: string, access: PayAccess, actorId: string, reach: Reach = null) {
  needSet(access);
  assertReaches(reach, employeeId);
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const gone = await HrmsBankAccount.findOneAndDelete({ taskflowOrganizationId: orgOid, employeeId }).lean();
  if (!gone) throw new ApiError(404, 'No bank details to remove');
  logAudit({ userId: actorId, action: 'hr.bank.remove', resourceType: 'employee', resourceId: employeeId, meta: { account: mask(gone.last4) } });
  return { removed: true };
}

// ── Formats ─────────────────────────────────────────────────────────────────

type FormatShape = Pick<IHrmsBankFileFormat, 'name' | 'delimiter' | 'header' | 'columns' | 'amountDecimals' | 'dateFormat' | 'referenceTemplate' | 'fileExtension'> & { _id: string | Oid };

/** The built-in layout: always available, one row per employee with net pay. */
export const GENERIC_FORMAT: FormatShape = {
  _id: 'generic',
  name: 'Generic CSV',
  delimiter: ',',
  header: true,
  columns: [
    { header: 'Employee code', field: 'employeeCode' },
    { header: 'Employee name', field: 'employeeName' },
    { header: 'Account name', field: 'accountName' },
    { header: 'Account number', field: 'accountNumber' },
    { header: 'IBAN', field: 'iban' },
    { header: 'Bank code', field: 'routingCode' },
    { header: 'Bank code type', field: 'routingType' },
    { header: 'Bank', field: 'bankName' },
    { header: 'Amount', field: 'amount' },
    { header: 'Currency', field: 'currency' },
    { header: 'Payment date', field: 'paymentDate' },
    { header: 'Reference', field: 'reference' },
  ],
  amountDecimals: 2,
  dateFormat: 'YYYY-MM-DD',
  referenceTemplate: 'Salary {period}',
  fileExtension: 'csv',
};

function cleanFormat(input: Record<string, unknown>) {
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new ApiError(400, 'Give the format a name');
  if (name.toLowerCase() === GENERIC_FORMAT.name.toLowerCase()) throw new ApiError(400, 'That name is the built-in format');
  const delimiter = [',', ';', '\t', '|'].includes(String(input.delimiter)) ? (input.delimiter as FormatShape['delimiter']) : ',';
  if (!Array.isArray(input.columns) || !input.columns.length) throw new ApiError(400, 'Add at least one column');
  if (input.columns.length > 40) throw new ApiError(400, 'Up to 40 columns');
  const columns = input.columns.map((c: Record<string, unknown>, i: number) => {
    const field = String(c.field ?? '') as BankFileField;
    if (!(BANK_FILE_FIELDS as readonly string[]).includes(field)) throw new ApiError(400, `Column ${i + 1}: unknown field ${field || '(none)'}`);
    const value = field === 'text' ? String(c.value ?? '').slice(0, 100) : undefined;
    return { header: String(c.header ?? '').slice(0, 60), field, ...(value !== undefined ? { value } : {}) };
  });
  if (!columns.some((c) => c.field === 'amount')) throw new ApiError(400, 'A payment file needs an amount column');
  if (!columns.some((c) => c.field === 'accountNumber' || c.field === 'iban')) throw new ApiError(400, 'A payment file needs an account number or IBAN column');
  const decimals = Number(input.amountDecimals ?? 2);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) throw new ApiError(400, 'Decimal places must be 0–3');
  const dateFormat = ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYYMMDD'].includes(String(input.dateFormat)) ? (input.dateFormat as FormatShape['dateFormat']) : 'YYYY-MM-DD';
  return {
    name,
    delimiter,
    header: input.header === undefined ? true : Boolean(input.header),
    columns,
    amountDecimals: decimals,
    dateFormat,
    referenceTemplate: String(input.referenceTemplate ?? 'Salary {period}').slice(0, 140),
    fileExtension: input.fileExtension === 'txt' ? ('txt' as const) : ('csv' as const),
  };
}

export async function listBankFormats(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const custom = await HrmsBankFileFormat.find({ taskflowOrganizationId: orgOid }).sort({ name: 1 }).lean();
  return [{ ...GENERIC_FORMAT, builtIn: true }, ...custom.map((f) => ({ ...f, builtIn: false }))];
}

export async function saveBankFormat(workspaceId: string | null | undefined, input: Record<string, unknown>, actorId: string, id?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const fields = cleanFormat(input);
  try {
    const saved = id
      ? await HrmsBankFileFormat.findOneAndUpdate({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgOid }, { $set: fields }, { new: true }).lean()
      : (await HrmsBankFileFormat.create({ taskflowOrganizationId: orgOid, ...fields })).toObject();
    if (!saved) throw new ApiError(404, 'Format not found');
    logAudit({ userId: actorId, action: id ? 'hr.bank_format.update' : 'hr.bank_format.create', resourceType: 'hr_bank_format', resourceId: String(saved._id), meta: { name: fields.name } });
    return saved;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `There is already a format called ${fields.name}`);
    throw err;
  }
}

export async function deleteBankFormat(workspaceId: string | null | undefined, id: string, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const gone = mongoose.isValidObjectId(id) ? await HrmsBankFileFormat.findOneAndDelete({ _id: id, taskflowOrganizationId: orgOid }).lean() : null;
  if (!gone) throw new ApiError(404, 'Format not found');
  logAudit({ userId: actorId, action: 'hr.bank_format.delete', resourceType: 'hr_bank_format', resourceId: id, meta: { name: gone.name } });
  return { deleted: true };
}

// ── The file ────────────────────────────────────────────────────────────────

async function loadRun(orgOid: Oid, runId: string) {
  if (!mongoose.isValidObjectId(runId)) throw new ApiError(404, 'Payroll run not found');
  const run = await HrmsPayrollRun.findOne({ _id: runId, taskflowOrganizationId: orgOid }).lean();
  if (!run) throw new ApiError(404, 'Payroll run not found');
  return run;
}

/**
 * Who would be paid by a bank file for this run and currency, and who can't be: no bank details, paid in another
 * currency, or nothing to pay. Shown before the file is made.
 */
export async function checkBankFile(workspaceId: string | null | undefined, runId: string, currency?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const run = await loadRun(orgOid, runId);
  const currencies = [...new Set(run.payslips.map((p) => p.currency || 'USD'))];
  const cur = (currency || run.totals?.currency || currencies[0] || 'USD').toUpperCase();
  const accounts = await HrmsBankAccount.find({ taskflowOrganizationId: orgOid, employeeId: { $in: run.payslips.map((p) => p.employeeId) } }).lean();
  const byEmployee = new Map(accounts.map((a) => [String(a.employeeId), a]));
  const ready: Array<{ employeeId: string; name: string; employeeCode: string; net: number; account: IHrmsBankAccount }> = [];
  const missing: Array<{ employeeId: string; name: string; employeeCode: string; net: number }> = [];
  const otherCurrency: Array<{ employeeId: string; name: string; currency: string; net: number }> = [];
  /** AUT-270: people whose IFSC is unknown or retired, listed before the file is made (they are still paid). */
  const ifscWarnings: Array<{ employeeId: string; name: string; ifsc: string; retired: boolean; message: string }> = [];
  const nothingToPay: Array<{ employeeId: string; name: string }> = [];
  for (const p of run.payslips) {
    const base = { employeeId: String(p.employeeId), name: p.name ?? '', employeeCode: p.employeeCode ?? '' };
    if ((p.currency || 'USD') !== cur) otherCurrency.push({ ...base, currency: p.currency || 'USD', net: p.net ?? 0 });
    else if (!((p.net ?? 0) > 0)) nothingToPay.push(base);
    else {
      const account = byEmployee.get(base.employeeId);
      // In the currency's decimal places: 3 for KWD (AUT-257).
      if (account) {
        ready.push({ ...base, net: roundMoney(p.net ?? 0, cur), account: account as IHrmsBankAccount });
        if (account.routingType === 'ifsc' && account.routingCode) {
          const hit = await lookupIfsc(account.routingCode);
          if (hit.known === false) ifscWarnings.push({ employeeId: base.employeeId, name: base.name, ifsc: hit.ifsc, retired: !!hit.retired, message: hit.warning ?? '' });
        }
      }
      else missing.push({ ...base, net: roundMoney(p.net ?? 0, cur) });
    }
  }
  return {
    run,
    currency: cur,
    currencies,
    canMake: run.status === 'finalized' || run.status === 'paid',
    ready,
    missing,
    otherCurrency,
    nothingToPay,
    ifscWarnings,
    total: roundMoney(ready.reduce((s, r) => s + r.net, 0), cur),
  };
}

/** The check, as the screen shows it (no account details). */
export async function bankFilePreview(workspaceId: string | null | undefined, runId: string, currency?: string) {
  const c = await checkBankFile(workspaceId, runId, currency);
  return {
    period: c.run.period,
    status: c.run.status,
    canMake: c.canMake,
    currency: c.currency,
    currencies: c.currencies,
    ready: c.ready.map((r) => ({ employeeId: r.employeeId, name: r.name, employeeCode: r.employeeCode, net: r.net, account: mask(r.account.last4) })),
    missing: c.missing,
    otherCurrency: c.otherCurrency,
    nothingToPay: c.nothingToPay,
    ifscWarnings: c.ifscWarnings,
    total: c.total,
  };
}

function formatDate(d: Date, f: FormatShape['dateFormat']) {
  const [y, m, day] = d.toISOString().slice(0, 10).split('-');
  if (f === 'DD/MM/YYYY') return `${day}/${m}/${y}`;
  if (f === 'MM/DD/YYYY') return `${m}/${day}/${y}`;
  if (f === 'YYYYMMDD') return `${y}${m}${day}`;
  return `${y}-${m}-${day}`;
}

function cell(v: string, delimiter: string) {
  return v.includes(delimiter) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Writes the rows in a format. Exported for tests. */
export function renderBankFile(
  format: FormatShape,
  rows: Array<{ employeeCode: string; employeeName: string; email: string; accountName: string; accountNumber: string; iban: string; routingCode: string; routingType: string; bankName: string; branch: string; amount: number }>,
  ctx: { currency: string; period: string; paymentDate: Date }
): string {
  const lines: string[] = [];
  if (format.header) lines.push(format.columns.map((c) => cell(c.header, format.delimiter)).join(format.delimiter));
  for (const r of rows) {
    const reference = format.referenceTemplate.replace(/\{period\}/g, ctx.period).replace(/\{code\}/g, r.employeeCode).replace(/\{name\}/g, r.employeeName);
    const values: Record<BankFileField, string> = {
      employeeCode: r.employeeCode,
      employeeName: r.employeeName,
      email: r.email,
      accountName: r.accountName,
      accountNumber: r.accountNumber,
      iban: r.iban,
      routingCode: r.routingCode,
      routingType: r.routingType,
      bankName: r.bankName,
      branch: r.branch,
      amount: r.amount.toFixed(format.amountDecimals),
      currency: ctx.currency,
      period: ctx.period,
      paymentDate: formatDate(ctx.paymentDate, format.dateFormat),
      reference,
      text: '',
    };
    lines.push(format.columns.map((c) => cell(c.field === 'text' ? (c.value ?? '') : values[c.field], format.delimiter)).join(format.delimiter));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Make the bank payment file for a finalized (or paid) run in one currency. People missing bank details are
 * refused unless the caller chose to leave them out; either way they are listed on the record.
 */
export async function makeBankFile(
  workspaceId: string | null | undefined,
  runId: string,
  input: { formatId?: unknown; currency?: unknown; paymentDate?: unknown; excludeMissing?: unknown },
  actorId: string
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const check = await checkBankFile(workspaceId, runId, input.currency ? String(input.currency) : undefined);
  if (!check.canMake) throw new ApiError(409, 'Finalize the run before making its bank file');
  if (check.missing.length && !input.excludeMissing) {
    throw new ApiError(409, `${check.missing.length} ${check.missing.length === 1 ? 'person has' : 'people have'} no bank details: ${check.missing.map((m) => m.name).join(', ')}`, {
      missing: check.missing,
    });
  }
  if (!check.ready.length) throw new ApiError(400, 'Nobody in this run can be paid by bank file');
  let format: FormatShape = GENERIC_FORMAT;
  if (input.formatId && input.formatId !== 'generic') {
    const f = mongoose.isValidObjectId(input.formatId) ? await HrmsBankFileFormat.findOne({ _id: input.formatId, taskflowOrganizationId: orgOid }).lean() : null;
    if (!f) throw new ApiError(404, 'Format not found');
    format = f as FormatShape;
  }
  const paymentDate = input.paymentDate ? new Date(`${String(input.paymentDate).slice(0, 10)}T00:00:00Z`) : new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(paymentDate.getTime())) throw new ApiError(400, 'Payment date must look like 2026-12-31');
  const emails = new Map(
    (await HrmsEmployee.find({ _id: { $in: check.ready.map((r) => r.employeeId) } }).select('email').lean()).map((e) => [String(e._id), e.email ?? ''])
  );
  const rows = check.ready.map((r) => ({
    employeeCode: r.employeeCode,
    employeeName: r.name,
    email: emails.get(r.employeeId) ?? '',
    accountName: r.account.accountName,
    accountNumber: decryptSecret(r.account.accountNumberEnc),
    iban: r.account.ibanEnc ? decryptSecret(r.account.ibanEnc) : '',
    routingCode: r.account.routingCode ?? '',
    routingType: r.account.routingType ?? '',
    bankName: r.account.bankName ?? '',
    branch: r.account.branch ?? '',
    amount: r.net,
  }));
  const content = renderBankFile(format, rows, { currency: check.currency, period: check.run.period, paymentDate });
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const fileName = `salary-${check.run.period}-${check.currency}-${format.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${format.fileExtension}`;
  const excluded = [
    ...check.missing.map((m) => ({ employeeId: new mongoose.Types.ObjectId(m.employeeId), name: m.name, reason: 'No bank details' })),
    ...check.otherCurrency.map((m) => ({ employeeId: new mongoose.Types.ObjectId(m.employeeId), name: m.name, reason: `Paid in ${m.currency}` })),
  ];
  const record = await HrmsBankFile.create({
    taskflowOrganizationId: orgOid,
    runId: check.run._id,
    period: check.run.period,
    formatId: format._id === 'generic' ? null : format._id,
    formatName: format.name,
    fileName,
    sha256,
    currency: check.currency,
    paymentDate,
    employees: rows.length,
    total: check.total,
    excluded,
    createdBy: actorId,
  });
  logAudit({
    userId: actorId,
    action: 'hr.payroll.bank_file',
    resourceType: 'hr_payroll_run',
    resourceId: String(check.run._id),
    meta: { bankFileId: String(record._id), period: check.run.period, format: format.name, currency: check.currency, employees: rows.length, total: check.total, excluded: excluded.length, sha256 },
  });
  return {
    file: { id: String(record._id), fileName, mimeType: format.fileExtension === 'csv' ? 'text/csv' : 'text/plain', content },
    summary: { employees: rows.length, total: check.total, currency: check.currency, excluded: excluded.map((e) => ({ name: e.name, reason: e.reason })), sha256 },
  };
}

export async function listBankFiles(workspaceId: string | null | undefined, runId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  return HrmsBankFile.find({ taskflowOrganizationId: orgOid, runId: mongoose.isValidObjectId(runId) ? runId : null })
    .populate('createdBy', 'name')
    .sort({ createdAt: -1 })
    .lean();
}

/**
 * Which file or files paid the run (one per currency when it pays in several), checked to belong to it. Once a file
 * has been made, paying must name the files used or say the run was paid another way.
 */
export async function paymentRecord(
  orgOid: Oid,
  runId: unknown,
  input: { bankFileId?: unknown; bankFileIds?: unknown; method?: unknown; note?: unknown },
  userId: string
) {
  const note = input.note ? String(input.note).trim().slice(0, 300) || undefined : undefined;
  const recorded = { note, recordedBy: new mongoose.Types.ObjectId(userId), recordedAt: new Date() };
  const files = await HrmsBankFile.find({ taskflowOrganizationId: orgOid, runId }).select('_id fileName sha256 currency employees total').lean();
  const asked = [
    ...(Array.isArray(input.bankFileIds) ? input.bankFileIds : []),
    ...(input.bankFileId ? [input.bankFileId] : []),
  ].map(String);
  const ids = [...new Set(asked)];
  if (ids.length) {
    const used = ids.map((id) => {
      const f = files.find((x) => String(x._id) === id);
      if (!f) throw new ApiError(400, 'That bank file was not made for this run');
      return f;
    });
    const currencies = used.map((f) => f.currency);
    if (new Set(currencies).size !== currencies.length) throw new ApiError(400, 'Pick one bank file per currency');
    return {
      method: 'bank_file',
      files: used.map((f) => ({ bankFileId: f._id, fileName: f.fileName, sha256: f.sha256, currency: f.currency, employees: f.employees, total: f.total })),
      ...recorded,
    };
  }
  if (files.length && input.method !== 'other') {
    throw new ApiError(400, 'Say which bank file was used to pay this run, or that it was paid another way');
  }
  return { method: 'other', files: [], ...recorded };
}
