/**
 * HR letters from templates (AUT-185).
 *
 * - HR keeps templates with {{fields}} (the defaults cover employment, salary, address proof, visa, experience,
 *   relieving and promotion letters) and who signs: a typed signature and, optionally, a JPEG stamp.
 * - People ask for a letter in Me with a purpose. HR previews it from a template, can adjust the text, and issues it.
 *   Issuing fixes the text, gives it a number and a verification code, makes the PDF and saves it to the person's
 *   documents (AUT-63), where Me shows it.
 * - Pay fields fill in only for HR with pay rights, and a template that uses them can only be saved or issued by them.
 * - Relieving and experience letters are issued automatically when a leaver's exit completes, and a promotion letter
 *   when a promotion is applied, from the templates marked for that.
 * - Anyone can check a letter's code on the careers address: it shows only the company, the letter type, the person's
 *   name, the number and the issue date.
 */
import { findOrganizationBySlug } from '../organizations/organizations.service';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { saveUpload } from '../uploads/files.service';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { Organization } from '../organizations/organization.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeDocument } from './models/hrmsEmployeeDocument.model';
import { HrmsPersonalDetails } from './models/hrmsPersonalDetails.model';
import { HrmsLetter, HrmsLetterSettings, HrmsLetterTemplate } from './models/hrmsLetter.model';
import { DEFAULT_TEMPLATES, KIND_LABELS, LETTER_KINDS, mergeLetter, parseLetter, unknownFields, usesPay, verificationCode, type LetterField, type LetterKind } from './letters';
import { isUsableJpeg, letterPdf } from './letterPdf';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';
import { formatNumberAs, workspaceDocumentFormat } from '../core/regional';

type Oid = mongoose.Types.ObjectId;
const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const POPULATE = 'name employeeCode department designation';
const day = (d?: Date | null) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '');
const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

async function nextNumber(orgOid: Oid) {
  const { BillingNumberCounter } = await import('../billing/models/billingNumberCounter.model');
  const c = await BillingNumberCounter.findOneAndUpdate({ taskflowOrganizationId: orgOid, scope: 'hr_letter:LTR-' }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return `LTR-${String(c!.seq).padStart(4, '0')}`;
}

// ── Templates and settings ──────────────────────────────────────────────────

/** The workspace's templates; the first time, the defaults are saved so HR can edit them. */
export async function listTemplates(ws: string | null | undefined, opts: { includeArchived?: boolean } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!(await HrmsLetterTemplate.exists({ taskflowOrganizationId: orgOid }))) {
    await HrmsLetterTemplate.insertMany(DEFAULT_TEMPLATES.map((t) => ({ ...t, taskflowOrganizationId: orgOid })));
  }
  return HrmsLetterTemplate.find({ taskflowOrganizationId: orgOid, ...(opts.includeArchived ? {} : { archivedAt: null }) }).sort({ kind: 1, name: 1 }).lean();
}

function cleanTemplate(input: Record<string, unknown>, canSeePay: boolean) {
  const kind = String(input.kind ?? '') as LetterKind;
  if (!(LETTER_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, `Letter type is one of: ${LETTER_KINDS.join(', ')}`);
  const name = text(input.name, 120) || KIND_LABELS[kind];
  const body = String(input.body ?? '').slice(0, 20_000).trim();
  if (!body) throw new ApiError(400, 'Write the letter text');
  const bad = unknownFields(body);
  if (bad.length) throw new ApiError(400, `Unknown field${bad.length > 1 ? 's' : ''}: ${bad.map((f) => `{{${f}}}`).join(', ')}`);
  if (usesPay(body) && !canSeePay) throw new ApiError(403, 'This template shows pay, which needs the salary or payroll permission');
  const autoOn = input.autoOn === 'exit' || input.autoOn === 'promotion' ? input.autoOn : null;
  return { kind, name, body, requestable: Boolean(input.requestable), autoOn };
}

export async function saveTemplate(ws: string | null | undefined, id: string | null, input: Record<string, unknown>, actor: { id: string; canSeePay: boolean }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const clean = cleanTemplate(input, actor.canSeePay);
  if (id) {
    if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Template not found');
    const before = await HrmsLetterTemplate.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
    if (!before) throw new ApiError(404, 'Template not found');
    if (usesPay(before.body) && !actor.canSeePay) throw new ApiError(403, 'This template shows pay, which needs the salary or payroll permission');
    await HrmsLetterTemplate.updateOne({ _id: id }, { $set: { ...clean, updatedBy: actor.id } });
    logAudit({ userId: actor.id, action: 'hr.letter_template.update', resourceType: 'hr_letter_template', resourceId: id, meta: { name: clean.name } });
    return HrmsLetterTemplate.findById(id).lean();
  }
  const t = await HrmsLetterTemplate.create({ ...clean, taskflowOrganizationId: orgOid, updatedBy: actor.id });
  logAudit({ userId: actor.id, action: 'hr.letter_template.create', resourceType: 'hr_letter_template', resourceId: String(t._id), meta: { name: clean.name } });
  return t.toObject();
}

export async function archiveTemplate(ws: string | null | undefined, id: string, actorId: string, archived = true) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Template not found');
  const r = await HrmsLetterTemplate.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid }, { $set: { archivedAt: archived ? new Date() : null, updatedBy: actorId } }, { new: true }).lean();
  if (!r) throw new ApiError(404, 'Template not found');
  return r;
}

