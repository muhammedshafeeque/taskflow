/**
 * My details in Me (AUT-184): people update their phone, personal email, emergency contact, address, marital status,
 * legal name, ID numbers and bank account themselves.
 *
 * - Each section is direct, needs HR approval, or HR only, as HR settings say. Direct changes save at once.
 * - A bank account change needs proof (a statement or cancelled cheque). HR with salary or payroll rights approves it
 *   (or the detail change approval chain), never the person themselves. A change while a payroll run is open, or close
 *   to the month's end, is flagged. The person is told on the old and the new account, and payroll keeps paying the old
 *   account until the change is approved, because the bank record itself changes only then.
 * - Every change, direct or approved, stays in the history with what it said before and after (masked), who and when,
 *   and is audited. ID and account numbers show only their last four characters.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { cancelForRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { logAudit } from '../auditLogs/logAudit';
import { saveUpload } from '../uploads/files.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { HrmsBankAccount } from './models/hrmsBank.model';
import { HrmsDetailChange, HrmsPersonalDetails, type DetailChangeState } from './models/hrmsPersonalDetails.model';
import { cleanBankInput, setBankDetails } from './bankPayments.service';
import { payAccessOf } from './payAccess';
import { type Reach, assertReaches, employeeFilter, reaches } from './dataScope';
import { DETAIL_SECTIONS, SECTION_LABELS, cleanDetailPolicy, cleanDetailValue, describeDetail, maskTail, nearPayroll, type DetailPolicy, type DetailSection } from './myDetails';

type Oid = mongoose.Types.ObjectId;
const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const POPULATE = 'name employeeCode department';
const FULL_PAY = payAccessOf(() => true);

type Employee = { _id: unknown; name?: string; userId?: unknown };
type Actor = { userId: string; permissions?: string[] };
type Decision = 'approved' | 'rejected' | 'cancelled';

export async function detailRules(orgOid: Oid): Promise<{ policy: DetailPolicy; bankChangeFlagDays: number }> {
  const s = await HrmsSettings.findOne({ taskflowOrganizationId: orgOid }).select('detailPolicy bankChangeFlagDays').lean();
  return { policy: cleanDetailPolicy(s?.detailPolicy ?? {}), bankChangeFlagDays: s?.bankChangeFlagDays ?? 5 };
}

/** What each section says now. ID numbers come back in full only when `reveal` is set. */
async function currentValues(orgOid: Oid, employeeId: unknown, reveal = false): Promise<Record<DetailSection, unknown>> {
  const [e, p, b] = await Promise.all([
    HrmsEmployee.findById(employeeId).select('phone').lean(),
    HrmsPersonalDetails.findOne({ taskflowOrganizationId: orgOid, employeeId }).lean(),
    HrmsBankAccount.findOne({ taskflowOrganizationId: orgOid, employeeId }).lean(),
  ]);
  return {
    phone: e?.phone ?? '',
    personalEmail: p?.personalEmail ?? '',
    emergencyContact: p?.emergencyContact?.name ? { name: p.emergencyContact.name, relationship: p.emergencyContact.relationship ?? '', phone: p.emergencyContact.phone ?? '' } : null,
    address: p?.address?.line1 ? { line1: p.address.line1, line2: p.address.line2 ?? '', city: p.address.city ?? '', state: p.address.state ?? '', postalCode: p.address.postalCode ?? '', country: p.address.country ?? '' } : null,
    maritalStatus: p?.maritalStatus ?? '',
    legalName: p?.legalName ?? '',
    idNumbers: (p?.idNumbers ?? []).map((x) => (reveal ? { type: x.type, number: decryptSecret(x.numberEnc) } : { type: x.type, number: maskTail(x.last4) })),
    bank: b ? { accountName: b.accountName, accountNumber: maskTail(b.last4), bankName: b.bankName ?? '', routingType: b.routingType, routingCode: b.routingCode ?? '', branch: b.branch ?? '' } : null,
  };
}

/** Same value? ID numbers compare in full, so the stored ones are decrypted for this. */
async function unchanged(orgOid: Oid, employeeId: unknown, section: DetailSection, value: unknown): Promise<boolean> {
  if (section === 'bank') return false;
  const now = (await currentValues(orgOid, employeeId, section === 'idNumbers'))[section];
  return JSON.stringify(now ?? '') === JSON.stringify(value ?? '');
}

