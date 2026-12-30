/**
 * Amendments and change orders (AUT-138).
 *
 * An amendment is a numbered change to a contract: value up or down, a new end date, hours up or down, a new
 * hourly rate, or scope text, with the reason, the date it takes effect and, optionally, the signed document.
 * It is a draft until approved; approving applies it through the normal contract update, so the contract's
 * checks still hold and the value history records it against the amendment's number. The original terms stay
 * visible from the first change on.
 *
 * A change request approved on a project (AUT-44) makes a draft amendment on that project's statement of work
 * (or its contract) with the cost, schedule and hours impact it was approved with.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { CrmContract, type ICrmContract, type ICrmContractAmendment } from '../models/crmContract.model';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { fileInput, sha256Of } from './contractSigning.service';
import { updateContract } from './contracts.service';
import { assertAmendmentCanApply, signedAmendmentsRequired } from './amendmentSigning.service';

type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

function audit(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>): void {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

function asNumber(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ApiError(400, 'Amounts and hours must be numbers');
  return n;
}

function asDate(v: unknown): Date | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new ApiError(400, 'That date is not valid');
  return d;
}

async function load(id: string, workspaceId: string | null | undefined): Promise<Contract> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Contract not found');
  const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Contract not found');
  return c as unknown as Contract;
}

function findAmendment(c: Contract, amendmentId: string): ICrmContractAmendment {
  const a = (c.amendments ?? []).find((x) => String(x._id) === amendmentId);
  if (!a) throw new ApiError(404, 'Amendment not found');
  return a;
}

function changesFrom(input: Record<string, unknown>) {
  const raw = (input.changes && typeof input.changes === 'object' ? input.changes : input) as Record<string, unknown>;
  const changes: ICrmContractAmendment['changes'] = {};
  const valueDelta = asNumber(raw.valueDelta);
  if (valueDelta) changes.valueDelta = Math.round(valueDelta * 100) / 100;
  const endDate = asDate(raw.endDate);
  if (endDate) changes.endDate = endDate;
  const hoursDelta = asNumber(raw.hoursDelta);
  if (hoursDelta) changes.hoursDelta = hoursDelta;
  const hourlyRate = asNumber(raw.hourlyRate);
  if (hourlyRate !== undefined) {
    if (hourlyRate < 0) throw new ApiError(400, 'The hourly rate cannot be negative');
    changes.hourlyRate = hourlyRate;
  }
  const scope = raw.scope != null ? String(raw.scope).trim().slice(0, 5000) : '';
  if (scope) changes.scope = scope;
  if (!Object.keys(changes).length) throw new ApiError(400, 'Say what the amendment changes: value, end date, hours, rate or scope');
  return changes;
}

async function addAmendment(
  c: Contract,
  fields: Omit<ICrmContractAmendment, '_id' | 'number' | 'status' | 'createdAt'>,
  userId?: string
): Promise<Contract> {
  if (c.status !== 'draft' && c.status !== 'active') throw new ApiError(409, `A ${c.status} contract can't be amended`);
  const amendment = {
    _id: new mongoose.Types.ObjectId(),
    number: Math.max(0, ...(c.amendments ?? []).map((a) => a.number)) + 1,
    status: 'draft' as const,
    ...fields,
    createdBy: userId && mongoose.isValidObjectId(userId) ? oid(userId) : undefined,
    createdAt: new Date(),
  };
  // $push with a number check, so two amendments made at once can't share a number.
  const updated = await CrmContract.findOneAndUpdate(
    { _id: c._id, 'amendments.number': { $ne: amendment.number } },
    { $push: { amendments: amendment } },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(409, 'Another amendment was added in the meantime. Try again');
  audit(userId, 'contract.amendment_created', c._id, {
    number: amendment.number,
    reason: amendment.reason,
    changes: amendment.changes,
    source: amendment.source,
    ...(amendment.changeRequestKey ? { changeRequest: amendment.changeRequestKey } : {}),
  });
  return updated as unknown as Contract;
}

export async function createAmendment(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await load(id, workspaceId);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give the reason for the amendment');
  const changes = changesFrom(input);
  let document: ICrmContractAmendment['document'];
  if (input.document && typeof input.document === 'object') {
    const file = fileInput(input.document as Record<string, unknown>);
    if (!/\.pdf$/i.test(file.originalName) && (await signedAmendmentsRequired(c.taskflowOrganizationId))) {
      throw new ApiError(400, "Attach the amendment's document as a PDF, so it can be sent for signature");
    }
    document = { url: file.url, originalName: file.originalName, mimeType: file.mimeType, size: file.size, sha256: await sha256Of(file.url) };
  }
  return addAmendment(
    c,
    { reason: reason.slice(0, 1000), effectiveDate: asDate(input.effectiveDate) ?? new Date(), changes, document, source: 'manual' },
    userId
  );
}

/** Applies a draft amendment to the contract's terms and records what they were before and after. */
export async function approveAmendment(id: string, amendmentId: string, workspaceId: string | null | undefined, userId?: string) {
  const c = await load(id, workspaceId);
  const a = findAmendment(c, amendmentId);
  if (a.status !== 'draft') throw new ApiError(409, `Amendment ${a.number} is already ${a.status}`);
  // Not while it's out for signature, and only once signed where the workspace says so (AUT-296).
  await assertAmendmentCanApply(c, a);
  const before = { value: c.value, endDate: c.endDate ?? null, hoursIncluded: c.hoursIncluded ?? null, hourlyRate: c.hourlyRate ?? null };
  const input: Record<string, unknown> = {};
  if (a.changes.valueDelta) {
    const next = Math.round(((Number(c.value) || 0) + a.changes.valueDelta) * 100) / 100;
    if (next < 0) throw new ApiError(400, `Amendment ${a.number} would make the contract value negative`);
    input.value = next;
  }
  if (a.changes.endDate) {
    if (c.startDate && new Date(a.changes.endDate) < new Date(c.startDate)) throw new ApiError(400, 'The new end date is before the contract starts');
    input.endDate = a.changes.endDate;
    // A renewal date that followed the old end date follows the new one.
    if (!c.renewalDate || (c.endDate && new Date(c.renewalDate).getTime() === new Date(c.endDate).getTime())) input.renewalDate = a.changes.endDate;
  }
  if (a.changes.hoursDelta) {
    const next = (Number(c.hoursIncluded) || 0) + a.changes.hoursDelta;
    if (next < 0) throw new ApiError(400, `Amendment ${a.number} would make the included hours negative`);
    input.hoursIncluded = next;
  }
  if (a.changes.hourlyRate !== undefined) input.hourlyRate = a.changes.hourlyRate;

  // Claim the amendment first, so it is applied once even if approved twice at the same moment.
  const claimed = await CrmContract.updateOne(
    { _id: c._id, amendments: { $elemMatch: { _id: a._id, status: 'draft' } } },
    { $set: { 'amendments.$.status': 'approved', 'amendments.$.approvedAt': new Date(), ...(userId && mongoose.isValidObjectId(userId) ? { 'amendments.$.approvedBy': oid(userId) } : {}) } }
  );
  if (!claimed.modifiedCount) throw new ApiError(409, `Amendment ${a.number} was already decided`);
  try {
    if (Object.keys(input).length) {
      await updateContract(String(c._id), String(c.taskflowOrganizationId), input, userId, { source: 'amendment', amendmentNumber: a.number });
    }
  } catch (err) {
    await CrmContract.updateOne({ _id: c._id, 'amendments._id': a._id }, { $set: { 'amendments.$.status': 'draft' }, $unset: { 'amendments.$.approvedAt': 1, 'amendments.$.approvedBy': 1 } });
    throw err;
  }
  const after = await load(id, workspaceId);
  await CrmContract.updateOne(
    { _id: c._id, 'amendments._id': a._id },
    {
      $set: {
        'amendments.$.before': before,
        'amendments.$.after': { value: after.value, endDate: after.endDate ?? null, hoursIncluded: after.hoursIncluded ?? null, hourlyRate: after.hourlyRate ?? null },
      },
    }
  );
  audit(userId, 'contract.amendment_approved', c._id, { number: a.number, before, changes: a.changes });
  return load(id, workspaceId);
}

