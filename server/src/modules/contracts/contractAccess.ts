/**
 * Who may see and change which contracts (AUT-133).
 *
 * Kind decides the permission family: MSAs use the MSA permissions, retainers and AMCs the retainer
 * permissions, and every other kind (hourly, other) only the CRM contract permissions. The CRM contract
 * permissions are the general contract rights and cover every kind.
 *
 * Renewal permissions reach every kind, but only contracts with an end or renewal date, only their renewal
 * fields, and they may only change end date, renewal date, auto-renew and status. SLA permissions reach no
 * contract at all. The contracts dashboard permission shows the dashboard's figures for every kind.
 *
 * On top of that, CRM record scope (AUT-29) applies: someone limited to their own or their team's records
 * reaches a contract only through an account they reach (by owner) or a deal they reach.
 */
import mongoose from 'mongoose';
import type { Request } from 'express';
import { ApiError } from '../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { crmReachFor, crmReachOf, dealScopeFilter, type CrmReach } from '../crm/crmScope';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CONTRACTS;
const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.CONTRACT;

export type ContractFamily = 'msa' | 'retainer' | 'other';
const FAMILIES: ContractFamily[] = ['msa', 'retainer', 'other'];
/** The kinds of the MSA and retainer families; every other kind, a workspace's own ones included (AUT-246), is "other". */
const FAMILY_KINDS: Record<Exclude<ContractFamily, 'other'>, string[]> = {
  msa: ['msa'],
  retainer: ['retainer', 'amc'],
};
const NAMED_KINDS = [...FAMILY_KINDS.msa, ...FAMILY_KINDS.retainer];

export function familyOf(kind: unknown): ContractFamily {
  if (kind === 'msa') return 'msa';
  if (kind === 'retainer' || kind === 'amc') return 'retainer';
  return 'other';
}

const READ: Record<ContractFamily, string[]> = {
  msa: [C.MSA.LIST, C.MSA.READ, C.MSA.MANAGE, CRM.LIST, CRM.READ],
  retainer: [C.RETAINER.LIST, C.RETAINER.MANAGE, CRM.LIST, CRM.READ],
  other: [CRM.LIST, CRM.READ],
};
const CREATE: Record<ContractFamily, string[]> = {
  msa: [C.MSA.MANAGE, CRM.CREATE],
  retainer: [C.RETAINER.MANAGE, CRM.CREATE],
  other: [CRM.CREATE],
};
const UPDATE: Record<ContractFamily, string[]> = {
  msa: [C.MSA.MANAGE, CRM.UPDATE],
  retainer: [C.RETAINER.MANAGE, CRM.UPDATE],
  other: [CRM.UPDATE],
};
const DELETE: Record<ContractFamily, string[]> = {
  msa: [C.MSA.MANAGE, CRM.DELETE],
  retainer: [C.RETAINER.MANAGE, CRM.DELETE],
  other: [CRM.DELETE],
};
const RENEWAL_READ = [C.RENEWAL.READ, C.RENEWAL.MANAGE];

/** The fields renewal access may change, and the statuses it may set. */
export const RENEWAL_FIELDS = [
  'endDate', 'renewalDate', 'autoRenew', 'status',
  // Renewal terms (AUT-139).
  'noticePeriodDays', 'renewalTermMonths', 'upliftPercent', 'renewalOwnerId',
] as const;
const RENEWAL_STATUSES = ['active', 'expired', 'cancelled'];
/** What renewal-only access shows of a contract. */
const RENEWAL_VIEW = [
  '_id', 'title', 'kind', 'accountId', 'customerOrgId', 'status', 'value', 'currency',
  'startDate', 'endDate', 'renewalDate', 'autoRenew', 'renewalHistory', 'createdAt', 'updatedAt',
  'noticePeriodDays', 'renewalTermMonths', 'upliftPercent', 'renewalOwnerId', 'noticeDeadline', 'renewalDealId', 'keyDates', 'renewalDeal',
];

