/**
 * AUT-189: payslips as PDFs, the notice when a run is paid, optional email with a password-protected PDF (the email
 * never shows the figures), a time-limited link for people who have left, a yearly pay summary, and HR's bulk
 * download of a run.
 */
import { formatMoney } from '../../shared/money';
import mongoose, { Schema } from 'mongoose';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret } from '../../utils/secretCrypto';
import { buildPdf, textPages } from '../../utils/simplePdf';
import { zipFiles } from '../../utils/simpleZip';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { sendCustomerEmail, escapeHtml, tfEmailWrap, tfCta } from '../../services/email.service';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsPersonalDetails } from './models/hrmsPersonalDetails.model';
import { toWinAnsi } from './letterPdf';
import { brandOf } from '../core/brand';

type Oid = mongoose.Types.ObjectId;

// ── Settings ────────────────────────────────────────────────────────────────

export const PASSWORD_RULES = ['code_joined', 'pan', 'code_phone4'] as const;
export type PasswordRule = (typeof PASSWORD_RULES)[number];
const RULE_TEXT: Record<PasswordRule, string> = {
  code_joined: 'your employee code in capitals followed by the date you joined as DDMMYYYY (for example E1001 and 01042024 make E100101042024)',
  pan: 'your PAN in capitals',
  code_phone4: 'your employee code in capitals followed by the last four digits of your phone number',
};