const history = (orgOid: Oid, employeeId: unknown, limit = 100) =>
  HrmsDetailChange.find({ taskflowOrganizationId: orgOid, employeeId }).select('-proof.key').populate('requestedBy', 'name').populate('decidedBy', 'name').sort({ createdAt: -1 }).limit(limit).lean();

/** Me → My details: what is on record (masked), the modes, what is waiting and the history. */
export async function myDetails(ws: string | null | undefined, employee: Employee) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [details, rules, changes] = await Promise.all([currentValues(orgOid, employee._id), detailRules(orgOid), history(orgOid, employee._id)]);
  return { details, policy: rules.policy, changes };
}

/** Writes one section's new value. A bank account goes through the bank record, which payroll and bank files read. */
async function writeValue(orgId: string, orgOid: Oid, employeeId: unknown, section: DetailSection, value: unknown, by: string) {
  if (section === 'phone') {
    await HrmsEmployee.updateOne({ _id: employeeId, taskflowOrganizationId: orgOid }, { $set: { phone: value || undefined } });
    return;
  }
  if (section === 'bank') {
    await setBankDetails(orgId, String(employeeId), value as Record<string, unknown>, FULL_PAY, by, null, { viaDetailChange: true });
    return;
  }
  const set =
    section === 'idNumbers'
      ? { idNumbers: (value as Array<{ type: string; number: string }>).map((x) => ({ type: x.type, numberEnc: encryptSecret(x.number), last4: x.number.slice(-4) })) }
      : { [section]: value || null };
  await HrmsPersonalDetails.updateOne({ taskflowOrganizationId: orgOid, employeeId }, { $set: set, $setOnInsert: { taskflowOrganizationId: orgOid, employeeId } }, { upsert: true });
}

function cleanFor(section: DetailSection, value: unknown) {
  if (section === 'bank') return cleanBankInput((value ?? {}) as Record<string, unknown>);
  return cleanDetailValue(section, value);
}

/** Who can approve a change to this section when no approval chain is set up. */
async function approversFor(orgId: string, section: DetailSection, exclude: string[]) {
  const perms = section === 'bank' ? [H.SALARY.MANAGE, H.PAYROLL.MANAGE] : [H.EMPLOYEE.UPDATE];
  const ids = new Set((await Promise.all(perms.map((p) => usersWithPermission(p, orgId)))).flat());
  for (const x of exclude) ids.delete(x);
  return [...ids];
}

async function openPayrollRun(orgOid: Oid) {
  return HrmsPayrollRun.findOne({ taskflowOrganizationId: orgOid, status: { $in: ['draft', 'finalized'] } }).select('period status').sort({ period: -1 }).lean();
}

/**
 * The person changes one section of their details from Me. Direct sections save at once; the rest wait for HR. A
 * bank change needs a proof file.
 */