export async function letterSettings(ws: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const s = await HrmsLetterSettings.findOne({ taskflowOrganizationId: orgOid }).select('+stamp');
  return { signatoryName: s?.signatoryName ?? '', signatoryTitle: s?.signatoryTitle ?? '', typedSignature: s?.typedSignature ?? true, hasStamp: Boolean(s?.stamp?.length) };
}

export async function saveLetterSettings(ws: string | null | undefined, input: Record<string, unknown>, file: { buffer: Buffer; mimeType: string } | undefined, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const $set: Record<string, unknown> = { updatedBy: actorId };
  if (input.signatoryName !== undefined) $set.signatoryName = text(input.signatoryName, 120);
  if (input.signatoryTitle !== undefined) $set.signatoryTitle = text(input.signatoryTitle, 120);
  if (input.typedSignature !== undefined) $set.typedSignature = input.typedSignature === true || input.typedSignature === 'true';
  if (file?.buffer?.length) {
    if (file.buffer.length > 300_000) throw new ApiError(400, 'The stamp picture can be up to 300 KB');
    if (!isUsableJpeg(file.buffer)) throw new ApiError(400, 'The stamp or signature picture must be a JPEG');
    $set.stamp = file.buffer;
  } else if (input.removeStamp === true || input.removeStamp === 'true') $set.stamp = null;
  await HrmsLetterSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  logAudit({ userId: actorId, action: 'hr.letter_settings.update', resourceType: 'organization', resourceId: String(orgOid), meta: { stamp: file?.buffer?.length ? 'changed' : undefined } });
  return letterSettings(ws);
}

// ── Filling a letter ────────────────────────────────────────────────────────

async function values(orgOid: Oid, employeeId: unknown, extra: { purpose?: string; number?: string; canSeePay: boolean; effectiveDate?: Date | null }) {
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).populate('managerId', 'name').lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  const [org, company, personal, settings] = await Promise.all([
    Organization.findById(orgOid).select('name').lean(),
    CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).lean(),
    HrmsPersonalDetails.findOne({ taskflowOrganizationId: orgOid, employeeId }).lean(),
    letterSettings(String(orgOid)),
  ]);
  const a = personal?.address;
  // The workspace's number format; rupee amounts use the Indian 12,34,567 grouping unless another format was chosen.
  const { numberFormat } = await workspaceDocumentFormat(orgOid);
  const moneyFormat = numberFormat === '1,234,567.89' && (e.currency ?? '').toUpperCase() === 'INR' ? '12,34,567.89' : numberFormat;
  const money = (n: number) => formatNumberAs(Math.round(n), moneyFormat, 0);
  const v: Partial<Record<LetterField, string>> = {
    name: personal?.legalName || e.name,
    employeeCode: e.employeeCode,
    designation: e.designation ?? '',
    department: e.department ?? '',
    level: e.level ?? '',
    joiningDate: day(e.joinedDate),
    lastWorkingDay: day(e.exitDate),
    manager: (e.managerId as unknown as { name?: string } | null)?.name ?? '',
    address: a?.line1 ? [a.line1, a.line2, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(', ') : '',
    company: company?.legalName || company?.companyName || org?.name || '',
    companyAddress: [company?.address, company?.city, company?.country].filter(Boolean).join(', '),
    today: day(new Date()),
    effectiveDate: day(extra.effectiveDate ?? new Date()),
    purpose: extra.purpose || 'the purpose stated by the employee',
    letterNumber: extra.number ?? '',
    signatoryName: settings.signatoryName,
    signatoryTitle: settings.signatoryTitle,
    currency: extra.canSeePay ? e.currency : '',
    annualCtc: extra.canSeePay ? money(e.annualCtc ?? 0) : '',
    monthlyCtc: extra.canSeePay ? money((e.annualCtc ?? 0) / 12) : '',
  };
  return { e, v, company: { name: v.company!, address: v.companyAddress, website: company?.website }, settings };
}