const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    emailPayslips: { type: Boolean, default: false },
    passwordRule: { type: String, enum: PASSWORD_RULES, default: 'code_joined' },
    /** How long the link for people who have left keeps working. */
    leaverLinkDays: { type: Number, default: 30, min: 1, max: 365 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsPayslipSettings = mongoose.model('HrmsPayslipSettings', settingsSchema);

export async function getPayslipSettings(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await HrmsPayslipSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  return { emailPayslips: Boolean(s?.emailPayslips), passwordRule: (s?.passwordRule ?? 'code_joined') as PasswordRule, leaverLinkDays: s?.leaverLinkDays ?? 30, rules: PASSWORD_RULES.map((r) => ({ id: r, text: RULE_TEXT[r] })) };
}

export async function updatePayslipSettings(workspaceId: string | null | undefined, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = { updatedBy: userId };
  if (input.emailPayslips !== undefined) $set.emailPayslips = Boolean(input.emailPayslips);
  if (input.passwordRule !== undefined) {
    if (!PASSWORD_RULES.includes(input.passwordRule as PasswordRule)) throw new ApiError(400, `Password rule must be one of: ${PASSWORD_RULES.join(', ')}`);
    $set.passwordRule = input.passwordRule;
  }
  if (input.leaverLinkDays !== undefined) {
    const n = Number(input.leaverLinkDays);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new ApiError(400, 'The link for leavers must work for 1 to 365 days');
    $set.leaverLinkDays = n;
  }
  const before = await getPayslipSettings(workspaceId);
  await HrmsPayslipSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  const after = await getPayslipSettings(workspaceId);
  logAudit({ userId, action: 'hr.payslip_settings.update', resourceType: 'hrms', meta: { before: { emailPayslips: before.emailPayslips, passwordRule: before.passwordRule, leaverLinkDays: before.leaverLinkDays }, after: { emailPayslips: after.emailPayslips, passwordRule: after.passwordRule, leaverLinkDays: after.leaverLinkDays } } });
  return after;
}

// ── The PDF ─────────────────────────────────────────────────────────────────

type Line = { name?: string | null; amount?: number | null };
type Slip = {
  employeeId: unknown;
  name?: string | null;
  employeeCode?: string | null;
  department?: string | null;
  designation?: string | null;
  currency?: string | null;
  workingDays?: number | null;
  lopDays?: number | null;
  earnings: Line[];
  deductions: Line[];
  gross?: number | null;
  totalDeductions?: number | null;
  net?: number | null;
};

const monthName = (period: string) => {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};
// In the currency's decimal places: 3 for KWD, 0 for JPY (AUT-257).
const amount = (n: number | null | undefined, currency: string) => `${toWinAnsi(currency)} ${formatMoney(n ?? 0, currency)}`;

export function payslipPdf(company: string, period: string, status: string, p: Slip, password?: string): Buffer {
  const cur = p.currency || 'USD';
  const lines: Parameters<typeof textPages>[0] = [
    { text: toWinAnsi(company), bold: true, size: 16 },
    { text: `Payslip for ${monthName(period)}${status === 'draft' ? ' (draft)' : ''}`, size: 10, gap: 2 },
    { text: toWinAnsi(p.name ?? ''), bold: true, size: 12, gap: 10 },
    { text: toWinAnsi([p.employeeCode, p.designation, p.department].filter(Boolean).join('  ·  ')), size: 9 },
    { text: `Working days ${p.workingDays ?? 0}   Loss of pay days ${p.lopDays ?? 0}`, size: 9 },
    { text: 'Earnings', bold: true, size: 11, gap: 10 },
    ...p.earnings.map((l) => ({ text: toWinAnsi(l.name ?? ''), right: amount(l.amount, cur) })),
    { text: 'Gross', bold: true, right: amount(p.gross, cur) },
    { text: 'Deductions', bold: true, size: 11, gap: 10 },
    ...(p.deductions.length ? p.deductions.map((l) => ({ text: toWinAnsi(l.name ?? ''), right: amount(l.amount, cur) })) : [{ text: 'None' }]),
    { text: 'Total deductions', bold: true, right: amount(p.totalDeductions, cur) },
    { text: 'Net pay', bold: true, size: 13, gap: 12, right: amount(p.net, cur) },
    { text: 'This is a system-generated payslip.', size: 8, gap: 16 },
  ];
  return buildPdf(textPages(lines), { password });
}

/** The password a payslip PDF is locked with, from the workspace's rule; null when the person lacks what it needs. */
export async function payslipPassword(orgOid: Oid, employeeId: unknown, rule: PasswordRule): Promise<string | null> {
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('employeeCode joinedDate phone').lean();
  if (!e) return null;
  const code = String(e.employeeCode ?? '').trim().toUpperCase();
  if (rule === 'code_joined') {
    if (!code || !e.joinedDate) return null;
    const d = new Date(e.joinedDate);
    return `${code}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCMonth() + 1).padStart(2, '0')}${d.getUTCFullYear()}`;
  }
  if (rule === 'code_phone4') {
    const digits = String(e.phone ?? '').replace(/\D+/g, '');
    return code && digits.length >= 4 ? `${code}${digits.slice(-4)}` : null;
  }
  const details = await HrmsPersonalDetails.findOne({ taskflowOrganizationId: orgOid, employeeId }).select('idNumbers').lean();
  const pan = (details?.idNumbers ?? []).find((n) => String(n.type).toUpperCase() === 'PAN');
  return pan ? decryptSecret(pan.numberEnc).toUpperCase() : null;
}

async function companyName(orgOid: Oid) {
  return (await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('companyName').lean())?.companyName ?? 'Company';
}

async function slipOf(orgOid: Oid, runId: string, employeeId: string, statuses = ['finalized', 'paid']) {
  if (!mongoose.Types.ObjectId.isValid(runId)) throw new ApiError(404, 'Payslip not found');
  const run = await HrmsPayrollRun.findOne({ _id: runId, taskflowOrganizationId: orgOid, status: { $in: statuses } }).lean();
  const p = run?.payslips.find((s) => String(s.employeeId) === employeeId);
  if (!run || !p) throw new ApiError(404, 'Payslip not found');
  return { run, p: p as unknown as Slip };
}

/** One person's payslip as a PDF, for them in Me (no password: they are signed in). */
export async function myPayslipPdf(workspaceId: string | null | undefined, runId: string, employeeId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const { run, p } = await slipOf(orgOid, runId, employeeId);
  return { filename: `Payslip-${p.employeeCode ?? ''}-${run.period}.pdf`, pdf: payslipPdf(await companyName(orgOid), run.period, run.status, p) };
}

/** Every payslip of a run as PDFs in one zip, for HR. */
export async function runPayslipsZip(workspaceId: string | null | undefined, runId: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.Types.ObjectId.isValid(runId)) throw new ApiError(404, 'Payroll run not found');
  const run = await HrmsPayrollRun.findOne({ _id: runId, taskflowOrganizationId: orgOid }).lean();
  if (!run) throw new ApiError(404, 'Payroll run not found');
  const company = await companyName(orgOid);
  const zip = zipFiles(run.payslips.map((p) => ({ name: `Payslip-${p.employeeCode ?? p.name ?? 'employee'}-${run.period}.pdf`, data: payslipPdf(company, run.period, run.status, p as unknown as Slip) })));
  logAudit({ userId, action: 'hr.payslips.download', resourceType: 'payroll_run', resourceId: runId, meta: { period: run.period, count: run.payslips.length } });
  return { filename: `Payslips-${run.period}.zip`, zip };
}

// ── Yearly summary ──────────────────────────────────────────────────────────