export async function requestChange(
  ws: string | null | undefined,
  employee: Employee,
  input: { section?: unknown; value?: unknown; reason?: unknown },
  file: { buffer: Buffer; originalName: string; mimeType: string } | null | undefined,
  actorUserId: string
) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const section = String(input.section ?? '') as DetailSection;
  if (!(DETAIL_SECTIONS as readonly string[]).includes(section)) throw new ApiError(400, 'Choose which detail to change');
  const { policy, bankChangeFlagDays } = await detailRules(orgOid);
  const mode = policy[section];
  if (mode === 'hr_only') throw new ApiError(403, `${SECTION_LABELS[section]} is changed by HR. Ask HR to update it.`);
  let value: unknown = typeof input.value === 'string' && section !== 'phone' && section !== 'personalEmail' && section !== 'legalName' && section !== 'maritalStatus' ? safeJson(input.value) : input.value;
  value = cleanFor(section, value);
  if (await unchanged(orgOid, employee._id, section, value)) throw new ApiError(400, 'That is what is already on record');
  const reason = String(input.reason ?? '').trim().slice(0, 500);

  if (mode === 'direct') {
    const before = describeDetail(section, (await currentValues(orgOid, employee._id))[section]);
    await writeValue(orgId, orgOid, employee._id, section, value, actorUserId);
    const change = await HrmsDetailChange.create({ taskflowOrganizationId: orgOid, employeeId: employee._id, section, mode: 'direct', state: 'applied', from: before, to: describeDetail(section, value), reason, requestedBy: actorUserId, decidedAt: new Date() });
    logAudit({ userId: actorUserId, action: 'hr.details.update', resourceType: 'employee', resourceId: String(employee._id), meta: { section, changeId: String(change._id) } });
    return HrmsDetailChange.findById(change._id).lean();
  }

  const pending = await HrmsDetailChange.findOne({ taskflowOrganizationId: orgOid, employeeId: employee._id, section, state: 'pending' }).select('_id').lean();
  if (pending) throw new ApiError(409, `You already have a ${SECTION_LABELS[section].toLowerCase()} change waiting for HR. Cancel it first to ask for a different one.`);
  if (section === 'bank' && !file?.buffer?.length) throw new ApiError(400, 'Attach proof of the new account, such as a bank statement or a cancelled cheque');
  const proof = file && file.buffer.length ? await saveUpload(file!).then((s) => ({ key: s.key, originalName: s.originalName, mimeType: s.mimeType, size: s.size })) : null;
  const now = await currentValues(orgOid, employee._id);
  const flag = section === 'bank' ? nearPayroll(new Date(), bankChangeFlagDays, await openPayrollRun(orgOid)) : null;
  const change = await HrmsDetailChange.create({
    taskflowOrganizationId: orgOid,
    employeeId: employee._id,
    section,
    mode: 'approval',
    state: 'pending',
    from: describeDetail(section, now[section]),
    to: describeDetail(section, value),
    valueEnc: encryptSecret(JSON.stringify(value)),
    reason,
    proof,
    nearPayroll: flag,
    requestedBy: actorUserId,
  });
  const id = String(change._id);
  logAudit({ userId: actorUserId, action: 'hr.details.request', resourceType: 'employee', resourceId: String(employee._id), meta: { section, changeId: id, nearPayroll: flag } });

  if (await isApprovalChainEnabled(orgId, 'detail_change')) {
    try {
      await submitForApproval(orgId, 'detail_change', id, actorUserId);
    } catch (err) {
      await HrmsDetailChange.deleteOne({ _id: change._id });
      throw err;
    }
  } else {
    const ids = await approversFor(orgId, section, [actorUserId, String(employee.userId ?? '')]);
    if (!ids.length) {
      await HrmsDetailChange.deleteOne({ _id: change._id });
      throw new ApiError(400, 'Nobody else can approve this change yet. Ask HR to update it for you.');
    }
    const title = `${employee.name ?? 'Someone'}: ${SECTION_LABELS[section].toLowerCase()} change${flag ? ' (close to payroll)' : ''}`;
    await Promise.all(ids.map((userId) => notifyUser({ userId, eventKey: 'approval_requested', title, body: `${change.from} → ${change.to}`, link: '/hrms/detail-changes' }).catch(() => undefined)));
  }
  if (section === 'bank' && employee.userId) {
    // Told on both accounts, so a change they did not make stands out.
    void notifyUser({ userId: String(employee.userId), eventKey: 'approval_requested', title: 'Bank account change asked for', body: `From ${change.from} to ${change.to}. Pay goes to the old account until HR approves it. If you did not ask for this, tell HR now.`, link: '/me?tab=profile' }).catch(() => undefined);
  }
  return HrmsDetailChange.findById(change._id).select('-proof.key').lean();
}

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    throw new ApiError(400, 'The new details could not be read');
  }
}