async function templateFor(orgOid: Oid, templateId: unknown, kind?: LetterKind) {
  if (templateId && mongoose.isValidObjectId(String(templateId))) {
    const t = await HrmsLetterTemplate.findOne({ _id: templateId, taskflowOrganizationId: orgOid, archivedAt: null }).lean();
    if (!t) throw new ApiError(404, 'Template not found');
    return t;
  }
  await listTemplates(String(orgOid));
  const t = await HrmsLetterTemplate.findOne({ taskflowOrganizationId: orgOid, kind, archivedAt: null }).sort({ updatedAt: -1 }).lean();
  if (!t) throw new ApiError(400, 'Choose a template for this letter');
  return t;
}

/** The letter's text from a template, for HR to look over before issuing. */
export async function previewLetter(ws: string | null | undefined, input: { employeeId?: unknown; letterId?: unknown; templateId?: unknown }, actor: { canSeePay: boolean }, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  let employeeId = input.employeeId;
  let purpose: string | undefined;
  let kind: LetterKind | undefined;
  if (input.letterId) {
    const l = await HrmsLetter.findOne({ _id: input.letterId, taskflowOrganizationId: orgOid }).lean();
    if (!l) throw new ApiError(404, 'Letter not found');
    employeeId = l.employeeId;
    purpose = l.purpose;
    kind = l.kind;
  }
  if (!employeeId || !mongoose.isValidObjectId(String(employeeId))) throw new ApiError(400, 'Choose an employee');
  assertReaches(reach, String(employeeId));
  const t = await templateFor(orgOid, input.templateId, kind);
  if (usesPay(t.body) && !actor.canSeePay) throw new ApiError(403, 'This template shows pay, which needs the salary or payroll permission');
  const { v } = await values(orgOid, employeeId, { purpose, canSeePay: actor.canSeePay });
  return { templateId: String(t._id), kind: t.kind, title: t.name, body: mergeLetter(t.body, v) };
}