/** The financial year's months, April to March: "2026" is April 2026 to March 2027. */
export function financialYearMonths(fy: number): string[] {
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(fy, 3 + i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}
export const financialYearOf = (d: Date) => (d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);

export async function yearlySummary(workspaceId: string | null | undefined, employeeId: string, fy: number = financialYearOf(new Date())) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const months = financialYearMonths(fy);
  const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: orgOid, status: { $in: ['finalized', 'paid'] }, period: { $in: months }, 'payslips.employeeId': new mongoose.Types.ObjectId(employeeId) })
    .select('period status payslips.$')
    .sort({ period: 1 })
    .lean();
  const byComponent = new Map<string, { kind: 'earning' | 'deduction'; amount: number }>();
  const round = (n: number) => Math.round(n * 100) / 100;
  const rows = runs.map((r) => {
    const p = r.payslips[0] as unknown as Slip;
    for (const [kind, list] of [['earning', p.earnings], ['deduction', p.deductions]] as const) {
      for (const l of list) {
        const k = `${kind}:${l.name ?? ''}`;
        const t = byComponent.get(k) ?? { kind, amount: 0 };
        t.amount = round(t.amount + (l.amount ?? 0));
        byComponent.set(k, t);
      }
    }
    return { period: r.period, gross: p.gross ?? 0, deductions: p.totalDeductions ?? 0, net: p.net ?? 0, currency: p.currency || 'USD' };
  });
  const total = (k: 'gross' | 'deductions' | 'net') => round(rows.reduce((s, r) => s + r[k], 0));
  return {
    financialYear: `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`,
    months: rows,
    totals: { gross: total('gross'), deductions: total('deductions'), net: total('net'), currency: rows[0]?.currency ?? null },
    components: [...byComponent.entries()].map(([k, v]) => ({ kind: v.kind, name: k.slice(k.indexOf(':') + 1), amount: v.amount })),
  };
}

export async function yearlySummaryPdf(workspaceId: string | null | undefined, employeeId: string, fy?: number) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const s = await yearlySummary(workspaceId, employeeId, fy);
  const e = await HrmsEmployee.findById(employeeId).select('name employeeCode').lean();
  const cur = s.totals.currency ?? 'USD';
  const lines: Parameters<typeof textPages>[0] = [
    { text: toWinAnsi(await companyName(orgOid)), bold: true, size: 16 },
    { text: `Pay summary for the financial year ${s.financialYear}`, size: 10, gap: 2 },
    { text: toWinAnsi(`${e?.name ?? ''}  ·  ${e?.employeeCode ?? ''}`), bold: true, size: 12, gap: 10 },
    { text: 'Month                     Gross                Deductions                Net', bold: true, gap: 10 },
    ...s.months.map((m) => ({ text: `${monthName(m.period)}    ${amount(m.gross, cur)}    ${amount(m.deductions, cur)}`, right: amount(m.net, cur) })),
    { text: `Total    ${amount(s.totals.gross, cur)}    ${amount(s.totals.deductions, cur)}`, bold: true, right: amount(s.totals.net, cur) },
    { text: 'By component', bold: true, size: 11, gap: 12 },
    ...s.components.map((c) => ({ text: toWinAnsi(`${c.kind === 'earning' ? 'Earning' : 'Deduction'}: ${c.name}`), right: amount(c.amount, cur) })),
  ];
  return { filename: `Pay-summary-${e?.employeeCode ?? ''}-${s.financialYear}.pdf`, pdf: buildPdf(textPages(lines)) };
}

// ── Links for people who have left ──────────────────────────────────────────

const PURPOSE = 'payslip_download';
export function leaverLink(runId: string, employeeId: string, days: number): string {
  const token = jwt.sign({ sub: `${runId}:${employeeId}`, purpose: PURPOSE }, env.jwtSecret, { expiresIn: days * 86_400 });
  return `${env.frontendUrl.replace(/\/$/, '')}/payslip/${token}`;
}

