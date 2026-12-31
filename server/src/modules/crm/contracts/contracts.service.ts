import { baseTotaller } from '../../core/fx.service';
import mongoose from 'mongoose';
import { checkPickValue, pickListLabels } from '../../core/pickLists';
import '../crmPickLists';
import {
  CrmContract,
  type CrmContractKind,
  type CrmContractSupportPeriod,
} from '../models/crmContract.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { Project } from '../../projects/project.model';
import { BillingSubscription } from '../../billing/models/billingSubscription.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { PurchaseOrder } from '../../procurement/models/purchaseOrder.model';
import { logAudit } from '../../auditLogs/logAudit';
import { startOfUtcDay } from './contractLifecycle.service';
import { CrmDeal } from '../models/crmDeal.model';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { hoursUsedFor, type HoursUsed } from './contractHours';
import { assertSignedIfRequired } from './contractSignedRule';
import { mainCurrencyOf, moneyFigure } from './contractMoney';
import { contractFilter, FULL_CONTRACT_ACCESS, shapeFor, viewOf, type ContractAccess } from '../../contracts/contractAccess';
import { keyDatesOf, noticeDeadlineOf } from './contractRenewalDates';
import { assertRenewalOwner, renewalDealOf, renewalsSummary } from './contractRenewals.service';
import { billingViewOf, refreshCycleSchedule } from './contractBilling.service';
import { assertContractApproved, assertRedFlagsCleared, raisesTerms } from './contractApproval';
import { currencyFor } from '../../core/baseCurrency';

const SUPPORT_PERIODS: CrmContractSupportPeriod[] = [
  'lifelong_with_payment',
  'from_prod_release',
  'from_last_invoice',
];

const ALLOWED_UPDATE = [
  'title',
  'kind',
  'value',
  'currency',
  'billingCycle',
  'startDate',
  'endDate',
  'renewalDate',
  'autoRenew',
  'hoursIncluded',
  // Hours used are worked out from logged time (AUT-134); only the opening balance is typed in.
  'openingHoursUsed',
  'billableOnly',
  'hourlyRate',
  'supportPeriod',
  'supportDurationMonths',
  'prodReleaseDate',
  'status',
  'notes',
  'projectId',
  'dealId',
  'slaPolicyId',
  'customerOrgId',
  'accountId',
  // The MSA a statement of work sits under (AUT-138).
  'parentContractId',
  // Renewal terms (AUT-139).
  'noticePeriodDays',
  'renewalTermMonths',
  'upliftPercent',
  'renewalOwnerId',
  // Terms the AI review can fill (AUT-304).
  'paymentTermsDays',
  'liabilityCap',
  'governingLaw',
] as const;

/** Notice period, renewal term and uplift must be sensible numbers (AUT-139). */
function assertRenewalTerms(input: Record<string, unknown>): void {
  const check = (key: string, min: number, max: number, label: string) => {
    if (!(key in input)) return;
    const v = input[key];
    if (v === null || v === undefined || v === '') return;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new ApiError(400, label);
  };
  check('noticePeriodDays', 0, 3650, 'Notice period must be 0 to 3650 days');
  check('renewalTermMonths', 1, 120, 'Renewal term must be 1 to 120 months');
  check('upliftPercent', -100, 1000, 'Renewal uplift must be between -100% and 1000%');
  check('paymentTermsDays', 0, 365, 'Payment terms must be 0 to 365 days');
  for (const [key, max, label] of [['liabilityCap', 500, 'liability cap'], ['governingLaw', 200, 'governing law']] as const) {
    if (key in input && input[key] != null && String(input[key]).length > max) throw new ApiError(400, `The ${label} can be up to ${max} characters`);
  }
}

/** The notice deadline as it stands for these dates, or null to clear it. */
function deadlineFor(c: { renewalDate?: unknown; endDate?: unknown; noticePeriodDays?: unknown }): Date | null {
  return noticeDeadlineOf({
    renewalDate: (c.renewalDate as Date | null | undefined) ?? null,
    endDate: (c.endDate as Date | null | undefined) ?? null,
    noticePeriodDays: c.noticePeriodDays === null || c.noticePeriodDays === undefined ? null : Number(c.noticePeriodDays),
  });
}

export type ListContractsQuery = {
  accountId?: string;
  customerOrgId?: string;
  kind?: string;
  status?: string;
  renewingWithinDays?: number;
};

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  d.setMonth(d.getMonth() + months);
  return d;
}

function assertHourlyFields(kind: string, input: Record<string, unknown>) {
  if (kind !== 'hourly') return;
  const rate = Number(input.hourlyRate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new ApiError(400, 'Hourly rate is required and must be greater than 0');
  }
  const period = String(input.supportPeriod ?? '') as CrmContractSupportPeriod;
  if (!SUPPORT_PERIODS.includes(period)) {
    throw new ApiError(400, 'Support period is required for hourly agreements');
  }
  if (period !== 'lifelong_with_payment') {
    const months = Number(input.supportDurationMonths);
    if (!Number.isFinite(months) || months < 1) {
      throw new ApiError(400, 'Support duration (months) is required and must be at least 1');
    }
  }
  if (period === 'from_prod_release' && !asDate(input.prodReleaseDate)) {
    throw new ApiError(400, 'Prod release date is required for this support period');
  }
}