/** Fixes the text, numbers the letter, makes the PDF and saves it to the person's documents. */
async function issue(
  orgOid: Oid,
  letter: { _id?: Oid; employeeId: unknown; purpose?: string },
  t: { _id: Oid; kind: LetterKind; name: string; body: string },
  opts: { body?: string; title?: string; actorId: string | null; canSeePay: boolean; auto?: 'exit' | 'promotion'; sourceId?: unknown; effectiveDate?: Date | null }
) {
  if (usesPay(opts.body ?? t.body) && !opts.canSeePay) throw new ApiError(403, 'This letter shows pay, which needs the salary or payroll permission');
  const number = await nextNumber(orgOid);
  const { e, v, company, settings } = await values(orgOid, letter.employeeId, { purpose: letter.purpose, number, canSeePay: opts.canSeePay, effectiveDate: opts.effectiveDate });
  // HR's edits are kept as they wrote them, with any {{fields}} in them filled too.
  const body = mergeLetter(opts.body?.trim() ? opts.body.slice(0, 20_000) : t.body, v);
  const title = text(opts.title, 120) || t.name;
  const code = verificationCode();
  const org = await Organization.findById(orgOid).select('slug').lean();
  const url = `${env.frontendUrl.replace(/\/$/, '')}/careers/${org?.slug ?? ''}/verify/${code}`;
  const stampDoc = await HrmsLetterSettings.findOne({ taskflowOrganizationId: orgOid }).select('+stamp');
  const stamp = stampDoc?.stamp?.length ? Buffer.from(stampDoc.stamp) : null;
  const pdf = await letterPdf({
    company,
    title,
    number,
    date: day(new Date()),
    paragraphs: parseLetter(body),
    signatory: { name: settings.signatoryName, title: settings.signatoryTitle, typed: settings.typedSignature },
    stampJpeg: stamp,
    verify: { code, url },
  });
  const fileName = `${title} ${e.employeeCode}.pdf`.replace(/[^\w .-]/g, '');
  const saved = await saveUpload({ buffer: pdf, originalName: fileName, mimeType: 'application/pdf' });
  const doc = await HrmsEmployeeDocument.create({
    taskflowOrganizationId: orgOid,
    employeeId: e._id,
    type: title,
    title: `${title} (${number})`,
    number,
    issuedOn: new Date(),
    status: 'verified',
    file: { key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size },
    uploadedBy: opts.actorId,
    uploadedAt: new Date(),
    verifiedBy: opts.actorId,
    verifiedAt: new Date(),
  });
  const fields = {
    kind: t.kind,
    title,
    templateId: t._id,
    status: 'issued' as const,
    number,
    body,
    signatoryName: settings.signatoryName,
    signatoryTitle: settings.signatoryTitle,
    verificationCode: code,
    documentId: doc._id,
    file: { key: saved.key, size: saved.size },
    issuedBy: opts.actorId,
    issuedAt: new Date(),
    auto: opts.auto ?? null,
    sourceId: opts.sourceId ?? null,
  };
  let id: string;
  if (letter._id) {
    const won = await HrmsLetter.updateOne({ _id: letter._id, status: 'requested' }, { $set: fields });
    if (!won.modifiedCount) throw new ApiError(409, 'This letter has just been changed by someone else');
    id = String(letter._id);
  } else {
    id = String((await HrmsLetter.create({ ...fields, taskflowOrganizationId: orgOid, employeeId: e._id, purpose: letter.purpose }))._id);
  }
  logAudit({ userId: opts.actorId ?? undefined, ...(opts.actorId ? {} : { actorType: 'system' as const, actorLabel: 'Automatic letters' }), action: 'hr.letter.issue', resourceType: 'employee', resourceId: String(e._id), meta: { letterId: id, number, kind: t.kind, auto: opts.auto ?? null } });
  if (e.userId) void notifyUser({ userId: String(e.userId), eventKey: 'hr_document', title: `${title} issued`, body: `${number} is in your documents`, link: '/me?tab=profile' }).catch(() => undefined);
  return HrmsLetter.findById(id).select('-file.key').populate('employeeId', POPULATE).lean();
}

// ── Asking and issuing ──────────────────────────────────────────────────────