/** Decide a waiting change: HR (within reach), or the person cancelling their own. With the chain on, the chain decides. */
export async function decideChange(ws: string | null | undefined, id: string, decision: Decision, actor: Actor, opts: { as: 'hr' | 'self'; note?: unknown; reach?: Reach; employeeId?: unknown }) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!['approved', 'rejected', 'cancelled'].includes(decision)) throw new ApiError(400, 'Choose approved, rejected or cancelled');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Change not found');
  const c = await HrmsDetailChange.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Change not found');
  if (opts.as === 'hr' && !reaches(opts.reach ?? null, c.employeeId)) throw new ApiError(404, 'Change not found');
  if (opts.as === 'self') {
    if (String(opts.employeeId) !== String(c.employeeId)) throw new ApiError(404, 'Change not found');
    if (decision !== 'cancelled') throw new ApiError(403, 'You can only cancel your own change');
  }
  if (c.state !== 'pending') throw new ApiError(409, `This change is already ${c.state}`);
  const note = opts.note ? String(opts.note).slice(0, 500) : undefined;
  if (await isApprovalChainEnabled(orgId, 'detail_change')) {
    if (decision === 'cancelled') await cancelForRecord(orgId, 'detail_change', id, actor.userId, 'Change cancelled');
    else {
      await decideForRecord(orgId, 'detail_change', id, actor, decision === 'approved' ? 'approve' : 'reject', note);
      return HrmsDetailChange.findById(id).select('-proof.key').populate('employeeId', POPULATE).lean();
    }
  }
  return applyChangeDecision(id, orgId, decision, actor.userId, { note, permissions: actor.permissions });
}

/** Whether this user may approve this change: not their own, and a bank account needs salary or payroll rights. */
export async function assertCanDecideChange(ws: string | null | undefined, id: string, userId: string, permissions?: string[]) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await HrmsDetailChange.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('employeeId requestedBy section').lean();
  if (!c) throw new ApiError(404, 'Change not found');
  const e = await HrmsEmployee.findById(c.employeeId).select('userId').lean();
  if (String(c.requestedBy) === userId || (e?.userId && String(e.userId) === userId)) throw new ApiError(403, 'You cannot approve or reject a change to your own details');
  if (permissions && c.section === 'bank' && !payAccessOf((p) => userHasPermission(permissions, p)).set) throw new ApiError(403, 'Approving a bank account change needs the manage salary or payroll permission');
  if (permissions && c.section !== 'bank' && !userHasPermission(permissions, H.EMPLOYEE.UPDATE)) throw new ApiError(403, 'Approving a change to personal details needs the update employee permission');
  return c;
}

/** Write a decision; the approval engine calls it once its chain has finished. */
export async function applyChangeDecision(id: string, ws: string | null | undefined, decision: Decision, userId: string, opts: { note?: string; permissions?: string[] } = {}) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const c = await HrmsDetailChange.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('+valueEnc').lean();
  if (!c) throw new ApiError(404, 'Change not found');
  if (c.state !== 'pending') throw new ApiError(409, `This change is already ${c.state}`);
  if (decision !== 'cancelled') await assertCanDecideChange(orgId, id, userId, opts.permissions);
  const state: DetailChangeState = decision === 'approved' ? 'applied' : decision;
  const won = await HrmsDetailChange.updateOne({ _id: c._id, state: 'pending' }, { $set: { state, decidedBy: userId, decidedAt: new Date(), decisionNote: opts.note, valueEnc: null } });
  if (!won.modifiedCount) throw new ApiError(409, 'This change has just been decided by someone else');
  if (decision === 'approved') {
    try {
      await writeValue(orgId, orgOid, c.employeeId, c.section, JSON.parse(decryptSecret(c.valueEnc ?? '')), userId);
    } catch (err) {
      await HrmsDetailChange.updateOne({ _id: c._id }, { $set: { state: 'pending', valueEnc: c.valueEnc }, $unset: { decidedBy: 1, decidedAt: 1, decisionNote: 1 } });
      throw err;
    }
  }
  logAudit({ userId, action: `hr.details.${decision}`, resourceType: 'employee', resourceId: String(c.employeeId), meta: { section: c.section, changeId: id } });
  const e = await HrmsEmployee.findById(c.employeeId).select('userId').lean();
  if (e?.userId && String(e.userId) !== userId && decision !== 'cancelled') {
    const label = SECTION_LABELS[c.section];
    const body = c.section === 'bank' && decision === 'approved' ? `Pay now goes to ${c.to} instead of ${c.from}. If you did not ask for this, tell HR now.` : `${c.from} → ${c.to}`;
    void notifyUser({ userId: String(e.userId), eventKey: 'approval_decided', title: `${label} change ${decision}`, body, link: '/me?tab=profile' }).catch(() => undefined);
  }
  return HrmsDetailChange.findById(c._id).select('-proof.key').populate('employeeId', POPULATE).lean();
}