export async function cancelAmendment(id: string, amendmentId: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await load(id, workspaceId);
  const a = findAmendment(c, amendmentId);
  if (a.status !== 'draft') throw new ApiError(409, `Amendment ${a.number} is already ${a.status}`);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for dropping the amendment');
  // Dropping the amendment closes its open signature request too (AUT-296).
  const openRound = a.signing && ['sent', 'partially_signed'].includes(a.signing.status);
  const done = await CrmContract.updateOne(
    { _id: c._id, amendments: { $elemMatch: { _id: a._id, status: 'draft' } } },
    {
      $set: {
        'amendments.$.status': 'cancelled',
        'amendments.$.cancelledAt': new Date(),
        'amendments.$.cancelReason': reason.slice(0, 1000),
        ...(openRound ? { 'amendments.$.signing': { ...a.signing, status: 'cancelled', cancelReason: reason.slice(0, 1000), links: [] } } : {}),
      },
    }
  );
  if (!done.modifiedCount) throw new ApiError(409, `Amendment ${a.number} was already decided`);
  audit(userId, 'contract.amendment_cancelled', c._id, { number: a.number, reason });
  return load(id, workspaceId);
}

type ChangeRequestLike = {
  _id: unknown;
  project: unknown;
  key: string;
  title: string;
  description?: string | null;
  costImpact?: number | null;
  currency?: string | null;
  scheduleImpactDays?: number | null;
  hoursImpact?: number | null;
  createdBy?: unknown;
};