/** What the person can ask for, and their letters. */
export async function myLetters(ws: string | null | undefined, employee: { _id: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const templates = await listTemplates(ws);
  const kinds = [...new Map(templates.filter((t) => t.requestable).map((t) => [t.kind, { kind: t.kind, name: t.name }])).values()];
  const letters = await HrmsLetter.find({ taskflowOrganizationId: orgOid, employeeId: employee._id, status: { $ne: 'revoked' } }).select('kind title purpose status number issuedAt verificationCode decisionNote createdAt documentId').sort({ createdAt: -1 }).limit(100).lean();
  return { kinds, letters };
}

export async function requestLetter(ws: string | null | undefined, employee: { _id: unknown; name?: string }, input: { kind?: unknown; purpose?: unknown }, actorUserId: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const kind = String(input.kind ?? '') as LetterKind;
  const templates = await listTemplates(ws);
  const t = templates.find((x) => x.kind === kind && x.requestable);
  if (!t) throw new ApiError(400, 'Choose a letter you can ask for');
  const purpose = text(input.purpose, 300);
  if (!purpose) throw new ApiError(400, 'Say what the letter is for, such as a bank loan or a visa application');
  const open = await HrmsLetter.exists({ taskflowOrganizationId: orgOid, employeeId: employee._id, kind, status: 'requested' });
  if (open) throw new ApiError(409, `You already asked for a ${t.name.toLowerCase()}. HR will issue it, or you can cancel it and ask again.`);
  const l = await HrmsLetter.create({ taskflowOrganizationId: orgOid, employeeId: employee._id, kind, title: t.name, purpose, status: 'requested', templateId: t._id, requestedBy: actorUserId });
  logAudit({ userId: actorUserId, action: 'hr.letter.request', resourceType: 'employee', resourceId: String(employee._id), meta: { letterId: String(l._id), kind } });
  const hr = (await usersWithPermission(H.DOCUMENT.MANAGE, orgId)).filter((u) => u !== actorUserId);
  await Promise.all(hr.map((userId) => notifyUser({ userId, eventKey: 'approval_requested', title: `${employee.name ?? 'Someone'} asked for a ${t.name.toLowerCase()}`, body: purpose, link: '/hrms/letters' }).catch(() => undefined)));
  return l.toObject();
}

export async function cancelMyLetter(ws: string | null | undefined, employee: { _id: unknown }, id: string, actorUserId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Letter not found');
  const r = await HrmsLetter.findOneAndUpdate({ _id: id, taskflowOrganizationId: orgOid, employeeId: employee._id, status: 'requested' }, { $set: { status: 'cancelled' } }, { new: true }).lean();
  if (!r) throw new ApiError(409, 'Only a letter that has not been issued yet can be cancelled');
  logAudit({ userId: actorUserId, action: 'hr.letter.cancel', resourceType: 'employee', resourceId: String(employee._id), meta: { letterId: id } });
  return r;
}

export async function listLetters(ws: string | null | undefined, query: { status?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  if (query.status) filter.status = String(query.status);
  return HrmsLetter.find(filter).select('-file.key -body').populate('employeeId', POPULATE).populate('issuedBy', 'name').populate('requestedBy', 'name').sort({ createdAt: -1 }).limit(500).lean();
}

/** HR issues a requested letter, or a new one for someone directly. */
export async function issueLetter(
  ws: string | null | undefined,
  input: { letterId?: unknown; employeeId?: unknown; templateId?: unknown; body?: unknown; title?: unknown; purpose?: unknown },
  actor: { id: string; canSeePay: boolean },
  reach: Reach
) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (input.letterId) {
    if (!mongoose.isValidObjectId(String(input.letterId))) throw new ApiError(404, 'Letter not found');
    const l = await HrmsLetter.findOne({ _id: input.letterId, taskflowOrganizationId: orgOid }).lean();
    if (!l || !reaches(reach, l.employeeId)) throw new ApiError(404, 'Letter not found');
    if (l.status !== 'requested') throw new ApiError(409, `This letter is already ${l.status}`);
    const t = await templateFor(orgOid, input.templateId ?? l.templateId, l.kind);
    return issue(orgOid, l, t, { body: typeof input.body === 'string' ? input.body : undefined, title: input.title as string, actorId: actor.id, canSeePay: actor.canSeePay });
  }
  const employeeId = String(input.employeeId ?? '');
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(400, 'Choose an employee');
  assertReaches(reach, employeeId);
  const t = await templateFor(orgOid, input.templateId);
  return issue(orgOid, { employeeId, purpose: text(input.purpose, 300) || undefined }, t, { body: typeof input.body === 'string' ? input.body : undefined, title: input.title as string, actorId: actor.id, canSeePay: actor.canSeePay });
}

export async function rejectLetter(ws: string | null | undefined, id: string, note: unknown, actorId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Letter not found');
  const l = await HrmsLetter.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!l || !reaches(reach, l.employeeId)) throw new ApiError(404, 'Letter not found');
  const r = await HrmsLetter.findOneAndUpdate({ _id: id, status: 'requested' }, { $set: { status: 'rejected', decisionNote: text(note, 500), issuedBy: actorId } }, { new: true }).lean();
  if (!r) throw new ApiError(409, 'Only a letter that has not been issued yet can be turned down');
  const e = await HrmsEmployee.findById(l.employeeId).select('userId').lean();
  if (e?.userId) void notifyUser({ userId: String(e.userId), eventKey: 'approval_decided', title: `${l.title} not issued`, body: text(note, 500) || 'HR turned down this request', link: '/me?tab=profile' }).catch(() => undefined);
  logAudit({ userId: actorId, action: 'hr.letter.reject', resourceType: 'employee', resourceId: String(l.employeeId), meta: { letterId: id } });
  return r;
}

