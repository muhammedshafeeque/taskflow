/**
 * Tax planning in Me (AUT-186).
 *
 * - HR sets up each financial year: the declaration and proof windows, the regimes (bands, standard deduction,
 *   rebate, cess, whether sections count) and the sections with their limits, and which statutory income-tax rule
 *   (AUT-59) payroll replaces with the projected amount.
 * - In Me, people pick a regime and declare what they plan to claim per section while the declaration window is open,
 *   then upload proofs while the proof window is open. HR with payroll rights verifies each item (with the amount it
 *   accepts) or rejects it with a note.
 * - Payroll projects each person's yearly taxable income from what was paid so far, this month and the regular salary
 *   for the months left, takes off the standard deduction and the declared amounts (only verified ones after the proof
 *   deadline; rejected ones never), and spreads what is left of the year's tax over the months left. The working is on
 *   the payslip.
 * - A yearly tax statement per person (pay and tax by month, deductions, regime) is in Me, and HR exports everyone's
 *   year as a CSV for the government form.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { saveUpload } from '../uploads/files.service';
import { decryptSecret } from '../../utils/secretCrypto';
import { Organization } from '../organizations/organization.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsPersonalDetails } from './models/hrmsPersonalDetails.model';
import { HrmsTaxDeclaration, HrmsTaxYear, type IHrmsTaxYear } from './models/hrmsTax.model';
import { monthsLeft, projectTax, sectionDeductions, yearPeriods, type TaxBand, type TaxProjection, type TaxRegime, type TaxSection } from './taxPlanning';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';

type Oid = mongoose.Types.ObjectId;
const round2 = (n: number) => Math.round(n * 100) / 100;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const CODE = /^[A-Za-z0-9 ._/-]{1,30}$/;
const ymd = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const num = (v: unknown, label: string, opts: { min?: number; nullable?: boolean } = {}) => {
  if ((v === null || v === undefined || v === '') && opts.nullable) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < (opts.min ?? 0)) throw new ApiError(400, `${label} must be a number${opts.min !== undefined ? ` of at least ${opts.min}` : ''}`);
  return round2(n);
};
const date = (v: unknown, label: string) => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a date`);
  return d;
};
const inWindow = (from?: Date | null, to?: Date | null, now = new Date()) => Boolean(from || to) && (!from || now >= from) && (!to || now <= new Date(new Date(to).getTime() + 86_399_999));
const passed = (d?: Date | null, now = new Date()) => Boolean(d && now > new Date(new Date(d).getTime() + 86_399_999));

// ── The year (HR) ───────────────────────────────────────────────────────────

function cleanYear(input: Record<string, unknown>) {
  const label = String(input.label ?? '').trim().slice(0, 30);
  if (!label) throw new ApiError(400, 'Name the year, like 2026-27');
  const startPeriod = String(input.startPeriod ?? '');
  if (!PERIOD.test(startPeriod)) throw new ApiError(400, 'The year starts in a month, like 2026-04');
  const taxRuleCode = String(input.taxRuleCode ?? '').trim().toUpperCase();
  if (!taxRuleCode) throw new ApiError(400, 'Name the statutory income-tax rule code that payroll should work out from declarations');
  const regimes: TaxRegime[] = (Array.isArray(input.regimes) ? input.regimes : []).slice(0, 5).map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const code = String(r.code ?? '').trim();
    if (!CODE.test(code)) throw new ApiError(400, `Regime ${i + 1} needs a short code`);
    const bands: TaxBand[] = (Array.isArray(r.bands) ? r.bands : []).slice(0, 20).map((b) => {
      const o = (b ?? {}) as Record<string, unknown>;
      return { from: num(o.from, 'A band start')!, to: num(o.to, 'A band end', { nullable: true }), rate: num(o.rate, 'A band rate')! };
    });
    if (!bands.length) throw new ApiError(400, `Regime ${code} needs at least one tax band`);
    return {
      code,
      name: String(r.name ?? code).trim().slice(0, 60) || code,
      bands,
      standardDeduction: num(r.standardDeduction ?? 0, 'Standard deduction')!,
      allowsSections: r.allowsSections !== false,
      rebateIncomeLimit: num(r.rebateIncomeLimit, 'Rebate income limit', { nullable: true }),
      rebateMax: num(r.rebateMax, 'Rebate', { nullable: true }),
      cessPercent: num(r.cessPercent ?? 0, 'Cess')!,
    };
  });
  if (!regimes.length) throw new ApiError(400, 'Add at least one regime with its tax bands');
  if (new Set(regimes.map((r) => r.code)).size !== regimes.length) throw new ApiError(400, 'Each regime needs its own code');
  const sections: TaxSection[] = (Array.isArray(input.sections) ? input.sections : []).slice(0, 40).map((raw, i) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const code = String(s.code ?? '').trim();
    if (!CODE.test(code)) throw new ApiError(400, `Section ${i + 1} needs a short code`);
    const regimesFor = (Array.isArray(s.regimes) ? s.regimes : []).map(String).filter((c) => regimes.some((r) => r.code === c));
    return { code, name: String(s.name ?? code).trim().slice(0, 80) || code, limit: num(s.limit, `${code} limit`, { nullable: true }), regimes: regimesFor, needsLandlord: Boolean(s.needsLandlord), help: String(s.help ?? '').slice(0, 300) };
  });
  if (new Set(sections.map((s) => s.code)).size !== sections.length) throw new ApiError(400, 'Each section needs its own code');
  const defaultRegime = regimes.some((r) => r.code === input.defaultRegime) ? String(input.defaultRegime) : regimes[0].code;
  const out = {
    label,
    startPeriod,
    taxRuleCode,
    taxIdType: String(input.taxIdType ?? '').trim().slice(0, 60),
    regimes,
    defaultRegime,
    sections,
    declarationOpens: date(input.declarationOpens, 'Declarations open'),
    declarationCloses: date(input.declarationCloses, 'Declarations close'),
    proofOpens: date(input.proofOpens, 'Proofs open'),
    proofCloses: date(input.proofCloses, 'Proofs close'),
    active: input.active !== false,
  };
  if (out.declarationOpens && out.declarationCloses && out.declarationCloses < out.declarationOpens) throw new ApiError(400, 'Declarations cannot close before they open');
  if (out.proofOpens && out.proofCloses && out.proofCloses < out.proofOpens) throw new ApiError(400, 'Proofs cannot close before they open');
  return out;
}

export async function listYears(ws: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return HrmsTaxYear.find({ taskflowOrganizationId: orgOid }).sort({ startPeriod: -1 }).lean();
}

export async function saveYear(ws: string | null | undefined, id: string | null, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const clean = cleanYear(input);
  if (id) {
    if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Tax year not found');
    const r = await HrmsTaxYear.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: { ...clean, updatedBy: actorId } }, { new: true }).lean();
    if (!r) throw new ApiError(404, 'Tax year not found');
    logAudit({ userId: actorId, action: 'hr.tax_year.update', resourceType: 'hr_tax_year', resourceId: id, meta: { label: clean.label } });
    return r;
  }
  try {
    const y = await HrmsTaxYear.create({ ...clean, taskflowOrganizationId: orgOid, updatedBy: actorId });
    logAudit({ userId: actorId, action: 'hr.tax_year.create', resourceType: 'hr_tax_year', resourceId: String(y._id), meta: { label: clean.label } });
    return y.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, `A tax year starting ${clean.startPeriod} already exists`);
    throw err;
  }
}

/** The active year a payroll month falls in. */
async function yearFor(orgOid: Oid, period: string) {
  const years = await HrmsTaxYear.find({ taskflowOrganizationId: orgOid, active: true }).lean();
  return years.find((y) => yearPeriods(y.startPeriod).includes(period)) ?? null;
}

