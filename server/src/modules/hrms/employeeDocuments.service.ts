/**
 * Employee documents (AUT-63). HR uploads documents to someone's record (type, number, dates, file) or asks the
 * employee for one; the employee sends requested ones in from Me and HR verifies or sends them back. Everything HR
 * does is inside HR reach; sensitive types (from HR settings) need the extra document permission. The employee's
 * accepted offer letter and policy acceptances are listed alongside, read-only. Files are never served from the open
 * uploads route: their storage key stays on the server.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { User } from '../auth/user.model';
import { permissionsFor } from '../auth/accessProfile';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { claimReminder } from '../reminders/reminderLog.model';
import { logAudit } from '../auditLogs/logAudit';
import { saveUpload } from '../uploads/files.service';
import { DocumentRecord } from '../documents/models/documentRecord.model';
import { PolicyAcceptance } from '../documents/policyAcceptance';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeDocument, type IHrmsEmployeeDocument } from './models/hrmsEmployeeDocument.model';
import { HrmsCandidate } from './models/hrmsPeople.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { getHrSettings } from './policy.service';
import { payAccessFor } from './payAccess';
import { attendanceDay, localToday } from './attendanceDay';
import { type Reach, assertReaches, employeeFilter, reachOf, reaches, scopeLevel } from './dataScope';
import { type DocumentRights, daysToExpiry, documentRights, expiryState, isSensitive } from './employeeDocuments';

type Oid = mongoose.Types.ObjectId;
export type Viewer = { id: string; permissions: string[] };
export type UploadedFile = { buffer: Buffer; originalName: string; mimeType: string };
type DocSettings = { documentTypes: string[]; sensitiveDocumentTypes: string[]; documentReminderDays: number };

const D = TASK_FLOW_PERMISSIONS.TASKFLOW.HR.DOCUMENT;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const text = (v: unknown, max: number) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));

async function docSettings(orgId: string): Promise<DocSettings> {
  const s = (await getHrSettings(orgId)) as Partial<DocSettings>;
  return {
    documentTypes: s.documentTypes?.length ? s.documentTypes : ['ID proof', 'Passport', 'Visa', 'Signed contract', 'Certificate', 'Other'],
    sensitiveDocumentTypes: s.sensitiveDocumentTypes ?? ['ID proof', 'Passport', 'Visa'],
    documentReminderDays: s.documentReminderDays ?? 30,
  };
}

/** What a client sees of a document: never the storage key. */
function view(d: IHrmsEmployeeDocument, s: DocSettings, today: Date) {
  return {
    _id: d._id,
    employeeId: d.employeeId,
    type: d.type,
    title: d.title,
    number: d.number,
    issuedOn: d.issuedOn,
    expiresOn: d.expiresOn,
    status: d.status,
    file: d.file ? { originalName: d.file.originalName, mimeType: d.file.mimeType, size: d.file.size } : null,
    note: d.note,
    dueOn: d.dueOn,
    requestedBy: d.requestedBy,
    requestedAt: d.requestedAt,
    uploadedBy: d.uploadedBy,
    uploadedAt: d.uploadedAt,
    verifiedBy: d.verifiedBy,
    verifiedAt: d.verifiedAt,
    rejectedReason: d.rejectedReason,
    sensitive: isSensitive(d.type, s.sensitiveDocumentTypes),
    expiry: expiryState(d.expiresOn, today, s.documentReminderDays),
    createdAt: d.createdAt,
  };
}
export type EmployeeDocumentView = ReturnType<typeof view>;

function assertRight(rights: DocumentRights, need: 'read' | 'manage') {
  if (!rights[need]) throw new ApiError(403, need === 'manage' ? 'You cannot change employee documents' : 'You cannot see employee documents');
}

function assertTypeAllowed(type: string, s: DocSettings, rights: DocumentRights) {
  if (isSensitive(type, s.sensitiveDocumentTypes) && !rights.sensitive) throw new ApiError(403, `${type} is a sensitive document type you cannot handle`);
}

async function employeeIn(orgOid: Oid, employeeId: string, reach: Reach) {
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  assertReaches(reach, employeeId);
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('name employeeCode userId status archivedAt').lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  return e;
}