const hasAny = (perms: string[], codes: string[]) => codes.some((c) => userHasPermission(perms, c));

export type ContractAccess = {
  perms: string[];
  /** Families read in full. */
  families: ContractFamily[];
  /** Renewal access to contracts outside those families. */
  renewalRead: boolean;
  renewalManage: boolean;
  dashboard: boolean;
  reach: CrmReach;
};

type ScopedReq = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };

export async function contractAccessFor(req: ScopedReq): Promise<ContractAccess> {
  const perms = req.user?.permissions ?? [];
  return {
    perms,
    families: FAMILIES.filter((f) => hasAny(perms, READ[f])),
    renewalRead: hasAny(perms, RENEWAL_READ),
    renewalManage: userHasPermission(perms, C.RENEWAL.MANAGE),
    dashboard: userHasPermission(perms, C.DASHBOARD.READ),
    reach: await crmReachFor(req),
  };
}

/** Every permission that shows at least some contracts (in full or their renewal fields). */
export const CONTRACT_SEE_PERMISSIONS = [...new Set([...FAMILIES.flatMap((f) => READ[f]), ...RENEWAL_READ])];

/** The same access for a viewer outside a request: global search, the record graph, the calendar (AUT-293). */
export async function contractAccessOf(
  orgOid: mongoose.Types.ObjectId,
  viewer: { userId: string; permissions: string[] }
): Promise<ContractAccess> {
  const perms = viewer.permissions ?? [];
  return {
    perms,
    families: FAMILIES.filter((f) => hasAny(perms, READ[f])),
    renewalRead: hasAny(perms, RENEWAL_READ),
    renewalManage: userHasPermission(perms, C.RENEWAL.MANAGE),
    dashboard: userHasPermission(perms, C.DASHBOARD.READ),
    reach: await crmReachOf(orgOid, viewer),
  };
}

/** True when this access shows no contract at all. */
export function seesNoContracts(access: ContractAccess): boolean {
  return access.families.length === 0 && !access.renewalRead;
}

/** Full access to every kind with no record scope, for jobs and internal callers. */
export const FULL_CONTRACT_ACCESS: ContractAccess = {
  perms: [],
  families: [...FAMILIES],
  renewalRead: true,
  renewalManage: true,
  dashboard: true,
  reach: null,
};

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

/** Contracts within CRM record scope: through an account (by owner) or a deal the viewer reaches. */
async function scopeFilter(orgOid: mongoose.Types.ObjectId, reach: CrmReach): Promise<Record<string, unknown> | null> {
  if (reach === null) return null;
  const people = [...reach.userIds].map(oid);
  const [accountIds, dealIds] = await Promise.all([
    CrmAccount.find({ taskflowOrganizationId: orgOid, ownerId: { $in: people } }).distinct('_id'),
    CrmDeal.find({ taskflowOrganizationId: orgOid, ...dealScopeFilter(reach) }).distinct('_id'),
  ]);
  const [linkedOrgs, accountOrgs] = await Promise.all([
    CustomerOrg.find({ taskflowOrganizationId: orgOid, crmAccountId: { $in: accountIds } }).distinct('_id'),
    CrmAccount.find({ _id: { $in: accountIds }, customerOrgId: { $ne: null } }).distinct('customerOrgId'),
  ]);
  return {
    $or: [
      { accountId: { $in: accountIds } },
      { customerOrgId: { $in: [...linkedOrgs, ...accountOrgs] } },
      { dealId: { $in: dealIds } },
    ],
  };
}

function kindCondition(families: ContractFamily[]): Record<string, unknown> {
  const named = families.flatMap((f) => (f === 'other' ? [] : FAMILY_KINDS[f]));
  if (!families.includes('other')) return { kind: { $in: named } };
  return { kind: { $nin: NAMED_KINDS.filter((k) => !named.includes(k)) } };
}

const HAS_DATES = { $or: [{ endDate: { $ne: null } }, { renewalDate: { $ne: null } }] };