// ── Me ──────────────────────────────────────────────────────────────────────

function windows(y: Pick<IHrmsTaxYear, 'declarationOpens' | 'declarationCloses' | 'proofOpens' | 'proofCloses'>) {
  return { canDeclare: inWindow(y.declarationOpens, y.declarationCloses), canProve: inWindow(y.proofOpens, y.proofCloses), proofDeadlinePassed: passed(y.proofCloses) };
}

const publicDeclaration = <T extends { items?: Array<{ proofs?: Array<Record<string, unknown>> }> }>(d: T | null) =>
  d ? { ...d, items: (d.items ?? []).map((i) => ({ ...i, proofs: (i.proofs ?? []).map(({ key: _k, ...rest }) => (void _k, rest)) })) } : null;

/** Me → Payslips → Tax planning: open years, my declaration, what is allowed now, and the latest projection. */
export async function myTax(ws: string | null | undefined, employee: { _id: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const years = await HrmsTaxYear.find({ taskflowOrganizationId: orgOid, active: true }).sort({ startPeriod: -1 }).limit(3).lean();
  const decls = await HrmsTaxDeclaration.find({ taxYearId: { $in: years.map((y) => y._id) }, employeeId: employee._id }).lean();
  const latest = await HrmsPayrollRun.findOne({ taskflowOrganizationId: orgOid, status: { $in: ['finalized', 'paid'] }, 'payslips.employeeId': employee._id, 'payslips.taxProjection': { $exists: true } })
    .sort({ period: -1 })
    .select('period payslips.$')
    .lean();
  return {
    years: years.map((y) => ({ ...y, ...windows(y), declaration: publicDeclaration(decls.find((d) => String(d.taxYearId) === String(y._id)) ?? null) })),
    latestProjection: latest ? { period: latest.period, ...(latest.payslips?.[0] as { taxProjection?: TaxProjection })?.taxProjection } : null,
  };
}

async function loadYear(orgOid: Oid, yearId: string) {
  if (!mongoose.isValidObjectId(yearId)) throw new ApiError(404, 'Tax year not found');
  const y = await HrmsTaxYear.findOne({ _id: yearId, taskflowOrganizationId: orgOid, active: true }).lean();
  if (!y) throw new ApiError(404, 'Tax year not found');
  return y;
}

/** Declare (or change) the regime and the planned amounts while declarations are open. Checked items stay as they are. */
export async function saveDeclaration(ws: string | null | undefined, employee: { _id: unknown }, yearId: string, input: { regime?: unknown; items?: unknown }, actorUserId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const y = await loadYear(orgOid, yearId);
  if (!windows(y).canDeclare) throw new ApiError(409, `Declarations for ${y.label} are closed${y.declarationOpens && new Date() < y.declarationOpens ? ` until ${ymd(y.declarationOpens)}` : ''}`);
  const regime = y.regimes.some((r) => r.code === input.regime) ? String(input.regime) : y.defaultRegime;
  const existing = await HrmsTaxDeclaration.findOne({ taxYearId: y._id, employeeId: employee._id }).lean();
  const kept = (existing?.items ?? []).filter((i) => i.status === 'verified' || i.status === 'rejected' || i.proofs.length);
  const rows = (Array.isArray(input.items) ? input.items : []).slice(0, 50);
  const items = rows.map((raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const id = o._id && mongoose.isValidObjectId(String(o._id)) ? String(o._id) : null;
    const prior = id ? existing?.items.find((i) => String(i._id) === id) : undefined;
    if (prior && (prior.status === 'verified' || prior.status === 'rejected' || prior.proofs.length)) return null; // kept as it is
    const section = y.sections.find((s) => s.code === o.section);
    if (!section) throw new ApiError(400, 'Choose a section from the list');
    const declared = num(o.declared, `${section.name} amount`)!;
    const l = (o.landlord ?? null) as Record<string, unknown> | null;
    if (section.needsLandlord && (!l || !String(l.name ?? '').trim())) throw new ApiError(400, `${section.name} needs the landlord's name`);
    return {
      ...(prior ? { _id: prior._id } : {}),
      section: section.code,
      description: String(o.description ?? '').trim().slice(0, 200),
      declared,
      proofs: [],
      landlord: section.needsLandlord && l ? { name: String(l.name ?? '').trim().slice(0, 120), taxId: String(l.taxId ?? '').trim().slice(0, 40), address: String(l.address ?? '').trim().slice(0, 300), monthlyRent: num(l.monthlyRent ?? 0, 'Monthly rent') ?? 0 } : null,
      status: 'declared' as const,
    };
  }).filter((x): x is NonNullable<typeof x> => x !== null);
  const doc = await HrmsTaxDeclaration.findOneAndUpdate(
    { taxYearId: y._id, employeeId: employee._id },
    { $set: { regime, items: [...kept, ...items], declaredAt: new Date() }, $setOnInsert: { taskflowOrganizationId: orgOid, taxYearId: y._id, employeeId: employee._id } },
    { upsert: true, new: true }
  ).lean();
  logAudit({ userId: actorUserId, action: 'hr.tax_declaration.save', resourceType: 'employee', resourceId: String(employee._id), meta: { taxYear: y.label, regime, items: items.length } });
  return publicDeclaration(doc);
}

/** Upload a proof for one item while proofs are open; the item goes to HR to check. */
export async function addProof(ws: string | null | undefined, employee: { _id: unknown }, yearId: string, itemId: string, input: { amount?: unknown }, file: { buffer: Buffer; originalName: string; mimeType: string } | undefined, actorUserId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const y = await loadYear(orgOid, yearId);
  if (!windows(y).canProve) throw new ApiError(409, `Proofs for ${y.label} are not being taken now`);
  if (!file?.buffer?.length) throw new ApiError(400, 'Attach the proof');
  const d = await HrmsTaxDeclaration.findOne({ taxYearId: y._id, employeeId: employee._id });
  const item = d?.items.find((i) => String(i._id) === itemId);
  if (!d || !item) throw new ApiError(404, 'Declaration item not found');
  if (item.status === 'verified') throw new ApiError(409, 'This item is already verified');
  const saved = await saveUpload(file);
  item.proofs.push({ key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size, at: new Date() });
  item.proofAmount = input.amount !== undefined && input.amount !== '' ? num(input.amount, 'Amount on the proof') : item.proofAmount ?? item.declared;
  item.status = 'submitted';
  item.reviewNote = undefined;
  await d.save();
  logAudit({ userId: actorUserId, action: 'hr.tax_proof.upload', resourceType: 'employee', resourceId: String(employee._id), meta: { taxYear: y.label, section: item.section } });
  return publicDeclaration(d.toObject());
}

// ── HR review ───────────────────────────────────────────────────────────────

export async function listDeclarations(ws: string | null | undefined, yearId: string, query: { status?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(yearId)) throw new ApiError(404, 'Tax year not found');
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, taxYearId: yearId, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter['items.status'] = String(query.status);
  const list = await HrmsTaxDeclaration.find(filter).populate('employeeId', 'name employeeCode department').sort({ updatedAt: -1 }).limit(1000).lean();
  return list.map((d) => publicDeclaration(d));
}

export async function reviewItem(ws: string | null | undefined, declarationId: string, itemId: string, input: { status?: unknown; amount?: unknown; note?: unknown }, actorId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(declarationId)) throw new ApiError(404, 'Declaration not found');
  const d = await HrmsTaxDeclaration.findOne({ _id: declarationId, taskflowOrganizationId: orgOid });
  if (!d || !reaches(reach, d.employeeId)) throw new ApiError(404, 'Declaration not found');
  const e = await HrmsEmployee.findById(d.employeeId).select('userId name').lean();
  if (e?.userId && String(e.userId) === actorId) throw new ApiError(403, 'You cannot check your own tax proofs');
  const item = d.items.find((i) => String(i._id) === itemId);
  if (!item) throw new ApiError(404, 'Declaration item not found');
  const status = input.status === 'verified' || input.status === 'rejected' ? input.status : null;
  if (!status) throw new ApiError(400, 'Choose verified or rejected');
  const note = String(input.note ?? '').trim().slice(0, 500);
  if (status === 'rejected' && !note) throw new ApiError(400, 'Say why the proof is rejected');
  item.status = status;
  item.verifiedAmount = status === 'verified' ? num(input.amount ?? item.proofAmount ?? item.declared, 'Accepted amount') : 0;
  item.reviewNote = note || undefined;
  item.reviewedBy = new mongoose.Types.ObjectId(actorId);
  item.reviewedAt = new Date();
  await d.save();
  logAudit({ userId: actorId, action: `hr.tax_proof.${status}`, resourceType: 'employee', resourceId: String(d.employeeId), meta: { section: item.section, amount: item.verifiedAmount } });
  if (e?.userId) void notifyUser({ userId: String(e.userId), eventKey: 'approval_decided', title: `Tax proof ${status}: ${item.section}`, body: status === 'verified' ? `Accepted ${item.verifiedAmount}` : note, link: '/me?tab=payslips' }).catch(() => undefined);
  return publicDeclaration(d.toObject());
}