/** A document HR may act on: in their reach, and a type they may handle (sensitive ones look absent otherwise). */
async function hrDocument(orgId: string, docId: string, viewer: Viewer, reach: Reach, need: 'read' | 'manage') {
  const rights = documentRights(viewer.permissions);
  assertRight(rights, need);
  if (!mongoose.isValidObjectId(docId)) throw new ApiError(404, 'Document not found');
  const doc = await HrmsEmployeeDocument.findOne({ _id: docId, taskflowOrganizationId: toOrgOid(orgId), deletedAt: null });
  if (!doc || !reaches(reach, doc.employeeId)) throw new ApiError(404, 'Document not found');
  const s = await docSettings(orgId);
  if (isSensitive(doc.type, s.sensitiveDocumentTypes) && !rights.sensitive) throw new ApiError(404, 'Document not found');
  return { doc, s, rights };
}

function day(v: unknown, label: string): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = attendanceDay(v as string);
  if (Number.isNaN(d.getTime())) throw new ApiError(400, `${label} is not a valid date`);
  return d;
}

/** Type, title, number and dates from a request, checked. */
function details(input: Record<string, unknown>, s: DocSettings, current?: { type?: string; issuedOn?: Date | null; expiresOn?: Date | null }) {
  const out: Partial<IHrmsEmployeeDocument> = {};
  if (input.type !== undefined || !current) {
    const type = text(input.type, 60) ?? '';
    const match = s.documentTypes.find((t) => t.toLowerCase() === type.toLowerCase());
    if (!match && type !== current?.type) throw new ApiError(400, `Pick a document type from HR settings: ${s.documentTypes.join(', ')}`);
    out.type = match ?? type;
  }
  if (input.title !== undefined) out.title = text(input.title, 120);
  if (input.number !== undefined) out.number = text(input.number, 60);
  const issued = day(input.issuedOn, 'Issued on');
  const expires = day(input.expiresOn, 'Expires on');
  if (issued !== undefined) out.issuedOn = issued;
  if (expires !== undefined) out.expiresOn = expires;
  const from = issued === undefined ? current?.issuedOn : issued;
  const to = expires === undefined ? current?.expiresOn : expires;
  if (from && to && to.getTime() < from.getTime()) throw new ApiError(400, 'A document cannot expire before it was issued');
  return out;
}

async function store(file: UploadedFile | undefined) {
  if (!file?.buffer?.length) throw new ApiError(400, 'Attach the document file');
  const saved = await saveUpload(file);
  return { key: saved.key, originalName: saved.originalName, mimeType: saved.mimeType, size: saved.size };
}

const audit = (userId: string, action: string, doc: { _id: unknown; employeeId: unknown; type: string }, meta: Record<string, unknown> = {}) =>
  logAudit({ userId, action, resourceType: 'employee', resourceId: String(doc.employeeId), meta: { documentId: String(doc._id), type: doc.type, ...meta } });

const tell = (userId: unknown, title: string, body: string, link: string, meta: Record<string, unknown>) =>
  userId ? notifyUser({ userId: String(userId), eventKey: 'hr_document', title, body, link, metadata: meta }).catch((err) => console.error('document notification failed', err)) : Promise.resolve();

// ── Offer letter and policy acceptances, shown with the documents ─────────────────

async function offerLetterFor(orgOid: Oid, employeeId: unknown) {
  const cand = await HrmsCandidate.findOne({ taskflowOrganizationId: orgOid, hiredEmployeeId: employeeId }).select('_id').lean();
  if (!cand) return null;
  const o = await HrmsOffer.findOne({ candidateId: cand._id, status: 'accepted' }).sort({ updatedAt: -1 }).lean();
  if (!o) return null;
  return {
    _id: o._id,
    designation: o.designation,
    annualCtc: o.annualCtc,
    currency: o.currency,
    joiningDate: o.joiningDate,
    acceptedAt: (o.response as { at?: Date } | undefined)?.at ?? o.updatedAt,
    acceptedName: (o.response as { name?: string } | undefined)?.name,
    letter: o.letter,
  };
}

async function policiesAcceptedBy(orgOid: Oid, employeeId: unknown) {
  const rows = await PolicyAcceptance.find({ taskflowOrganizationId: orgOid, employeeId }).sort({ acceptedAt: -1 }).lean();
  const titles = new Map(
    (await DocumentRecord.find({ _id: { $in: rows.map((r) => r.documentId) } }).select('title').lean()).map((d) => [String(d._id), d.title])
  );
  return rows.map((r) => ({ _id: r._id, documentId: r.documentId, title: titles.get(String(r.documentId)) ?? 'Policy', version: r.version, acceptedAt: r.acceptedAt }));
}

