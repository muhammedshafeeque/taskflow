/**
 * Checks that what an asset or licence points at belongs to the same workspace (AUT-202): a person must be an active
 * member, and an account, vendor or purchase order must be this workspace's. Without this, an id from another
 * workspace could be stored and the asset list would then show that person's name and email.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';

type Oid = mongoose.Types.ObjectId;

/** The id inside a value the client sent back: a plain id, or a populated `{ _id }` object. */
export function refId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof mongoose.Types.ObjectId) return value.toHexString();
  if (typeof value === 'object' && '_id' in (value as Record<string, unknown>)) return refId((value as { _id: unknown })._id);
  const s = String(value);
  return s || null;
}

const asOid = (value: unknown, label: string): Oid => {
  const id = refId(value);
  if (!id || !mongoose.isValidObjectId(id)) throw new ApiError(400, `${label} is not a valid id`);
  return new mongoose.Types.ObjectId(id);
};

/** A person who can be given an asset or a seat: an active, enabled member of this workspace. */
export async function activeMember(orgOid: Oid, value: unknown, label = 'Person'): Promise<Oid> {
  const userId = asOid(value, label);
  const [member, user] = await Promise.all([
    OrganizationMember.exists({ organization: orgOid, user: userId, status: 'active' }),
    User.findById(userId).select('enabled isServiceAccount').lean<{ enabled?: boolean; isServiceAccount?: boolean } | null>(),
  ]);
  if (!member || !user || user.enabled === false || user.isServiceAccount) throw new ApiError(400, `${label} must be an active member of this workspace`);
  return userId;
}

/** An account (customer or vendor) of this workspace. */
export async function workspaceAccount(orgOid: Oid, value: unknown, label: string): Promise<Oid | undefined> {
  if (refId(value) === null) return undefined;
  const id = asOid(value, label);
  if (!(await CrmAccount.exists({ _id: id, taskflowOrganizationId: orgOid }))) throw new ApiError(400, `${label} was not found in this workspace`);
  return id;
}

/** A purchase order of this workspace. */
export async function workspacePurchaseOrder(orgOid: Oid, value: unknown): Promise<Oid | undefined> {
  if (refId(value) === null) return undefined;
  const id = asOid(value, 'Purchase order');
  if (!(await PurchaseOrder.exists({ _id: id, taskflowOrganizationId: orgOid }))) throw new ApiError(400, 'Purchase order was not found in this workspace');
  return id;
}

/**
 * Of these user ids, the ones that belong to this workspace: members (active or invited), and people with an employee
 * record here, so someone who has left still shows by name on the asset they had. Anyone else is never shown.
 */
export async function workspaceUserIds(orgOid: Oid, ids: Array<unknown>): Promise<Set<string>> {
  const wanted = [...new Set(ids.map(refId).filter((id): id is string => Boolean(id && mongoose.isValidObjectId(id))))];
  if (!wanted.length) return new Set();
  const oids = wanted.map((id) => new mongoose.Types.ObjectId(id));
  const [members, employees] = await Promise.all([
    OrganizationMember.find({ organization: orgOid, user: { $in: oids } }).select('user').lean(),
    HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $in: oids } }).select('userId').lean(),
  ]);
  return new Set([...members.map((m) => String(m.user)), ...employees.map((e) => String(e.userId))]);
}

/** Blank out populated people who aren't this workspace's, so their name and email never leave it. */
export async function hideOutsideUsers<T extends Record<string, unknown>>(orgOid: Oid, rows: T[], fields: string[]): Promise<T[]> {
  const ids: unknown[] = [];
  for (const r of rows) for (const f of fields) {
    const v = r[f];
    if (Array.isArray(v)) ids.push(...v);
    else if (v) ids.push(v);
  }
  const allowed = await workspaceUserIds(orgOid, ids);
  const keep = (v: unknown) => {
    const id = refId(v);
    return id && allowed.has(id) ? v : null;
  };
  return rows.map((r) => {
    const out: Record<string, unknown> = { ...r };
    for (const f of fields) {
      const v = r[f];
      if (Array.isArray(v)) out[f] = v.map(keep).filter(Boolean);
      else if (v) out[f] = keep(v) ?? undefined;
    }
    return out as T;
  });
}