/** Withdraw an issued letter: its code stops checking out as valid. The saved PDF stays in the documents as a record. */
export async function revokeLetter(ws: string | null | undefined, id: string, reason: unknown, actorId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Letter not found');
  const l = await HrmsLetter.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!l || !reaches(reach, l.employeeId)) throw new ApiError(404, 'Letter not found');
  const why = text(reason, 500);
  if (!why) throw new ApiError(400, 'Say why the letter is withdrawn');
  const r = await HrmsLetter.findOneAndUpdate({ _id: id, status: 'issued' }, { $set: { status: 'revoked', revokedAt: new Date(), decisionNote: why } }, { new: true }).select('-file.key').lean();
  if (!r) throw new ApiError(409, 'Only an issued letter can be withdrawn');
  logAudit({ userId: actorId, action: 'hr.letter.revoke', resourceType: 'employee', resourceId: String(l.employeeId), meta: { letterId: id, reason: why } });
  return r;
}

/** The PDF of an issued letter, for the person or HR within reach. */
export async function letterFile(ws: string | null | undefined, id: string, who: { employeeId?: unknown; hrReach?: Reach | undefined }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Letter not found');
  const l = await HrmsLetter.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!l?.file?.key) throw new ApiError(404, 'Letter not found');
  const own = who.employeeId && String(who.employeeId) === String(l.employeeId) && l.status === 'issued';
  const hr = who.hrReach !== undefined && reaches(who.hrReach, l.employeeId);
  if (!own && !hr) throw new ApiError(404, 'Letter not found');
  return { key: l.file.key, name: `${l.title} ${l.number}.pdf` };
}

// ── Automatic letters ───────────────────────────────────────────────────────

/**
 * Issues the letters marked for this event, once each: relieving and experience letters when an exit completes,
 * a promotion letter when a promotion is applied. Never throws: a missing template or a failure is logged.
 */
export async function autoIssue(orgOid: Oid, employeeId: unknown, event: 'exit' | 'promotion', opts: { sourceId?: unknown; actorId?: string | null; effectiveDate?: Date | null } = {}) {
  try {
    // Only once HR has set up who signs letters, so a workspace that doesn't use letters never sends one.
    if (!(await letterSettings(String(orgOid))).signatoryName) return [];
    await listTemplates(String(orgOid));
    const templates = await HrmsLetterTemplate.find({ taskflowOrganizationId: orgOid, autoOn: event, archivedAt: null }).lean();
    const issued: string[] = [];
    for (const t of templates) {
      const already = await HrmsLetter.exists({ taskflowOrganizationId: orgOid, employeeId, templateId: t._id, auto: event, ...(event === 'promotion' ? { sourceId: opts.sourceId ?? null } : {}), status: { $in: ['issued', 'revoked'] } });
      if (already) continue;
      const l = await issue(orgOid, { employeeId }, t, { actorId: opts.actorId ?? null, canSeePay: true, auto: event, sourceId: opts.sourceId, effectiveDate: opts.effectiveDate });
      if (l?.number) issued.push(l.number);
    }
    return issued;
  } catch (err) {
    console.error(`[letters] automatic ${event} letter for ${String(employeeId)} failed`, err);
    return [];
  }
}

// ── Checking a letter ───────────────────────────────────────────────────────

/** Public: what a third party may see for a code. Nothing else about the person or the letter. */
export async function verifyLetter(slug: string, code: string) {
  const clean = String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
  const org = await findOrganizationBySlug(slug);
  if (!org || clean.length < 8) return { valid: false as const };
  const l = await HrmsLetter.findOne({ taskflowOrganizationId: org._id, verificationCode: clean }).select('employeeId title number issuedAt status revokedAt').lean();
  if (!l || (l.status !== 'issued' && l.status !== 'revoked')) return { valid: false as const };
  const [e, company, personal] = await Promise.all([
    HrmsEmployee.findById(l.employeeId).select('name').lean(),
    CoreCompanySettings.findOne({ taskflowOrganizationId: org._id }).select('companyName legalName').lean(),
    HrmsPersonalDetails.findOne({ taskflowOrganizationId: org._id, employeeId: l.employeeId }).select('legalName').lean(),
  ]);
  return {
    valid: l.status === 'issued',
    withdrawn: l.status === 'revoked',
    company: company?.legalName || company?.companyName || org.name,
    letter: l.title,
    number: l.number,
    issuedOn: l.issuedAt,
    name: personal?.legalName || e?.name || '',
  };
}