// ── HR ─────────────────────────────────────────────────────────────────────────

/** One person's documents for HR, plus their accepted offer letter (pay rights needed) and policy acceptances. */
export async function employeeDocuments(workspaceId: string | null | undefined, employeeId: string, viewer: Viewer, reach: Reach, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const rights = documentRights(viewer.permissions);
  assertRight(rights, 'read');
  const e = await employeeIn(orgOid, employeeId, reach);
  const s = await docSettings(orgId);
  const today = localToday(now);
  const docs = await HrmsEmployeeDocument.find({ employeeId: e._id, deletedAt: null }).sort({ createdAt: -1 }).lean();
  const shown = docs.filter((d) => rights.sensitive || !isSensitive(d.type, s.sensitiveDocumentTypes));
  return {
    employee: { _id: e._id, name: e.name, employeeCode: e.employeeCode, hasAccount: Boolean(e.userId) },
    documents: shown.map((d) => view(d as IHrmsEmployeeDocument, s, today)),
    hiddenSensitive: docs.length - shown.length,
    offerLetter: payAccessFor(viewer.permissions).see ? await offerLetterFor(orgOid, e._id) : null,
    policies: await policiesAcceptedBy(orgOid, e._id),
    types: s.documentTypes.filter((t) => rights.sensitive || !isSensitive(t, s.sensitiveDocumentTypes)),
    sensitiveTypes: s.sensitiveDocumentTypes,
    canManage: rights.manage,
  };
}

/** HR uploads a document: it counts as verified. */
export async function addDocument(workspaceId: string | null | undefined, employeeId: string, input: Record<string, unknown>, file: UploadedFile | undefined, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const rights = documentRights(viewer.permissions);
  assertRight(rights, 'manage');
  const e = await employeeIn(orgOid, employeeId, reach);
  const s = await docSettings(orgId);
  const fields = details(input, s);
  assertTypeAllowed(fields.type!, s, rights);
  const now = new Date();
  const doc = await HrmsEmployeeDocument.create({
    taskflowOrganizationId: orgOid,
    employeeId: e._id,
    ...fields,
    status: 'verified',
    file: await store(file),
    uploadedBy: viewer.id,
    uploadedAt: now,
    verifiedBy: viewer.id,
    verifiedAt: now,
  });
  audit(viewer.id, 'hr.document.add', doc, { expiresOn: iso(doc.expiresOn) });
  return view(doc.toObject() as IHrmsEmployeeDocument, s, localToday());
}

/** HR asks the employee for a document; they send it in from Me. */
export async function requestDocument(workspaceId: string | null | undefined, employeeId: string, input: Record<string, unknown>, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const rights = documentRights(viewer.permissions);
  assertRight(rights, 'manage');
  const e = await employeeIn(orgOid, employeeId, reach);
  if (!e.userId) throw new ApiError(409, `${e.name} has no sign-in account, so they cannot upload documents. Upload it for them instead.`);
  const s = await docSettings(orgId);
  const fields = details({ type: input.type, title: input.title }, s);
  assertTypeAllowed(fields.type!, s, rights);
  const open = await HrmsEmployeeDocument.exists({ employeeId: e._id, type: fields.type, status: { $in: ['requested', 'submitted'] }, deletedAt: null });
  if (open) throw new ApiError(409, `A ${fields.type} is already requested from ${e.name}`);
  const dueOn = day(input.dueOn, 'Due by');
  const doc = await HrmsEmployeeDocument.create({
    taskflowOrganizationId: orgOid,
    employeeId: e._id,
    ...fields,
    status: 'requested',
    note: text(input.note, 500),
    dueOn: dueOn ?? null,
    requestedBy: viewer.id,
    requestedAt: new Date(),
  });
  audit(viewer.id, 'hr.document.request', doc);
  await tell(e.userId, `Please upload your ${fields.title || fields.type}`, `${doc.note ? `${doc.note}. ` : ''}${dueOn ? `Needed by ${iso(dueOn)}.` : ''}`.trim(), '/me?tab=documents', { documentId: String(doc._id) });
  return view(doc.toObject() as IHrmsEmployeeDocument, s, localToday());
}