export async function proofFile(ws: string | null | undefined, declarationId: string, itemId: string, index: number, who: { employeeId?: unknown; hrReach?: Reach | undefined }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(declarationId)) throw new ApiError(404, 'File not found');
  const d = await HrmsTaxDeclaration.findOne({ _id: declarationId, taskflowOrganizationId: orgOid }).lean();
  const p = d?.items.find((i) => String(i._id) === itemId)?.proofs?.[index];
  if (!d || !p) throw new ApiError(404, 'File not found');
  const own = who.employeeId && String(who.employeeId) === String(d.employeeId);
  const hr = who.hrReach !== undefined && reaches(who.hrReach, d.employeeId);
  if (!own && !hr) throw new ApiError(404, 'File not found');
  return { key: p.key, name: p.originalName ?? 'proof' };
}

// ── Payroll ─────────────────────────────────────────────────────────────────

export type TaxContext = { ruleCode: string; label: string; projection: (thisGross: number, regularGross: number) => TaxProjection };

/**
 * For a payroll month: per employee, how to work out the month's income tax from their declaration, or nothing when
 * no active tax year covers the month.
 */
export async function taxContextForRun(orgOid: Oid, period: string, employees: Array<{ _id: unknown; exitDate?: Date | null }>, excludeRunId?: unknown) {
  const out = new Map<string, TaxContext>();
  const y = await yearFor(orgOid, period);
  if (!y || !y.regimes.length) return out;
  const periods = yearPeriods(y.startPeriod);
  const earlier = periods.slice(0, periods.indexOf(period));
  const [decls, runs] = await Promise.all([
    HrmsTaxDeclaration.find({ taxYearId: y._id, employeeId: { $in: employees.map((e) => e._id) } }).lean(),
    HrmsPayrollRun.find({ taskflowOrganizationId: orgOid, period: { $in: earlier }, status: { $in: ['finalized', 'paid'] }, ...(excludeRunId ? { _id: { $ne: excludeRunId } } : {}) })
      .select('payslips.employeeId payslips.gross payslips.statutory')
      .lean(),
  ]);
  const declBy = new Map(decls.map((d) => [String(d.employeeId), d]));
  const paid = new Map<string, { gross: number; tax: number }>();
  for (const r of runs)
    for (const p of r.payslips ?? []) {
      const k = String(p.employeeId);
      const t = paid.get(k) ?? { gross: 0, tax: 0 };
      t.gross += p.gross ?? 0;
      t.tax += (p.statutory ?? []).filter((l) => l.code === y.taxRuleCode).reduce((s, l) => s + (l.employee ?? 0), 0);
      paid.set(k, t);
    }
  const proofDeadlinePassed = passed(y.proofCloses);
  for (const e of employees) {
    const d = declBy.get(String(e._id));
    const regime = y.regimes.find((r) => r.code === d?.regime) ?? y.regimes.find((r) => r.code === y.defaultRegime) ?? y.regimes[0];
    const deductions = sectionDeductions((d?.items ?? []) as never, y.sections, regime, proofDeadlinePassed).total;
    const before = paid.get(String(e._id)) ?? { gross: 0, tax: 0 };
    const exitPeriod = e.exitDate ? new Date(e.exitDate).toISOString().slice(0, 7) : null;
    const left = monthsLeft(y.startPeriod, period, exitPeriod);
    out.set(String(e._id), {
      ruleCode: y.taxRuleCode,
      label: y.label,
      projection: (thisGross, regularGross) => projectTax({ taxYear: y.label, regime, earlierGross: round2(before.gross), earlierTax: round2(before.tax), thisGross, regularGross, monthsLeft: left, deductions }),
    });
  }
  return out;
}