function pickUpdates(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_UPDATE) {
    if (!(key in input)) continue;
    const val = input[key];
    if (key === 'startDate' || key === 'endDate' || key === 'renewalDate' || key === 'prodReleaseDate') {
      out[key] = val === null || val === '' ? null : asDate(val);
      continue;
    }
    if (
      key === 'value' ||
      key === 'hoursIncluded' ||
      key === 'openingHoursUsed' ||
      key === 'hourlyRate' ||
      key === 'supportDurationMonths' ||
      key === 'noticePeriodDays' ||
      key === 'renewalTermMonths' ||
      key === 'upliftPercent' ||
      key === 'paymentTermsDays'
    ) {
      out[key] = val === null || val === undefined || val === '' ? undefined : Number(val);
      continue;
    }
    if (key === 'liabilityCap' || key === 'governingLaw') {
      const text = val === null || val === undefined ? '' : String(val).trim();
      out[key] = text || undefined;
      continue;
    }
    if (key === 'autoRenew' || key === 'billableOnly') {
      out[key] = Boolean(val);
      continue;
    }
    if (key === 'projectId' || key === 'dealId' || key === 'slaPolicyId' || key === 'customerOrgId' || key === 'accountId' || key === 'parentContractId' || key === 'renewalOwnerId') {
      out[key] = val === null || val === '' ? null : val;
      continue;
    }
    out[key] = val;
  }
  return out;
}

type ContractRefs = {
  accountId?: unknown;
  customerOrgId?: unknown;
  projectId?: unknown;
  dealId?: unknown;
  slaPolicyId?: unknown;
};

const REF_KEYS = ['accountId', 'customerOrgId', 'projectId', 'dealId', 'slaPolicyId'] as const;
const REF_LABEL: Record<(typeof REF_KEYS)[number], string> = {
  accountId: 'Account',
  customerOrgId: 'Customer organisation',
  projectId: 'Project',
  dealId: 'Deal',
  slaPolicyId: 'SLA policy',
};

function refId(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

const same = (a: unknown, b: unknown) => String(a) === String(b);

/**
 * A statement of work sits under an MSA of the same customer in the same workspace (AUT-138). An MSA has no
 * parent, and nothing deeper than MSA → SOW.
 */
async function assertParent(
  orgOid: mongoose.Types.ObjectId,
  child: { _id?: unknown; kind?: unknown; accountId?: unknown; customerOrgId?: unknown },
  parentId: unknown
): Promise<void> {
  const id = refId(parentId);
  if (!id) return;
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, 'MSA id is not valid');
  if (child.kind === 'msa') throw new ApiError(400, 'An MSA cannot sit under another MSA');
  if (child._id && same(child._id, id)) throw new ApiError(400, 'A contract cannot sit under itself');
  const parent = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('kind status accountId customerOrgId').lean();
  if (!parent) throw new ApiError(404, 'MSA not found');
  if (parent.kind !== 'msa') throw new ApiError(400, 'A statement of work can only sit under an MSA');
  if (parent.status === 'cancelled' || parent.status === 'expired') throw new ApiError(400, `That MSA is ${parent.status}`);
  const sameCustomer =
    (parent.accountId && child.accountId && same(parent.accountId, child.accountId)) ||
    (parent.customerOrgId && child.customerOrgId && same(parent.customerOrgId, child.customerOrgId));
  if (!sameCustomer) throw new ApiError(400, 'The MSA belongs to a different customer');
}

const TRACKED = ['value', 'endDate', 'hoursIncluded', 'hourlyRate'] as const;

function termsOf(c: Record<string, unknown>) {
  return { value: c.value as number | undefined, endDate: (c.endDate as Date | undefined) ?? null, hoursIncluded: (c.hoursIncluded as number | undefined) ?? null, hourlyRate: (c.hourlyRate as number | undefined) ?? null };
}

function termKey(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/**
 * Every record a contract points at must be in the contract's own workspace and belong to the same
 * customer (AUT-132). Throws 400 for a malformed id or a mismatch, 404 for a record not in this workspace.
 */
async function assertContractRefs(orgOid: mongoose.Types.ObjectId, refs: ContractRefs): Promise<void> {
  const ids: Partial<Record<(typeof REF_KEYS)[number], string>> = {};
  for (const key of REF_KEYS) {
    const id = refId(refs[key]);
    if (!id) continue;
    if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, `${REF_LABEL[key]} id is not valid`);
    ids[key] = id;
  }
  const [account, customerOrg, project, deal, sla] = await Promise.all([
    ids.accountId ? CrmAccount.findOne({ _id: ids.accountId, taskflowOrganizationId: orgOid }).select('customerOrgId').lean() : null,
    ids.customerOrgId ? CustomerOrg.findOne({ _id: ids.customerOrgId, taskflowOrganizationId: orgOid }).select('crmAccountId').lean() : null,
    ids.projectId ? Project.findOne({ _id: ids.projectId, taskflowOrganizationId: orgOid }).select('orgId crmAccountId').lean() : null,
    ids.dealId ? CrmDeal.findOne({ _id: ids.dealId, taskflowOrganizationId: orgOid }).select('accountId customerOrgId').lean() : null,
    ids.slaPolicyId ? SlaPolicy.findOne({ _id: ids.slaPolicyId, taskflowOrganizationId: orgOid }).select('_id').lean() : null,
  ]);
  if (ids.accountId && !account) throw new ApiError(400, 'That account is not in this workspace');
  if (ids.customerOrgId && !customerOrg) throw new ApiError(400, 'That customer is not in this workspace');
  if (ids.projectId && !project) throw new ApiError(404, 'Project not found');
  if (ids.dealId && !deal) throw new ApiError(404, 'Deal not found');
  if (ids.slaPolicyId && !sla) throw new ApiError(404, 'SLA policy not found');

  const accountId = ids.accountId;
  const customerOrgId = ids.customerOrgId;
  if (account?.customerOrgId && customerOrgId && !same(account.customerOrgId, customerOrgId)) {
    throw new ApiError(400, 'The account is linked to a different customer organisation');
  }
  if (customerOrg?.crmAccountId && accountId && !same(customerOrg.crmAccountId, accountId)) {
    throw new ApiError(400, 'The customer organisation is linked to a different account');
  }
  if (project) {
    if (project.crmAccountId && accountId && !same(project.crmAccountId, accountId)) {
      throw new ApiError(400, 'The project belongs to a different account');
    }
    if (project.orgId && customerOrgId && !same(project.orgId, customerOrgId)) {
      throw new ApiError(400, 'The project belongs to a different customer organisation');
    }
  }
  if (deal) {
    if (deal.accountId && accountId && !same(deal.accountId, accountId)) {
      throw new ApiError(400, 'The deal belongs to a different account');
    }
    if (deal.customerOrgId && customerOrgId && !same(deal.customerOrgId, customerOrgId)) {
      throw new ApiError(400, 'The deal belongs to a different customer organisation');
    }
  }
}