/** Change a document's details, or (with a file) replace it; HR's own file counts as verified. */
export async function updateDocument(workspaceId: string | null | undefined, docId: string, input: Record<string, unknown>, file: UploadedFile | undefined, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const { doc, s, rights } = await hrDocument(orgId, docId, viewer, reach, 'manage');
  const fields = details(input, s, doc);
  if (fields.type) assertTypeAllowed(fields.type, s, rights);
  if (input.note !== undefined) fields.note = text(input.note, 500);
  if (input.dueOn !== undefined) fields.dueOn = day(input.dueOn, 'Due by') ?? null;
  Object.assign(doc, fields);
  if (file?.buffer?.length) {
    const now = new Date();
    Object.assign(doc, { file: await store(file), status: 'verified', uploadedBy: viewer.id, uploadedAt: now, verifiedBy: viewer.id, verifiedAt: now, rejectedReason: undefined });
  }
  await doc.save();
  audit(viewer.id, 'hr.document.update', doc, { changed: [...Object.keys(fields), ...(file?.buffer?.length ? ['file'] : [])] });
  return view(doc.toObject() as IHrmsEmployeeDocument, s, localToday());
}

/** Verify what the employee sent, or send it back with a reason (it is requested again). */
export async function reviewDocument(workspaceId: string | null | undefined, docId: string, input: { decision?: unknown; reason?: unknown }, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const { doc, s } = await hrDocument(orgId, docId, viewer, reach, 'manage');
  if (doc.status !== 'submitted') throw new ApiError(409, 'Only a document the employee has sent in can be checked');
  if (String(doc.uploadedBy ?? '') === viewer.id) throw new ApiError(403, 'Someone else must check a document you sent in yourself');
  const e = await HrmsEmployee.findById(doc.employeeId).select('userId').lean();
  const label = doc.title || doc.type;
  if (input.decision === 'verify') {
    Object.assign(doc, { status: 'verified', verifiedBy: viewer.id, verifiedAt: new Date(), rejectedReason: undefined });
    await doc.save();
    audit(viewer.id, 'hr.document.verify', doc);
    await tell(e?.userId, `Your ${label} is accepted`, 'HR checked it and added it to your record.', '/me?tab=documents', { documentId: String(doc._id) });
  } else if (input.decision === 'reject') {
    const reason = text(input.reason, 500);
    if (!reason) throw new ApiError(400, 'Say what is wrong, so they can send the right one');
    // The file sent back is kept out of the record; they upload a new one.
    Object.assign(doc, { status: 'requested', rejectedReason: reason, file: null, uploadedBy: null, uploadedAt: null });
    await doc.save();
    audit(viewer.id, 'hr.document.reject', doc, { reason });
    await tell(e?.userId, `Please upload your ${label} again`, reason, '/me?tab=documents', { documentId: String(doc._id) });
  } else throw new ApiError(400, 'Decision must be verify or reject');
  return view(doc.toObject() as IHrmsEmployeeDocument, s, localToday());
}

export async function deleteDocument(workspaceId: string | null | undefined, docId: string, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const { doc } = await hrDocument(orgId, docId, viewer, reach, 'manage');
  Object.assign(doc, { deletedAt: new Date(), deletedBy: viewer.id });
  await doc.save();
  audit(viewer.id, 'hr.document.delete', doc);
  return { deleted: true };
}

/** The stored file, for streaming; opening a sensitive one is audited. */
export async function documentFile(workspaceId: string | null | undefined, docId: string, viewer: Viewer, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const { doc, s } = await hrDocument(orgId, docId, viewer, reach, 'read');
  if (!doc.file) throw new ApiError(404, 'No file has been uploaded for this document yet');
  if (isSensitive(doc.type, s.sensitiveDocumentTypes)) audit(viewer.id, 'hr.document.view', doc);
  return { key: doc.file.key, name: doc.file.originalName };
}