// ── Statement and export ────────────────────────────────────────────────────

/** One person's year: pay and tax by month, the regime and deductions counted, and the totals. */
export async function yearStatement(ws: string | null | undefined, employeeId: unknown, yearId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(yearId)) throw new ApiError(404, 'Tax year not found');
  const y = await HrmsTaxYear.findOne({ _id: yearId, taskflowOrganizationId: orgOid }).lean();
  if (!y) throw new ApiError(404, 'Tax year not found');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('name employeeCode designation currency').lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  const periods = yearPeriods(y.startPeriod);
  const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: orgOid, period: { $in: periods }, status: { $in: ['finalized', 'paid'] }, 'payslips.employeeId': e._id }).select('period payslips.$').sort({ period: 1 }).lean();
  const months = runs.map((r) => {
    const p = r.payslips?.[0] as { gross?: number; statutory?: Array<{ code?: string; employee?: number }>; deductions?: Array<{ amount?: number }> } | undefined;
    return { period: r.period, gross: round2(p?.gross ?? 0), tax: round2((p?.statutory ?? []).filter((l) => l.code === y.taxRuleCode).reduce((s, l) => s + (l.employee ?? 0), 0)) };
  });
  const d = await HrmsTaxDeclaration.findOne({ taxYearId: y._id, employeeId: e._id }).lean();
  const regime = y.regimes.find((r) => r.code === d?.regime) ?? y.regimes.find((r) => r.code === y.defaultRegime) ?? y.regimes[0];
  const deductions = regime ? sectionDeductions((d?.items ?? []) as never, y.sections, regime, passed(y.proofCloses)) : { total: 0, bySection: [] };
  const gross = round2(months.reduce((s, m) => s + m.gross, 0));
  const standardDeduction = Math.min(gross, regime?.standardDeduction ?? 0);
  const personal = await HrmsPersonalDetails.findOne({ taskflowOrganizationId: orgOid, employeeId: e._id }).select('idNumbers legalName').lean();
  const tid = y.taxIdType ? personal?.idNumbers?.find((x) => x.type.toLowerCase() === y.taxIdType!.toLowerCase()) : undefined;
  return {
    taxYear: y.label,
    employee: { name: personal?.legalName || e.name, employeeCode: e.employeeCode, designation: e.designation, currency: e.currency, taxIdType: y.taxIdType || '', taxIdLast4: tid?.last4 ?? '' },
    regime: regime?.name ?? '',
    months,
    gross,
    standardDeduction,
    deductions,
    taxable: round2(Math.max(0, gross - standardDeduction - deductions.total)),
    taxDeducted: round2(months.reduce((s, m) => s + m.tax, 0)),
    _taxIdEnc: tid?.numberEnc,
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The statement as printable HTML (print to PDF from the browser), with the tax number masked. */
export async function yearStatementHtml(ws: string | null | undefined, employeeId: unknown, yearId: string) {
  const s = await yearStatement(ws, employeeId, yearId);
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [org, company] = await Promise.all([Organization.findById(orgOid).select('name').lean(), CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('companyName legalName').lean()]);
  const fmt = (n: number) => new Intl.NumberFormat(undefined, { style: 'currency', currency: s.employee.currency || 'USD' }).format(n ?? 0);
  const rows = s.months.map((m) => `<tr><td>${esc(m.period)}</td><td class="r">${fmt(m.gross)}</td><td class="r">${fmt(m.tax)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No payroll in this year yet</td></tr>';
  const ded = s.deductions.bySection.map((d) => `<tr><td>${esc(d.name)} (${esc(d.code)})</td><td class="r">${fmt(d.amount)}</td></tr>`).join('') || '<tr><td class="muted">None</td><td></td></tr>';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Tax statement ${esc(s.taxYear)}</title>
<style>body{font-family:Arial,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 16px}h1{font-size:20px;margin:0}.muted{color:#666;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:8px}td,th{padding:6px 8px;border-bottom:1px solid #eee;font-size:13px;text-align:left}.r{text-align:right}@media print{button{display:none}}</style></head><body>
<button onclick="window.print()" style="float:right">Print / Save PDF</button>
<h1>${esc(company?.legalName || company?.companyName || org?.name || '')}</h1><p class="muted">Yearly tax statement, ${esc(s.taxYear)}</p>
<p><b>${esc(s.employee.name)}</b> · ${esc(s.employee.employeeCode)}${s.employee.designation ? ` · ${esc(s.employee.designation)}` : ''}${s.employee.taxIdLast4 ? ` · ${esc(s.employee.taxIdType)} ••••${esc(s.employee.taxIdLast4)}` : ''}<br><span class="muted">Regime: ${esc(s.regime)}</span></p>
<table><tr><th>Month</th><th class="r">Gross pay</th><th class="r">Tax deducted</th></tr>${rows}<tr><th>Total</th><th class="r">${fmt(s.gross)}</th><th class="r">${fmt(s.taxDeducted)}</th></tr></table>
<p></p><b>Deductions counted</b><table><tr><td>Standard deduction</td><td class="r">${fmt(s.standardDeduction)}</td></tr>${ded}</table>
<p><b>Taxable income:</b> ${fmt(s.taxable)}</p>
<p class="muted">Deductions count the declared amounts until the proof deadline and only verified amounts after it. This is a statement of what payroll deducted, not a filed return.</p></body></html>`;
}

/** Everyone's year as CSV for the government form, within reach. The tax number is in full: export is audited. */
export async function exportYear(ws: string | null | undefined, yearId: string, actorId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(yearId)) throw new ApiError(404, 'Tax year not found');
  const y = await HrmsTaxYear.findOne({ _id: yearId, taskflowOrganizationId: orgOid }).lean();
  if (!y) throw new ApiError(404, 'Tax year not found');
  const ids = await HrmsPayrollRun.distinct('payslips.employeeId', { taskflowOrganizationId: orgOid, period: { $in: yearPeriods(y.startPeriod) }, status: { $in: ['finalized', 'paid'] } });
  const employees = await HrmsEmployee.find({ _id: { $in: ids }, taskflowOrganizationId: orgOid, ...employeeFilter(reach) }).select('_id').sort({ employeeCode: 1 }).lean();
  const q = (v: unknown) => {
    const t = String(v ?? '');
    const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [['Employee code', 'Name', y.taxIdType || 'Tax ID', 'Regime', 'Gross pay', 'Standard deduction', 'Section deductions', 'Taxable income', 'Tax deducted'].map(q).join(',')];
  for (const e of employees) {
    const s = await yearStatement(ws, e._id, yearId);
    lines.push([s.employee.employeeCode, s.employee.name, s._taxIdEnc ? decryptSecret(s._taxIdEnc) : '', s.regime, s.gross, s.standardDeduction, s.deductions.total, s.taxable, s.taxDeducted].map(q).join(','));
  }
  logAudit({ userId: actorId, action: 'hr.tax_year.export', resourceType: 'hr_tax_year', resourceId: yearId, meta: { label: y.label, rows: employees.length } });
  return { name: `tax-${y.label}.csv`, csv: lines.join('\n') + '\n' };
}

/** Statement for HR: one person within reach. */
export async function hrStatementHtml(ws: string | null | undefined, employeeId: string, yearId: string, reach: Reach) {
  assertReaches(reach, employeeId);
  return yearStatementHtml(ws, employeeId, yearId);
}