/** AUT-240: a new contract's currency is what was chosen, else its deal's, else its account's, else the base. */
async function contractCurrency(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>, accountId: unknown): Promise<string> {
  const isId = (v: unknown) => Boolean(v) && mongoose.Types.ObjectId.isValid(String(v));
  const [deal, account] = await Promise.all([
    isId(input.dealId) ? CrmDeal.findOne({ _id: input.dealId, taskflowOrganizationId: orgOid }).select('currency').lean() : null,
    isId(accountId) ? CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: orgOid }).select('billingCurrency').lean() : null,
  ]);
  return currencyFor(orgOid, input.currency, deal?.currency, account?.billingCurrency);
}

async function resolveCustomerOrgId(
  orgOid: mongoose.Types.ObjectId,
  input: Record<string, unknown>
): Promise<{ customerOrgId?: string; accountId?: string }> {
  let customerOrgId = input.customerOrgId ? String(input.customerOrgId) : '';
  let accountId = input.accountId ? String(input.accountId) : undefined;

  if (accountId) {
    const account = await CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: orgOid }).lean();
    if (!account) throw new ApiError(400, 'That account is not in this workspace');
    if (!customerOrgId && account.customerOrgId) {
      customerOrgId = String(account.customerOrgId);
    }
  }

  if (!customerOrgId && accountId) {
    const linked = await CustomerOrg.findOne({
      taskflowOrganizationId: orgOid,
      crmAccountId: accountId,
    }).lean();
    if (linked) customerOrgId = String(linked._id);
  }

  if (customerOrgId) {
    const customerOrg = await CustomerOrg.findOne({ _id: customerOrgId, taskflowOrganizationId: orgOid });
    if (!customerOrg) throw new ApiError(400, 'That customer is not in this workspace');
  }

  if (!customerOrgId && !accountId) {
    throw new ApiError(400, 'Account or customer organisation is required');
  }

  return { customerOrgId: customerOrgId || undefined, accountId };
}

async function lastInvoiceDatesByContract(
  orgOid: mongoose.Types.ObjectId,
  contractIds: string[]
): Promise<Map<string, Date>> {
  const map = new Map<string, Date>();
  if (contractIds.length === 0) return map;
  const oids = contractIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (oids.length === 0) return map;

  const rows = await BillingInvoice.aggregate<{ _id: mongoose.Types.ObjectId; lastIssueDate: Date }>([
    {
      $match: {
        taskflowOrganizationId: orgOid,
        contractId: { $in: oids },
        status: { $ne: 'void' },
      },
    },
    { $group: { _id: '$contractId', lastIssueDate: { $max: '$issueDate' } } },
  ]);
  for (const row of rows) {
    map.set(String(row._id), new Date(row.lastIssueDate));
  }
  return map;
}

function enrichSupport(
  contract: Record<string, unknown>,
  lastInvoiceDate?: Date
): Record<string, unknown> {
  const period = contract.supportPeriod as CrmContractSupportPeriod | undefined;
  const months = Number(contract.supportDurationMonths ?? 0);
  let supportEndsAt: Date | null = null;
  let supportNote: string | undefined;

  if (period === 'lifelong_with_payment') {
    supportNote =
      contract.status === 'active'
        ? 'Lifelong while active with payment'
        : 'Lifelong with payment (inactive)';
  } else if (period === 'from_prod_release') {
    const release = contract.prodReleaseDate ? new Date(String(contract.prodReleaseDate)) : undefined;
    if (release && Number.isFinite(months) && months >= 1) {
      supportEndsAt = addMonths(release, months);
    } else {
      supportNote = 'Set prod release date and duration';
    }
  } else if (period === 'from_last_invoice') {
    if (lastInvoiceDate && Number.isFinite(months) && months >= 1) {
      supportEndsAt = addMonths(lastInvoiceDate, months);
    } else {
      supportNote = 'Starts after first invoice';
    }
  }

  return {
    ...contract,
    lastInvoiceDate: lastInvoiceDate ?? null,
    supportEndsAt,
    supportNote,
  };
}

export async function listContracts(
  workspaceId: string | null | undefined,
  query: ListContractsQuery = {},
  access: ContractAccess = FULL_CONTRACT_ACCESS
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  // Only the kinds and records this viewer reaches (AUT-133).
  const limits = await contractFilter(workspaceId, access);
  if (limits.length) filter.$and = limits;
  if (query.customerOrgId) filter.customerOrgId = query.customerOrgId;
  if (query.accountId) filter.accountId = query.accountId;
  if (query.kind) filter.kind = query.kind;
  if (query.status) filter.status = query.status;
  if (query.renewingWithinDays != null && query.renewingWithinDays > 0) {
    const now = new Date();
    const until = new Date(now.getTime() + query.renewingWithinDays * 24 * 60 * 60 * 1000);
    filter.status = query.status ?? 'active';
    filter.renewalDate = { $gte: now, $lte: until };
  }
  const rows = await CrmContract.find(filter)
    .populate('customerOrgId', 'name')
    .populate('accountId', 'name type')
    .populate('slaPolicyId', 'name')
    .sort({ renewalDate: 1, startDate: -1 })
    .lean();

  const hourlyIds = rows.filter((c) => c.kind === 'hourly').map((c) => String(c._id));
  const invoiceMap = await lastInvoiceDatesByContract(orgOid, hourlyIds);

  return rows.map((c) => {
    if (c.kind !== 'hourly') return shapeFor(access, c as Record<string, unknown>);
    return shapeFor(access, enrichSupport(c as Record<string, unknown>, invoiceMap.get(String(c._id))));
  });
}