/**
 * A change request approved on a project becomes a draft amendment on the project's statement of work (a
 * contract under an MSA first, then any other draft or active contract on the project). Only once per change
 * request. Returns the contract, or null when the project has no contract to amend.
 */
export async function draftAmendmentFromChangeRequest(cr: ChangeRequestLike): Promise<Contract | null> {
  if (await CrmContract.exists({ 'amendments.changeRequestId': cr._id })) return null;
  const candidates = await CrmContract.find({ projectId: cr.project, status: { $in: ['draft', 'active'] } })
    .sort({ updatedAt: -1 })
    .lean();
  const c = (candidates.find((x) => x.parentContractId) ?? candidates.find((x) => x.kind !== 'msa') ?? candidates[0]) as unknown as Contract | undefined;
  if (!c) return null;

  const changes: ICrmContractAmendment['changes'] = {};
  const notes: string[] = [];
  const cost = Number(cr.costImpact) || 0;
  if (cost) {
    if (!cr.currency || cr.currency === c.currency) changes.valueDelta = cost;
    else notes.push(`Cost impact ${cost} ${cr.currency} is in a different currency from the contract (${c.currency}); set the value change by hand.`);
  }
  // Quoted hours land on the amendment, for retainers and hour-based statements of work (AUT-297).
  const hours = Number(cr.hoursImpact) || 0;
  if (hours) changes.hoursDelta = hours;
  const days = Number(cr.scheduleImpactDays) || 0;
  if (days && c.endDate) changes.endDate = new Date(new Date(c.endDate).getTime() + days * 86_400_000);
  else if (days) notes.push(`The delivery date moves ${days > 0 ? '+' : ''}${days} day(s).`);
  const scope = [String(cr.description ?? '').trim(), ...notes].filter(Boolean).join('\n\n').slice(0, 5000);
  changes.scope = scope || `${cr.key} ${cr.title}`;

  const createdBy = cr.createdBy ? String(cr.createdBy) : undefined;
  return addAmendment(
    c,
    {
      reason: `Change request ${cr.key}: ${cr.title}`.slice(0, 1000),
      effectiveDate: new Date(),
      changes,
      source: 'change_request',
      changeRequestId: oid(cr._id),
      changeRequestKey: cr.key,
    },
    createdBy
  );
}