/** HR's list of changes (waiting by default), within reach. */
export async function listChanges(ws: string | null | undefined, query: { state?: string; section?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid, ...employeeFilter(reach, 'employeeId') };
  filter.state = query.state === 'all' ? { $exists: true } : query.state || 'pending';
  if (query.section) filter.section = String(query.section);
  return HrmsDetailChange.find(filter).select('-proof.key').populate('employeeId', POPULATE).populate('requestedBy', 'name').populate('decidedBy', 'name').sort({ createdAt: -1 }).limit(500).lean();
}

/** One person's details for HR, masked; `reveal` shows ID numbers in full and is audited. */
export async function employeeDetails(ws: string | null | undefined, employeeId: string, reach: Reach, opts: { reveal?: boolean; actorId: string }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  assertReaches(reach, employeeId);
  const exists = await HrmsEmployee.exists({ _id: employeeId, taskflowOrganizationId: orgOid });
  if (!exists) throw new ApiError(404, 'Employee not found');
  if (opts.reveal) logAudit({ userId: opts.actorId, action: 'hr.details.view_ids', resourceType: 'employee', resourceId: employeeId });
  const [details, rules, changes] = await Promise.all([currentValues(orgOid, employeeId, Boolean(opts.reveal)), detailRules(orgOid), history(orgOid, employeeId)]);
  return { details, policy: rules.policy, changes };
}

/** HR changes a section directly (any mode; the bank account has its own screen). Kept in the history as HR's. */
export async function hrSetDetail(ws: string | null | undefined, employeeId: string, input: { section?: unknown; value?: unknown; reason?: unknown }, actorId: string, reach: Reach) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(404, 'Employee not found');
  assertReaches(reach, employeeId);
  const section = String(input.section ?? '') as DetailSection;
  if (section === 'bank') throw new ApiError(400, 'Change bank details from Payroll → Bank details');
  if (!(DETAIL_SECTIONS as readonly string[]).includes(section)) throw new ApiError(400, 'Choose which detail to change');
  const e = await HrmsEmployee.findOne({ _id: employeeId, taskflowOrganizationId: orgOid }).select('_id').lean();
  if (!e) throw new ApiError(404, 'Employee not found');
  const value = cleanFor(section, input.value);
  if (await unchanged(orgOid, employeeId, section, value)) throw new ApiError(400, 'That is what is already on record');
  const before = describeDetail(section, (await currentValues(orgOid, employeeId))[section]);
  await writeValue(orgId, orgOid, employeeId, section, value, actorId);
  const change = await HrmsDetailChange.create({ taskflowOrganizationId: orgOid, employeeId, section, mode: 'hr', state: 'applied', from: before, to: describeDetail(section, value), reason: String(input.reason ?? '').trim().slice(0, 500), requestedBy: actorId, decidedBy: actorId, decidedAt: new Date() });
  logAudit({ userId: actorId, action: 'hr.details.update', resourceType: 'employee', resourceId: employeeId, meta: { section, changeId: String(change._id), by: 'hr' } });
  return change.toObject();
}

/** Records HR's own bank edits in the same history (called from the bank details screen). */
export async function recordBankEdit(orgOid: Oid, employeeId: unknown, from: string, to: string, actorId: string) {
  await HrmsDetailChange.create({ taskflowOrganizationId: orgOid, employeeId, section: 'bank', mode: 'hr', state: 'applied', from, to, requestedBy: actorId, decidedBy: actorId, decidedAt: new Date() });
}

/** The proof file of a change, for the person or HR within reach. */
export async function changeProof(ws: string | null | undefined, id: string, who: { employeeId?: unknown; hrReach?: Reach | undefined }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'File not found');
  const c = await HrmsDetailChange.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c?.proof?.key) throw new ApiError(404, 'File not found');
  const own = who.employeeId && String(who.employeeId) === String(c.employeeId);
  const hr = who.hrReach !== undefined && reaches(who.hrReach, c.employeeId);
  if (!own && !hr) throw new ApiError(404, 'File not found');
  return { key: c.proof.key, name: c.proof.originalName ?? 'proof' };
}