/** Documents across everyone HR reaches that need something: expired, expiring, waiting to be checked, or requested. */
export async function listDocuments(workspaceId: string | null | undefined, query: { view?: string; type?: string }, viewer: Viewer, reach: Reach, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const rights = documentRights(viewer.permissions);
  assertRight(rights, 'read');
  const s = await docSettings(orgId);
  const today = localToday(now);
  const people = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, ...employeeFilter(reach) }).select('name employeeCode').lean();
  const names = new Map(people.map((p) => [String(p._id), p]));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, deletedAt: null, employeeId: { $in: people.map((p) => p._id) } };
  if (query.type) filter.type = query.type;
  const docs = (await HrmsEmployeeDocument.find(filter).sort({ expiresOn: 1, createdAt: -1 }).limit(5000).lean()).filter(
    (d) => rights.sensitive || !isSensitive(d.type, s.sensitiveDocumentTypes)
  );
  const rows = docs.map((d) => {
    const p = names.get(String(d.employeeId));
    return { ...view(d as IHrmsEmployeeDocument, s, today), employee: { _id: d.employeeId, name: p?.name ?? '', employeeCode: p?.employeeCode ?? '' } };
  });
  const needsAction = (r: (typeof rows)[number]) => r.status !== 'verified' || r.expiry === 'expired' || r.expiry === 'expiring';
  const rank = (r: (typeof rows)[number]) => (r.expiry === 'expired' ? 0 : r.status === 'submitted' ? 1 : r.expiry === 'expiring' ? 2 : r.status === 'requested' ? 3 : 4);
  const out = (query.view === 'all' ? rows : rows.filter(needsAction)).sort((a, b) => rank(a) - rank(b));
  return {
    rows: out,
    counts: {
      expired: rows.filter((r) => r.expiry === 'expired').length,
      expiring: rows.filter((r) => r.expiry === 'expiring').length,
      toVerify: rows.filter((r) => r.status === 'submitted').length,
      requested: rows.filter((r) => r.status === 'requested').length,
      total: rows.length,
    },
    types: s.documentTypes.filter((t) => rights.sensitive || !isSensitive(t, s.sensitiveDocumentTypes)),
    canManage: rights.manage,
  };
}

// ── The employee (Me) ─────────────────────────────────────────────────────────

type Self = { _id: unknown };

/** Everything on your own record, sensitive types included, with your offer letter and policy acceptances. */
export async function myDocuments(workspaceId: string | null | undefined, employee: Self, now = new Date()) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const s = await docSettings(orgId);
  const today = localToday(now);
  const docs = await HrmsEmployeeDocument.find({ employeeId: employee._id, deletedAt: null }).sort({ status: 1, createdAt: -1 }).lean();
  return {
    documents: docs.map((d) => view(d as IHrmsEmployeeDocument, s, today)),
    offerLetter: await offerLetterFor(orgOid, employee._id),
    policies: await policiesAcceptedBy(orgOid, employee._id),
  };
}

async function ownDocument(orgId: string, employee: Self, docId: string) {
  if (!mongoose.isValidObjectId(docId)) throw new ApiError(404, 'Document not found');
  const doc = await HrmsEmployeeDocument.findOne({ _id: docId, taskflowOrganizationId: toOrgOid(orgId), employeeId: employee._id, deletedAt: null });
  if (!doc) throw new ApiError(404, 'Document not found');
  return doc;
}

/** Send in a requested document, with its number and dates; HR who asked hear about it. */
export async function submitMyDocument(workspaceId: string | null | undefined, employee: Self & { name?: string }, docId: string, input: Record<string, unknown>, file: UploadedFile | undefined, userId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const doc = await ownDocument(orgId, employee, docId);
  if (doc.status !== 'requested') throw new ApiError(409, doc.status === 'submitted' ? 'This is already with HR to check' : 'HR has already accepted this document');
  const s = await docSettings(orgId);
  const fields = details({ number: input.number, issuedOn: input.issuedOn, expiresOn: input.expiresOn }, s, doc);
  Object.assign(doc, fields, { file: await store(file), status: 'submitted', uploadedBy: userId, uploadedAt: new Date() });
  await doc.save();
  audit(userId, 'hr.document.submit', doc);
  await tell(doc.requestedBy, `${employee.name ?? 'An employee'} sent in their ${doc.title || doc.type}`, 'Check it and verify it, or send it back.', `/hrms/documents?employee=${employee._id}`, {
    documentId: String(doc._id),
    employeeId: String(employee._id),
  });
  return view(doc.toObject() as IHrmsEmployeeDocument, s, localToday());
}

export async function myDocumentFile(workspaceId: string | null | undefined, employee: Self, docId: string) {
  const doc = await ownDocument(requireWorkspaceId(workspaceId), employee, docId);
  if (!doc.file) throw new ApiError(404, 'No file has been uploaded for this document yet');
  return { key: doc.file.key, name: doc.file.originalName };
}