/**
 * Mongo conditions for the contracts this viewer may see, to be put in an $and with the caller's filter.
 * `forDashboard` lets the dashboard permission reach every kind.
 */
export async function contractFilter(
  workspaceId: string | null | undefined,
  access: ContractAccess,
  opts: { forDashboard?: boolean } = {}
): Promise<Array<Record<string, unknown>>> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const out: Array<Record<string, unknown>> = [];
  const allKinds = access.families.length === FAMILIES.length || (opts.forDashboard && access.dashboard);
  if (!allKinds) {
    const full = kindCondition(access.families);
    out.push(access.renewalRead ? { $or: [full, HAS_DATES] } : full);
  }
  const scope = await scopeFilter(orgOid, access.reach);
  if (scope) out.push(scope);
  return out;
}

/** Full view of this contract, renewal-only view, or none. */
export function viewOf(access: ContractAccess, c: { kind?: unknown; endDate?: unknown; renewalDate?: unknown }): 'full' | 'renewal' | null {
  if (access.families.includes(familyOf(c.kind))) return 'full';
  if (access.renewalRead && (c.endDate || c.renewalDate)) return 'renewal';
  return null;
}

/** Cuts a contract down to its renewal fields for renewal-only viewers. */
export function shapeFor<T extends Record<string, unknown>>(access: ContractAccess, c: T): T | Record<string, unknown> {
  if (viewOf(access, c) !== 'renewal') return c;
  const out: Record<string, unknown> = { limited: true };
  for (const key of RENEWAL_VIEW) if (key in c) out[key] = c[key];
  return out;
}

/** 403 unless the viewer may create a contract of this kind. */
export function assertCanCreate(access: ContractAccess, kind: unknown): void {
  if (!hasAny(access.perms, CREATE[familyOf(kind ?? 'other')])) {
    throw new ApiError(403, `You don't have permission to create ${label(familyOf(kind ?? 'other'))}`);
  }
}

/**
 * 403 unless the viewer may make this change. Full update rights on the contract's kind (and on the new
 * kind, if it changes) allow anything; renewal rights allow only the renewal fields.
 */
export function assertCanUpdate(access: ContractAccess, existing: { kind?: unknown }, input: Record<string, unknown>): void {
  const from = familyOf(existing.kind);
  const to = 'kind' in input ? familyOf(input.kind) : from;
  if (hasAny(access.perms, UPDATE[from]) && hasAny(access.perms, UPDATE[to])) return;
  if (access.renewalManage) {
    const other = Object.keys(input).filter((k) => !(RENEWAL_FIELDS as readonly string[]).includes(k));
    if (other.length === 0) {
      if ('status' in input && !RENEWAL_STATUSES.includes(String(input.status))) {
        throw new ApiError(403, 'Renewal access can only set a contract active, expired or cancelled');
      }
      return;
    }
    throw new ApiError(403, 'Renewal access can only change the end date, renewal date, auto-renew, status and renewal terms');
  }
  throw new ApiError(403, `You don't have permission to edit ${label(from === to ? from : to)}`);
}

/** 403 unless the viewer has full edit rights on this contract's kind (renewal rights are not enough). */
export function assertCanFullyUpdate(access: ContractAccess, existing: { kind?: unknown }, what = 'do this'): void {
  const family = familyOf(existing.kind);
  if (!hasAny(access.perms, UPDATE[family])) throw new ApiError(403, `You need edit rights on ${label(family)} to ${what}`);
}

export function canFullyUpdate(perms: string[], kind: unknown): boolean {
  return hasAny(perms, UPDATE[familyOf(kind)]);
}

export function assertCanDelete(access: ContractAccess, existing: { kind?: unknown }): void {
  const family = familyOf(existing.kind);
  if (!hasAny(access.perms, DELETE[family])) throw new ApiError(403, `You don't have permission to delete ${label(family)}`);
}

function label(f: ContractFamily): string {
  return f === 'msa' ? 'MSAs' : f === 'retainer' ? 'retainers and AMCs' : 'this kind of contract';
}