/**
 * The contract as this viewer may see it, or 404 when it is in another workspace, out of CRM scope, or of a
 * kind they can't read (AUT-133).
 */
export async function findContractFor(id: string, workspaceId: string | null | undefined, access: ContractAccess) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(404, 'Contract not found');
  const limits = await contractFilter(workspaceId, access);
  const contract = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid, ...(limits.length ? { $and: limits } : {}) }).lean();
  if (!contract || !viewOf(access, contract)) throw new ApiError(404, 'Contract not found');
  return contract;
}

/**
 * The MSA → SOW view of a contract (AUT-138). An MSA lists the statements of work the viewer may see and their
 * committed value per currency; a SOW names its MSA and the MSA terms it inherits (SLA, hourly rate) unless it
 * sets its own.
 */
async function structureOf(contract: Record<string, unknown>, workspaceId: string | null | undefined, access: ContractAccess) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const out: Record<string, unknown> = {};
  if (contract.kind === 'msa') {
    const limits = await contractFilter(workspaceId, access);
    const sows = await CrmContract.find({ taskflowOrganizationId: orgOid, parentContractId: contract._id, ...(limits.length ? { $and: limits } : {}) })
      .select('title kind status value currency startDate endDate')
      .sort({ startDate: 1 })
      .lean();
    const committed = new Map<string, number>();
    for (const sow of sows) {
      if (sow.status === 'cancelled') continue;
      const cur = sow.currency || 'USD';
      committed.set(cur, (committed.get(cur) ?? 0) + (Number(sow.value) || 0));
    }
    out.sows = sows;
    out.committedByCurrency = [...committed.entries()].map(([currency, value]) => ({ currency, value: Math.round(value * 100) / 100 }));
  }
  if (contract.parentContractId) {
    const parent = await CrmContract.findOne({ _id: contract.parentContractId, taskflowOrganizationId: orgOid })
      .select('title kind status slaPolicyId hourlyRate currency endDate')
      .populate('slaPolicyId', 'name')
      .lean();
    if (parent) {
      out.parent = { _id: parent._id, title: parent.title, status: parent.status };
      const ownSla = contract.slaPolicyId;
      out.inheritedTerms = {
        slaPolicy: ownSla ? { value: ownSla, from: 'own' } : parent.slaPolicyId ? { value: parent.slaPolicyId, from: 'msa' } : null,
        hourlyRate:
          contract.hourlyRate != null
            ? { value: contract.hourlyRate, from: 'own' }
            : parent.hourlyRate != null
              ? { value: parent.hourlyRate, currency: parent.currency, from: 'msa' }
              : null,
      };
    }
  }
  return out;
}

export async function getContractById(
  id: string,
  workspaceId: string | null | undefined,
  access: ContractAccess = FULL_CONTRACT_ACCESS
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  await findContractFor(id, workspaceId, access);

  const contract = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid })
    .populate('customerOrgId', 'name')
    .populate('accountId', 'name type')
    .populate('slaPolicyId', 'name')
    // Who won or lost each renewal deal (AUT-298).
    .populate('renewalHistory.approvedBy', 'name email')
    .lean();
  if (!contract) throw new ApiError(404, 'Contract not found');

  let result: Record<string, unknown> = { ...contract };
  if (contract.kind === 'hourly') {
    const invoiceMap = await lastInvoiceDatesByContract(orgOid, [String(contract._id)]);
    result = enrichSupport(result, invoiceMap.get(String(contract._id)));

    const recentInvoices = await BillingInvoice.find({
      taskflowOrganizationId: orgOid,
      contractId: contract._id,
      status: { $ne: 'void' },
    })
      .select('number status issueDate total currency amountPaid')
      .sort({ issueDate: -1 })
      .limit(5)
      .lean();
    result.recentInvoices = recentInvoices;
  }

  if (contract.kind === 'retainer' || contract.kind === 'amc' || contract.hoursIncluded) {
    const hours = await hoursUsedFor(contract);
    result.hoursUsed = hours.hoursUsed;
    result.hoursPeriod = { start: hours.periodStart, end: hours.periodEnd };
  }

  Object.assign(result, await structureOf(contract as Record<string, unknown>, workspaceId, access));

  // Whether the approval chain applies to the current terms, for "Submit for approval" (AUT-302).
  try {
    const { contractApprovalState } = await import('./contractApproval');
    result.approvalGate = await contractApprovalState(orgId, contract);
  } catch (err) {
    console.error('[contract approval state]', err);
  }
  // Notice deadline, renewal and end date, and the renewal deal in hand (AUT-139).
  result.keyDates = keyDatesOf(contract);
  result.renewalDeal = await renewalDealOf(contract);
  // Payment schedule with billed, paid and remaining (AUT-140).
  result.billing = await billingViewOf(contract as unknown as Parameters<typeof billingViewOf>[0]);

  return shapeFor(access, result);
}

// ── Status rules (AUT-135) ───────────────────────────────────────────────