// ── Expiry reminders ──────────────────────────────────────────────────────────

/** HR who handle documents, with their reach and whether they may see sensitive types. */
async function hrAudience(orgOid: Oid) {
  const ids = await usersWithPermission(D.MANAGE, String(orgOid));
  const out: Array<{ userId: string; reach: Reach; sensitive: boolean }> = [];
  for (const id of ids) {
    const user = await User.findById(id).select('role roleId permissionOverrides enabled').lean();
    if (!user || (user as { enabled?: boolean }).enabled === false) continue;
    const permissions = await permissionsFor(user as never, orgOid);
    out.push({ userId: id, reach: await reachOf(orgOid, id, scopeLevel(permissions, 'hr')), sensitive: documentRights(permissions).sensitive });
  }
  return out;
}

/**
 * Scheduled job: the employee and HR (who handle documents and reach them) hear once when a document comes within
 * the reminder window and once when it expires. A document already replaced by a later one of the same type is
 * left alone, and so are people who have left.
 */
export async function remindDocumentExpiry(now = new Date()): Promise<number> {
  const today = localToday(now);
  const horizon = new Date(today.getTime() + 366 * 86_400_000);
  const docs = await HrmsEmployeeDocument.find({ deletedAt: null, status: { $in: ['verified', 'submitted'] }, expiresOn: { $ne: null, $lte: horizon } })
    .select('taskflowOrganizationId employeeId type title expiresOn')
    .limit(5000)
    .lean();
  const settings = new Map<string, Promise<DocSettings>>();
  const audiences = new Map<string, ReturnType<typeof hrAudience>>();
  let sent = 0;
  for (const d of docs) {
    const org = String(d.taskflowOrganizationId);
    if (!settings.has(org)) {
      settings.set(
        org,
        HrmsSettings.findOne({ taskflowOrganizationId: d.taskflowOrganizationId })
          .select('documentTypes sensitiveDocumentTypes documentReminderDays')
          .lean()
          .then((x) => ({
            documentTypes: (x as Partial<DocSettings> | null)?.documentTypes ?? [],
            sensitiveDocumentTypes: (x as Partial<DocSettings> | null)?.sensitiveDocumentTypes ?? ['ID proof', 'Passport', 'Visa'],
            documentReminderDays: (x as Partial<DocSettings> | null)?.documentReminderDays ?? 30,
          }))
      );
    }
    const s = await settings.get(org)!;
    const state = expiryState(d.expiresOn, today, s.documentReminderDays);
    if (state !== 'expiring' && state !== 'expired') continue;
    const replaced = await HrmsEmployeeDocument.exists({ employeeId: d.employeeId, type: d.type, deletedAt: null, _id: { $ne: d._id }, expiresOn: { $gt: d.expiresOn } });
    if (replaced) continue;
    const e = await HrmsEmployee.findById(d.employeeId).select('name userId status archivedAt').lean();
    if (!e || e.archivedAt || e.status === 'terminated') continue;
    if (!(await claimReminder('document_expiry', `${d._id}:${iso(d.expiresOn)}:${state}`))) continue;
    if (!audiences.has(org)) audiences.set(org, hrAudience(d.taskflowOrganizationId as Oid));
    const sensitive = isSensitive(d.type, s.sensitiveDocumentTypes);
    const hr = (await audiences.get(org)!).filter((a) => reaches(a.reach, d.employeeId) && (!sensitive || a.sensitive)).map((a) => a.userId);
    const left = daysToExpiry(d.expiresOn as Date, today);
    const label = d.title || d.type;
    const when = state === 'expired' ? `expired on ${iso(d.expiresOn)}` : left === 0 ? 'expires today' : `expires in ${left} day${left === 1 ? '' : 's'}`;
    const meta = { documentId: String(d._id), employeeId: String(d.employeeId) };
    const own = e.userId ? String(e.userId) : null;
    await Promise.all([
      own ? tell(own, `Your ${label} ${when}`, 'Get it renewed in time; HR will ask you for the new one.', '/me?tab=documents', meta) : Promise.resolve(),
      ...hr.filter((u) => u !== own).map((u) => tell(u, `${e.name}'s ${label} ${when}`, `Expires ${iso(d.expiresOn)}.`, `/hrms/documents?employee=${d.employeeId}`, meta)),
    ]);
    sent++;
  }
  return sent;
}