/** The protected PDF behind a link someone who left was sent. The link expires; the PDF still needs the password. */
export async function payslipByLink(token: string) {
  let sub = '';
  try {
    const p = jwt.verify(token, env.jwtSecret) as { sub?: string; purpose?: string };
    if (p.purpose !== PURPOSE || !p.sub) throw new Error('wrong purpose');
    sub = p.sub;
  } catch (err) {
    throw new ApiError((err as { name?: string }).name === 'TokenExpiredError' ? 410 : 404, (err as { name?: string }).name === 'TokenExpiredError' ? 'This link has expired. Ask HR for a new one.' : 'This link is not valid');
  }
  const [runId, employeeId] = sub.split(':');
  const run = mongoose.Types.ObjectId.isValid(runId) ? await HrmsPayrollRun.findById(runId).select('taskflowOrganizationId').lean() : null;
  if (!run) throw new ApiError(404, 'This link is not valid');
  const orgOid = run.taskflowOrganizationId as Oid;
  const { run: full, p } = await slipOf(orgOid, runId, employeeId);
  const settings = await getPayslipSettings(String(orgOid));
  const password = await payslipPassword(orgOid, employeeId, settings.passwordRule);
  if (!password) throw new ApiError(409, 'This payslip cannot be sent yet. Ask HR for it.');
  logAudit({ action: 'hr.payslip.link_download', resourceType: 'payroll_run', resourceId: runId, meta: { employeeId, period: full.period } });
  return { filename: `Payslip-${p.employeeCode ?? ''}-${full.period}.pdf`, pdf: payslipPdf(await companyName(orgOid), full.period, full.status, p, password) };
}

// ── When a run is paid ──────────────────────────────────────────────────────

/**
 * Tell everyone on a paid run that their payslip is ready, in the app. With emailing on, also email each person a
 * PDF locked with the workspace's password rule; the email says how the password is made, never the figures. People
 * who have left get a link that works without signing in, for a limited time. Nothing here stops the run being paid.
 */
export async function deliverPaidRun(orgId: string, runId: string): Promise<{ notified: number; emailed: number; links: number; skipped: number }> {
  const orgOid = toOrgOid(orgId);
  const run = await HrmsPayrollRun.findOne({ _id: runId, taskflowOrganizationId: orgOid, status: 'paid' }).lean();
  if (!run) return { notified: 0, emailed: 0, links: 0, skipped: 0 };
  const settings = await getPayslipSettings(orgId);
  const company = await companyName(orgOid);
  const people = new Map((await HrmsEmployee.find({ _id: { $in: run.payslips.map((p) => p.employeeId) } }).select('userId email status exitDate accessClosedAt name').lean()).map((e) => [String(e._id), e]));
  const users = new Map((await User.find({ _id: { $in: [...people.values()].map((e) => e.userId).filter(Boolean) } }).select('email enabled').lean()).map((u) => [String(u._id), u]));
  const month = monthName(run.period);
  let notified = 0;
  let emailed = 0;
  let links = 0;
  let skipped = 0;
  for (const p of run.payslips) {
    const e = people.get(String(p.employeeId));
    if (!e) continue;
    const user = e.userId ? users.get(String(e.userId)) : undefined;
    const left = e.status === 'terminated' || Boolean(e.accessClosedAt) || (user && (user as { enabled?: boolean }).enabled === false);
    if (user && !left) {
      await notifyUser({ userId: String(user._id), eventKey: 'hr_payslip_ready', title: `Your ${month} payslip is ready`, body: 'See it or download it in Me, under Payslips.', link: '/me?tab=payslips' }).catch(() => undefined);
      notified++;
    }
    if (!settings.emailPayslips) continue;
    const to = String(e.email || user?.email || '').trim();
    const password = await payslipPassword(orgOid, p.employeeId, settings.passwordRule);
    if (!to || !password) {
      skipped++;
      continue;
    }
    const pdf = payslipPdf(company, run.period, run.status, p as unknown as Slip, password);
    const link = left ? leaverLink(String(run._id), String(p.employeeId), settings.leaverLinkDays) : null;
    const html = tfEmailWrap(
      `<p>Hi ${escapeHtml(String(p.name ?? ''))},</p><p>Your payslip for ${escapeHtml(month)} from ${escapeHtml(company)} is attached as a PDF.</p>` +
        `<p>The PDF is locked. Its password is ${escapeHtml(RULE_TEXT[settings.passwordRule])}.</p>` +
        (link ? `<p>You can also download it with this link for the next ${settings.leaverLinkDays} days, without signing in.</p>${tfCta(link, 'Download payslip')}` : '<p>You can also see it in Me, under Payslips.</p>')
    );
    try {
      await sendCustomerEmail(to, `Your ${month} payslip`, html, [{ filename: `Payslip-${p.employeeCode ?? ''}-${run.period}.pdf`, content: pdf.toString('base64'), encoding: 'base64', contentType: 'application/pdf' }], await brandOf(orgId));
      emailed++;
      if (link) links++;
    } catch (err) {
      console.error('[payslips] email failed', { runId, err: (err as Error).message });
      skipped++;
    }
  }
  logAudit({ action: 'hr.payslips.delivered', resourceType: 'payroll_run', resourceId: runId, meta: { period: run.period, notified, emailed, links, skipped } });
  return { notified, emailed, links, skipped };
}