/** Allowed moves. Expired goes back to active only as a renewal (with a new end date). Cancelled is final. */
const STATUS_MOVES: Record<string, string[]> = {
  draft: ['active', 'cancelled'],
  active: ['expired', 'cancelled'],
  expired: ['active'],
  cancelled: [],
};
const STATUSES = Object.keys(STATUS_MOVES);

/** A contract can only be active with what it needs: a customer, a start, and (except hourly) a value and an end date. */
function assertActivatable(c: Record<string, unknown>): void {
  const missing: string[] = [];
  if (!c.accountId && !c.customerOrgId) missing.push('an account');
  if (!c.startDate) missing.push('a start date');
  if (c.kind !== 'hourly') {
    if (!(Number(c.value) > 0)) missing.push('a value');
    if (!c.endDate) missing.push('an end date');
  }
  if (missing.length) {
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}` : missing[0];
    throw new ApiError(400, `A contract needs ${list} before it can be active`);
  }
}

function auditContract(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>): void {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

export async function createContract(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const { customerOrgId, accountId } = await resolveCustomerOrgId(orgOid, input);
  if (!input.title || !String(input.title).trim()) throw new ApiError(400, 'Title is required');
  if (!input.startDate) throw new ApiError(400, 'Start date is required');

  await assertContractRefs(orgOid, {
    accountId,
    customerOrgId,
    projectId: input.projectId,
    dealId: input.dealId,
    slaPolicyId: input.slaPolicyId,
  });

  // One of the workspace's contract kinds (AUT-246).
  const kind = ((await checkPickValue(orgOid, 'crm.contract_kind', input.kind || 'other')) ?? 'other') as CrmContractKind;
  await assertParent(orgOid, { kind, accountId, customerOrgId }, input.parentContractId);
  assertHourlyFields(kind, input);
  assertRenewalTerms(input);
  await assertRenewalOwner(workspaceId, input.renewalOwnerId);
  const status = String(input.status ?? 'draft');
  if (status !== 'draft' && status !== 'active') throw new ApiError(400, 'A new contract starts as a draft or active');
  if (status === 'active') assertActivatable({ ...input, kind, accountId, customerOrgId });
  // A new contract has no signed agreement yet (AUT-137).
  if (status === 'active') await assertSignedIfRequired(orgOid, {});

  const endDate = asDate(input.endDate);
  const renewalDate = asDate(input.renewalDate) ?? endDate;
  const supportPeriod = input.supportPeriod
    ? (String(input.supportPeriod) as CrmContractSupportPeriod)
    : undefined;
  const supportDurationMonths =
    input.supportDurationMonths != null && input.supportDurationMonths !== ''
      ? Number(input.supportDurationMonths)
      : undefined;
  const hourlyRate =
    input.hourlyRate != null && input.hourlyRate !== '' ? Number(input.hourlyRate) : undefined;
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? undefined : Number(v));
  const noticePeriodDays = num(input.noticePeriodDays);

  const doc = await CrmContract.create({
    taskflowOrganizationId: orgOid,
    accountId: accountId || undefined,
    customerOrgId: customerOrgId || undefined,
    dealId: input.dealId || undefined,
    projectId: input.projectId || undefined,
    title: String(input.title).trim(),
    kind,
    value: Number(input.value ?? 0),
    currency: await contractCurrency(orgOid, input, accountId),
    billingCycle: input.billingCycle ?? 'monthly',
    startDate: asDate(input.startDate)!,
    endDate,
    renewalDate,
    autoRenew: Boolean(input.autoRenew),
    noticePeriodDays,
    renewalTermMonths: num(input.renewalTermMonths),
    upliftPercent: num(input.upliftPercent),
    renewalOwnerId: refId(input.renewalOwnerId) ?? undefined,
    noticeDeadline: deadlineFor({ renewalDate, endDate, noticePeriodDays }) ?? undefined,
    paymentTermsDays: num(input.paymentTermsDays),
    liabilityCap: input.liabilityCap ? String(input.liabilityCap).trim().slice(0, 500) || undefined : undefined,
    governingLaw: input.governingLaw ? String(input.governingLaw).trim().slice(0, 200) || undefined : undefined,
    hoursIncluded: input.hoursIncluded != null && input.hoursIncluded !== '' ? Number(input.hoursIncluded) : undefined,
    openingHoursUsed:
      input.openingHoursUsed != null && input.openingHoursUsed !== '' ? Number(input.openingHoursUsed) : undefined,
    billableOnly: Boolean(input.billableOnly),
    hourlyRate,
    supportPeriod,
    supportDurationMonths:
      supportPeriod && supportPeriod !== 'lifelong_with_payment' ? supportDurationMonths : undefined,
    prodReleaseDate: supportPeriod === 'from_prod_release' ? asDate(input.prodReleaseDate) : undefined,
    status,
    statusHistory: [{ at: new Date(), from: 'draft', to: status, by: userId && mongoose.isValidObjectId(userId) ? userId : undefined, reason: 'Created' }],
    slaPolicyId: input.slaPolicyId || undefined,
    parentContractId: refId(input.parentContractId) ?? undefined,
    notes: input.notes,
  });
  auditContract(userId, 'contract.created', doc._id, { title: doc.title, kind: doc.kind, status: doc.status, value: doc.value, currency: doc.currency });
  return doc.toObject();
}

export async function updateContract(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string,
  /** How a value change is recorded in the value history (AUT-138). */
  opts: { source?: 'edit' | 'amendment' | 'renewal'; amendmentNumber?: number } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!existing) throw new ApiError(404, 'Contract not found');

  const updates = pickUpdates(input);
  if ('kind' in updates) updates.kind = (await checkPickValue(orgOid, 'crm.contract_kind', updates.kind || 'other', existing.kind)) ?? 'other';
  const nextKind = String(updates.kind ?? existing.kind ?? 'other');
  const mergedForValidation: Record<string, unknown> = {
    hourlyRate: updates.hourlyRate !== undefined ? updates.hourlyRate : existing.hourlyRate,
    supportPeriod: updates.supportPeriod !== undefined ? updates.supportPeriod : existing.supportPeriod,
    supportDurationMonths:
      updates.supportDurationMonths !== undefined ? updates.supportDurationMonths : existing.supportDurationMonths,
    prodReleaseDate: updates.prodReleaseDate !== undefined ? updates.prodReleaseDate : existing.prodReleaseDate,
  };
  assertHourlyFields(nextKind, mergedForValidation);
  assertRenewalTerms(updates);
  if ('renewalOwnerId' in updates) await assertRenewalOwner(workspaceId, updates.renewalOwnerId);

  // Check the references as they will stand after this edit (AUT-132).
  if (REF_KEYS.some((key) => key in updates)) {
    const merged: ContractRefs = {};
    for (const key of REF_KEYS) merged[key] = key in updates ? updates[key] : existing[key];
    if (!merged.accountId && !merged.customerOrgId) {
      throw new ApiError(400, 'Account or customer organisation is required');
    }
    await assertContractRefs(orgOid, merged);
  }

  // MSA → SOW structure (AUT-138).
  if ('parentContractId' in updates || 'kind' in updates || 'accountId' in updates || 'customerOrgId' in updates) {
    const parentId = 'parentContractId' in updates ? updates.parentContractId : existing.parentContractId;
    await assertParent(
      orgOid,
      {
        _id: existing._id,
        kind: nextKind,
        accountId: 'accountId' in updates ? updates.accountId : existing.accountId,
        customerOrgId: 'customerOrgId' in updates ? updates.customerOrgId : existing.customerOrgId,
      },
      parentId
    );
    if (existing.kind === 'msa' && nextKind !== 'msa' && (await CrmContract.exists({ parentContractId: existing._id }))) {
      throw new ApiError(400, 'This MSA has statements of work under it, so it must stay an MSA');
    }
  }

  // Status moves follow the allowed path (AUT-135).
  const push: Record<string, unknown> = {};
  const from = existing.status ?? 'draft';
  const to = 'status' in updates ? String(updates.status ?? '') : from;
  if (to !== from) {
    if (!STATUSES.includes(to)) throw new ApiError(400, 'Unknown contract status');
    if (!STATUS_MOVES[from]?.includes(to)) {
      throw new ApiError(400, from === 'cancelled' ? 'A cancelled contract cannot be changed back' : `A contract can't go from ${from} to ${to}`);
    }
    if (from === 'expired' && to === 'active') {
      const newEnd = updates.endDate instanceof Date ? updates.endDate : null;
      if (!newEnd || newEnd.getTime() < startOfUtcDay(new Date()).getTime()) {
        throw new ApiError(400, 'An expired contract becomes active again only when renewed: set a new end date from today on');
      }
    }
    let reason: string | undefined;
    if (to === 'cancelled') {
      reason = String(input.cancelReason ?? '').trim();
      if (!reason) throw new ApiError(400, 'Give a reason for cancelling the contract');
      updates.cancelReason = reason.slice(0, 1000);
      updates.cancelledAt = new Date();
    }
    if (to === 'active') {
      const merged: Record<string, unknown> = { ...existing, ...updates };
      for (const [k, v] of Object.entries(updates)) if (v === null) merged[k] = undefined;
      assertActivatable(merged);
      if (from === 'draft') await assertSignedIfRequired(orgOid, existing);
    }
    push.statusHistory = { at: new Date(), from, to, by: userId && mongoose.isValidObjectId(userId) ? userId : undefined, reason };
  } else if (to === 'active' && ['value', 'endDate', 'accountId', 'customerOrgId', 'kind'].some((k) => k in updates)) {
    // An active contract keeps what it needs to stay active.
    const merged: Record<string, unknown> = { ...existing, ...updates };
    for (const [k, v] of Object.entries(updates)) if (v === null) merged[k] = undefined;
    assertActivatable(merged);
  }

  // The approval chain holds activation and raises or extensions of an active contract (AUT-142). Renewals won
  // through a renewal deal are applied by the system and are not held here.
  if (opts.source !== 'renewal') {
    const merged: Record<string, unknown> = { ...existing, ...updates };
    for (const [k, v] of Object.entries(updates)) if (v === null) merged[k] = undefined;
    const before = { value: existing.value, currency: existing.currency, endDate: existing.endDate, kind: existing.kind };
    const after = { value: merged.value as number, currency: merged.currency as string, endDate: merged.endDate as Date | undefined, kind: merged.kind as string };
    const actor = userId && mongoose.isValidObjectId(userId) ? userId : undefined;
    if (to === 'active' && from !== 'active') {
      await assertContractApproved(orgId, String(existing._id), actor, 'activate the contract', after);
      await assertRedFlagsCleared(orgId, existing, actor, 'activate the contract');
    } else if (from === 'active' && to === 'active' && raisesTerms(before, after)) {
      const action = opts.source === 'amendment' ? `apply amendment ${opts.amendmentNumber ?? ''}`.trim() : 'save the new terms';
      await assertContractApproved(orgId, String(existing._id), actor, action, after, before);
    }
  }

  if (nextKind === 'hourly' && updates.supportPeriod === 'lifelong_with_payment') {
    updates.supportDurationMonths = undefined;
    updates.prodReleaseDate = null;
  }
  if (nextKind === 'hourly' && updates.supportPeriod && updates.supportPeriod !== 'from_prod_release') {
    if (!('prodReleaseDate' in updates)) updates.prodReleaseDate = null;
  }

  // Value, end date, hours and rate changes are kept with who made them; the first one keeps the original terms (AUT-138).
  const termChanges = TRACKED.filter((f) => f in updates && termKey(updates[f]) !== termKey((existing as Record<string, unknown>)[f])).map((field) => ({
    field,
    from: (existing as Record<string, unknown>)[field] ?? null,
    to: updates[field] ?? null,
  }));
  const extraSet: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  // The notice deadline follows the renewal date, end date and notice period (AUT-139).
  if (['renewalDate', 'endDate', 'noticePeriodDays'].some((k) => k in updates)) {
    const pick = (k: 'renewalDate' | 'endDate' | 'noticePeriodDays') => (k in updates ? updates[k] : (existing as Record<string, unknown>)[k]);
    const deadline = deadlineFor({ renewalDate: pick('renewalDate'), endDate: pick('endDate'), noticePeriodDays: pick('noticePeriodDays') });
    if (deadline) extraSet.noticeDeadline = deadline;
    else unset.noticeDeadline = 1;
  }
  // A term sent empty is cleared: $set drops undefined, so it is unset instead (AUT-304).
  for (const key of ['noticePeriodDays', 'renewalTermMonths', 'upliftPercent', 'paymentTermsDays', 'liabilityCap', 'governingLaw'] as const) {
    if (key in updates && updates[key] === undefined) {
      delete updates[key];
      unset[key] = 1;
    }
  }
  if (termChanges.length) {
    push.valueHistory = {
      at: new Date(),
      by: userId && mongoose.isValidObjectId(userId) ? userId : undefined,
      source: opts.source ?? 'edit',
      amendmentNumber: opts.amendmentNumber,
      changes: termChanges,
    };
    if (!existing.original) extraSet.original = { ...termsOf(existing as Record<string, unknown>), recordedAt: new Date() };
  }

  const updated = await CrmContract.findOneAndUpdate(
    // Only if nobody changed the status meanwhile, so two edits can't both pass the move check.
    { _id: id, taskflowOrganizationId: orgOid, status: existing.status },
    { $set: { ...updates, ...extraSet }, ...(Object.keys(push).length ? { $push: push } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(409, 'The contract changed while you were editing it. Reload and try again');
  // A schedule made from the billing cycle follows new terms for the rows not invoiced yet (AUT-140).
  if (updated.billingScheduleMode === 'cycle' && ['value', 'startDate', 'endDate', 'billingCycle'].some((k) => k in updates)) {
    await refreshCycleSchedule(updated._id);
  }
  const changed = Object.keys(updates).filter((k) => String((existing as Record<string, unknown>)[k] ?? '') !== String(updates[k] ?? ''));
  if (changed.length) {
    auditContract(userId, to !== from ? 'contract.status_changed' : 'contract.updated', updated._id, {
      changed,
      ...(to !== from ? { from, to, reason: updates.cancelReason } : {}),
    });
  }
  if (updated.kind === 'hourly') {
    const invoiceMap = await lastInvoiceDatesByContract(orgOid, [String(updated._id)]);
    return enrichSupport(updated as Record<string, unknown>, invoiceMap.get(String(updated._id)));
  }
  return updated;
}

export async function deleteContract(id: string, workspaceId: string | null | undefined, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('status title').lean();
  if (!existing) throw new ApiError(404, 'Contract not found');
  // Only an unreferenced draft is deleted; anything else is cancelled so its history stays (AUT-135).
  if (existing.status !== 'draft') throw new ApiError(409, 'Only a draft contract can be deleted. Cancel it instead');
  if (await CrmContract.exists({ taskflowOrganizationId: orgOid, parentContractId: existing._id })) {
    throw new ApiError(409, 'This MSA has statements of work under it. Move or delete them first');
  }
  const ref = { taskflowOrganizationId: orgOid, contractId: existing._id };
  const [invoices, subscriptions, tickets, orders] = await Promise.all([
    BillingInvoice.countDocuments(ref),
    BillingSubscription.countDocuments(ref),
    ServiceTicket.countDocuments(ref),
    PurchaseOrder.countDocuments(ref),
  ]);
  const uses = [
    [invoices, 'invoice'],
    [subscriptions, 'subscription'],
    [tickets, 'ticket'],
    [orders, 'purchase order'],
  ]
    .filter(([n]) => Number(n) > 0)
    .map(([n, what]) => `${n} ${what}${Number(n) > 1 ? 's' : ''}`);
  if (uses.length) throw new ApiError(409, `This contract is used by ${uses.join(', ')}. Cancel it instead`);
  const deleted = await CrmContract.findOneAndDelete({ _id: id, taskflowOrganizationId: orgOid, status: 'draft' });
  if (!deleted) throw new ApiError(409, 'The contract changed while you were deleting it. Reload and try again');
  auditContract(userId, 'contract.deleted', deleted._id, { title: deleted.title });
  return { deleted: true };
}

export async function getContractBurnDown(
  id: string,
  workspaceId: string | null | undefined,
  access: ContractAccess = FULL_CONTRACT_ACCESS
): Promise<HoursUsed & { contract: Record<string, unknown> }> {
  requireWorkspaceId(workspaceId);
  const contract = await findContractFor(id, workspaceId, access);
  // Hours and the contract itself are for full viewers only (AUT-133).
  if (viewOf(access, contract) !== 'full') throw new ApiError(404, 'Contract not found');
  // One calculation for burn-down, contract page and dashboard (AUT-134).
  const hours = await hoursUsedFor(contract);
  return { contract: { ...(contract as Record<string, unknown>), hoursUsed: hours.hoursUsed }, ...hours };
}

export async function getContractsHubDashboard(
  workspaceId: string | null | undefined,
  access: ContractAccess = FULL_CONTRACT_ACCESS
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const limits = await contractFilter(workspaceId, access, { forDashboard: true });
  const now = new Date();
  const in30 = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const in60 = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000);
  const in90 = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  const [contracts, slaPolicies] = await Promise.all([
    CrmContract.find({ taskflowOrganizationId: orgOid, ...(limits.length ? { $and: limits } : {}) }).lean(),
    SlaPolicy.find({ taskflowOrganizationId: orgOid }).select('name enabled').lean(),
  ]);

  const active = contracts.filter((c) => c.status === 'active');
  // Never add currencies together (AUT-136): each figure is per currency, `value` is the main currency only.
  const currency = mainCurrencyOf(active.length ? active : contracts);
  const toBase = await baseTotaller(orgOid);
  const money = (rows: typeof contracts) => moneyFigure(rows, currency, toBase);
  const activeMoney = money(active);
  const activeValue = activeMoney.value;

  const byStatus = ['draft', 'active', 'expired', 'cancelled'].map((status) => ({
    name: status,
    count: contracts.filter((c) => c.status === status).length,
    ...money(contracts.filter((c) => c.status === status)),
  }));

  const kindNames = await pickListLabels(orgOid, 'crm.contract_kind');
  const byKind = [...new Set([...Object.keys(kindNames), ...contracts.map((c) => c.kind ?? 'other')])].map((kind) => ({
    name: kindNames[kind] ?? kind.toUpperCase(),
    kind,
    count: contracts.filter((c) => (c.kind ?? 'other') === kind).length,
    ...money(contracts.filter((c) => (c.kind ?? 'other') === kind)),
  }));

  const renewals = contracts
    .filter((c) => c.status === 'active' && c.renewalDate)
    .map((c) => ({
      ...c,
      daysUntilRenewal: Math.ceil((new Date(c.renewalDate!).getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
    }))
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);

  const renewalsIn30 = renewals.filter((c) => c.daysUntilRenewal >= 0 && c.renewalDate! <= in30);
  const renewalsIn60 = renewals.filter((c) => c.daysUntilRenewal >= 0 && c.renewalDate! <= in60);
  const renewalsIn90 = renewals.filter((c) => c.daysUntilRenewal >= 0 && c.renewalDate! <= in90);

  const renewalBuckets = [
    { name: '0–30d', count: renewalsIn30.length, ...money(renewalsIn30) },
    {
      name: '31–60d',
      count: renewals.filter((c) => c.daysUntilRenewal > 30 && c.renewalDate! <= in60).length,
      ...money(renewals.filter((c) => c.daysUntilRenewal > 30 && c.renewalDate! <= in60)),
    },
    {
      name: '61–90d',
      count: renewals.filter((c) => c.daysUntilRenewal > 60 && c.renewalDate! <= in90).length,
      ...money(renewals.filter((c) => c.daysUntilRenewal > 60 && c.renewalDate! <= in90)),
    },
    {
      name: '90d+',
      count: renewals.filter((c) => c.daysUntilRenewal > 90).length,
      ...money(renewals.filter((c) => c.daysUntilRenewal > 90)),
    },
  ];

  const retainers = active.filter((c) => c.kind === 'retainer' || c.kind === 'amc');
  const burns = await Promise.all(retainers.map((c) => hoursUsedFor(c, now)));
  const retainerBurn = retainers.map((c, i) => {
    const included = c.hoursIncluded ?? 0;
    const used = burns[i].hoursUsed;
    return {
      _id: String(c._id),
      title: c.title,
      kind: c.kind,
      hoursIncluded: included,
      hoursUsed: used,
      percentUsed: burns[i].percentUsed,
      hoursRemaining: burns[i].hoursRemaining,
    };
  });

  const billingCycleMix = ['monthly', 'quarterly', 'annual', 'one_time'].map((cycle) => ({
    name: cycle,
    count: active.filter((c) => c.billingCycle === cycle).length,
    ...money(active.filter((c) => c.billingCycle === cycle)),
  }));

  return {
    counts: {
      total: contracts.length,
      active: active.length,
      msas: contracts.filter((c) => c.kind === 'msa').length,
      retainers: contracts.filter((c) => c.kind === 'retainer' || c.kind === 'amc').length,
      hourly: contracts.filter((c) => c.kind === 'hourly').length,
      renewalsIn30: renewalsIn30.length,
      renewalsIn90: renewalsIn90.length,
      slaPolicies: slaPolicies.length,
      slaEnabled: slaPolicies.filter((p) => p.enabled).length,
      autoRenew: active.filter((c) => c.autoRenew).length,
    },
    /** The main currency: `value` figures are in it; `values` hold every currency. */
    currency,
    currencies: [...new Set(contracts.map((c) => (c.currency || 'USD').toUpperCase()))].sort(),
    activeValue,
    activeValues: activeMoney.values,
    // All currencies in the base currency, with the rate dates (AUT-327).
    activeBase: activeMoney.base,
    byStatus,
    byKind,
    renewalBuckets,
    upcomingRenewals: renewalsIn90.slice(0, 12).map((c) => ({
      _id: String(c._id),
      title: c.title,
      kind: c.kind ?? 'other',
      value: c.value ?? 0,
      currency: c.currency ?? 'USD',
      renewalDate: c.renewalDate,
      daysUntilRenewal: c.daysUntilRenewal,
      autoRenew: c.autoRenew,
      accountId: String(c.accountId),
    })),
    retainerBurn: retainerBurn.sort((a, b) => b.percentUsed - a.percentUsed).slice(0, 10),
    billingCycleMix,
    // Renewal rate, value kept and lost, and notice deadlines coming up (AUT-139).
    renewals: renewalsSummary(contracts, now, toBase),
    slaPolicies: slaPolicies.map((p) => ({
      _id: String(p._id),
      name: p.name,
      enabled: p.enabled,
    })),
  };
}
