import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { Asset } from '../assets/models/asset.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { PO_STATUSES, PurchaseOrder, IPurchaseOrderLine, type PoLineProvision, type PoStatus } from './models/purchaseOrder.model';
import { checkPickValue, pickListLabels } from '../core/pickLists';
import { ASSET_CATEGORY_LIST } from '../assets/assetPickLists';
import { PO_CATEGORY_LIST, poCreates } from './procurementPickLists';
import { ProcurementSettings } from './models/procurementSettings.model';
import { lineReceivedQty, poBillingSummaries, poTaxRate, type BillMatchBasis, type BillOverAction } from './poBillMatch';

export { lineReceivedQty, poTaxRate };
import { ApprovalRequest } from '../approvals/approval.models';
import { VendorBill } from '../ledger/ledger.models';
import { baseCurrencyFor } from '../ledger/ledger.service';
import { nextWorkspaceNumber } from '../billing/workspaceNumber';
import { nextAssetTag } from '../assets/assetTag';
import { logAudit } from '../auditLogs/logAudit';
import { Project } from '../projects/project.model';
import { budgetsForPos, enforcePoBudget } from './poBudget';
import * as vendors from './vendorProfile.service';
import { assertVendorUsable } from './vendorProfile.service';
import { cleanUnit } from '../billing/units';
import { roundMoney } from '../../shared/money';
import {
  canDecideRecord,
  cancelForRecord,
  decideForRecord,
  isApprovalChainEnabled,
  submitForApproval,
} from '../approvals/approvals.service';

const P_PO = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT.PO;

/** Valid purchase order status transitions; approval cannot be bypassed. */
export const PO_TRANSITIONS: Record<PoStatus, readonly PoStatus[]> = {
  draft: ['pending_approval', 'cancelled'],
  pending_approval: ['approved', 'draft', 'cancelled'],
  approved: ['ordered', 'cancelled'],
  // partially_received is reached by recording a receipt (AUT-199); "received" receives everything still outstanding.
  ordered: ['partially_received', 'received', 'cancelled'],
  partially_received: ['received', 'cancelled'],
  received: [],
  cancelled: [],
};

const VALID_STATUSES = [...PO_STATUSES];

export interface ApproverLimitRule {
  userId?: string;
  roleId?: string;
  maxAmount: number;
}

export interface ProcurementSettingsValues {
  singleApproverLimit: number | null;
  maxOrderAmount: number | null;
  secondApproverIds: string[];
  approverLimits: ApproverLimitRule[];
}

/** What the settings page reads and saves: the approval limits plus PO numbering (AUT-196). */
export interface ProcurementSettingsView extends ProcurementSettingsValues {
  poNumberPrefix: string;
  poNumberPadding: number;
  billMatchBasis: BillMatchBasis;
  billTolerancePercent: number;
  billOverAction: BillOverAction;
  requireVendorApproval: boolean;
  requiredVendorDocuments: string[];
  /** Over-budget POs get a warning, or can't go for approval (AUT-201). */
  budgetAction: 'warn' | 'block';
  departmentBudgets: Array<{ department: string; year: number; amount: number; currency: string }>;
  /** Terms printed on POs sent to vendors. */
  poTerms: string;
  /** Currency new POs start in: the workspace base currency, or USD when none is set. Read-only here. */
  defaultCurrency: string;
}

const PO_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,11}$/;

export interface PoTransitionActor {
  userId?: string;
  roleId?: string;
  permissions?: string[];
}

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function normalizeLines(raw: unknown, currency?: string | null): IPurchaseOrderLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => {
      const line = l as Record<string, unknown>;
      const quantity = Number(line.quantity ?? 1);
      const unitPrice = Number(line.unitPrice ?? 0);
      if (!Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new ApiError(400, 'Line item quantity and unit price must be non-negative numbers');
      }
      const out: IPurchaseOrderLine = {
        description: String(line.description ?? '').trim(),
        quantity,
        unitPrice,
        // In the order's currency's own decimal places (AUT-359): 3 for KWD, 0 for JPY.
        amount: roundMoney(quantity * unitPrice, currency),
      };
      const unit = cleanUnit(line.unit);
      if (unit) out.unit = unit;
      if (line.provision !== undefined && line.provision !== null && line.provision !== '') {
        if (!['asset', 'license', 'none'].includes(String(line.provision))) throw new ApiError(400, 'A line makes an asset, a licence or nothing');
        out.provision = String(line.provision) as PoLineProvision;
      }
      // Checked against the workspace's asset categories by checkLineCategories (AUT-246).
      if (line.assetCategory !== undefined && line.assetCategory !== null && line.assetCategory !== '') out.assetCategory = String(line.assetCategory).trim();
      return out;
    })
    .filter((l) => l.description);
}

/**
 * What an order's category makes on receipt (AUT-246), set per category in the workspace's list: assets, licences,
 * nothing unless a line says, or never (like services, whatever a line says).
 */
export type PoCreates = 'asset' | 'license' | 'none' | 'never';

/** What receiving a line makes when the line doesn't say (AUT-199). */
export function defaultProvision(creates: PoCreates): PoLineProvision {
  return creates === 'asset' || creates === 'license' ? creates : 'none';
}

export function lineProvision(creates: PoCreates, line: Pick<IPurchaseOrderLine, 'provision'>): PoLineProvision {
  if (creates === 'never') return 'none';
  return line.provision ?? defaultProvision(creates);
}

/** A category that never creates anything (services) can't have a line that makes assets or licences. */
async function assertLineProvisions(orgId: unknown, category: string, lines: IPurchaseOrderLine[]) {
  if ((await poCreates(orgId, category)) !== 'never') return;
  if (lines.some((l) => l.provision === 'asset' || l.provision === 'license')) {
    throw new ApiError(400, 'This purchase order category never creates assets or licences. Use another category for goods');
  }
}

/** Each line's asset category must be one of the workspace's (a line keeps one that was switched off since). */
async function checkLineCategories(orgId: unknown, lines: IPurchaseOrderLine[], before: IPurchaseOrderLine[] = []) {
  const had = new Set(before.map((l) => l.assetCategory).filter(Boolean));
  for (const l of lines) {
    if (!l.assetCategory) continue;
    l.assetCategory = await checkPickValue(orgId, ASSET_CATEGORY_LIST, l.assetCategory, had.has(l.assetCategory) ? l.assetCategory : undefined);
  }
}

/** The asset category for a line: its own choice, else guessed from the description (AUT-199). */
export function assetCategoryFor(line: Pick<IPurchaseOrderLine, 'assetCategory' | 'description'>): string {
  if (line.assetCategory) return line.assetCategory;
  const d = line.description.toLowerCase();
  if (/laptop|notebook|macbook|chromebook|thinkpad/.test(d)) return 'laptop';
  if (/desktop|workstation|imac|tower|\bpc\b/.test(d)) return 'desktop';
  if (/phone|iphone|android|mobile|tablet|ipad/.test(d)) return 'mobile';
  if (/server|nas\b|rack/.test(d)) return 'server';
  if (/router|switch|firewall|access point|wifi|modem|network/.test(d)) return 'network';
  if (/monitor|keyboard|mouse|headset|webcam|dock|printer|cable|adapter|charger|speaker|display/.test(d)) return 'peripheral';
  return 'other';
}

export function poTotals(lines: Array<Pick<IPurchaseOrderLine, 'amount'>>, taxRate: number, currency?: string | null) {
  if (!Number.isFinite(taxRate) || taxRate < 0) throw new ApiError(400, 'Tax rate must be non-negative');
  const subtotal = roundMoney(lines.reduce((s, l) => s + l.amount, 0), currency);
  const taxTotal = roundMoney(subtotal * (taxRate / 100), currency);
  return { subtotal, taxTotal, total: roundMoney(subtotal + taxTotal, currency) };
}

const PO_POPULATE = [
  { path: 'vendorAccountId', select: 'name' },
  { path: 'contractId', select: 'title' },
  { path: 'projectId', select: 'name key' },
  { path: 'requestedBy', select: 'name email' },
  { path: 'firstApprovedBy', select: 'name email' },
  { path: 'approvedBy', select: 'name email' },
];

function parseOptionalLimit(raw: unknown, field: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${field} must be a non-negative number`);
  return Math.round(n * 100) / 100;
}

function parseObjectId(raw: unknown, field: string): mongoose.Types.ObjectId {
  const s = String(raw ?? '').trim();
  if (!mongoose.Types.ObjectId.isValid(s)) throw new ApiError(400, `Invalid ${field}`);
  return new mongoose.Types.ObjectId(s);
}

/** Validate a requested PO status change against the workflow state machine. */
export function assertValidPoTransition(current: PoStatus, next: string): PoStatus {
  if (!VALID_STATUSES.includes(next as PoStatus)) {
    throw new ApiError(400, 'Invalid status');
  }
  if (!PO_TRANSITIONS[current].includes(next as PoStatus)) {
    throw new ApiError(400, `Cannot transition purchase order from ${current} to ${next}`);
  }
  return next as PoStatus;
}

/** Resolve the single-approver limit for a user, preferring explicit user rules over role rules. */
export function resolveUserApprovalLimit(
  userId: string,
  roleId: string | undefined,
  limits: ApproverLimitRule[]
): number | null {
  const byUser = limits.find((l) => l.userId && l.userId === userId);
  if (byUser) return byUser.maxAmount;
  if (roleId) {
    const byRole = limits.find((l) => l.roleId && l.roleId === roleId);
    if (byRole) return byRole.maxAmount;
  }
  return null;
}

/** Evaluate whether an approval action satisfies creator, limit, and two-step approver policies. */
export function evaluatePoApproval(params: {
  total: number;
  requestedBy?: string | null;
  firstApprovedBy?: string | null;
  userId?: string;
  roleId?: string;
  settings: ProcurementSettingsValues;
}): 'first_stage' | 'approved' {
  const { total, requestedBy, firstApprovedBy, userId, roleId, settings } = params;
  if (!userId) throw new ApiError(401, 'Authentication required to approve a purchase order');
  if (requestedBy && String(requestedBy) === String(userId)) {
    throw new ApiError(403, 'The creator of a purchase order cannot approve it');
  }
  if (settings.maxOrderAmount != null && total > settings.maxOrderAmount) {
    throw new ApiError(400, `Purchase order total (${total}) exceeds the workspace limit (${settings.maxOrderAmount})`);
  }

  const needsTwoStep = settings.singleApproverLimit != null && total > settings.singleApproverLimit;
  const userLimit = resolveUserApprovalLimit(String(userId), roleId, settings.approverLimits);

  if (needsTwoStep && !firstApprovedBy) {
    return 'first_stage';
  }

  if (needsTwoStep && firstApprovedBy) {
    if (String(firstApprovedBy) === String(userId)) {
      throw new ApiError(403, `A different user must provide the second approval for orders above ${settings.singleApproverLimit}`);
    }
    if (settings.secondApproverIds.length > 0 && !settings.secondApproverIds.includes(String(userId))) {
      throw new ApiError(403, `Only designated second approvers can approve orders above ${settings.singleApproverLimit}`);
    }
  }

  if (userLimit != null && total > userLimit) {
    throw new ApiError(403, `Purchase order total (${total}) exceeds your approval limit (${userLimit})`);
  }

  return 'approved';
}

function assertTransitionPermission(current: PoStatus, next: PoStatus, permissions?: string[]): void {
  if (!permissions) return;
  const has = (...required: string[]) => required.some((p) => userHasPermission(permissions, p));
  if (current === 'draft' && (next === 'pending_approval' || next === 'cancelled')) {
    if (!has(P_PO.CREATE, P_PO.MANAGE)) throw new ApiError(403, 'Insufficient permissions');
    return;
  }
  if (current === 'pending_approval' && (next === 'approved' || next === 'cancelled' || next === 'draft')) {
    if (!has(P_PO.APPROVE, P_PO.MANAGE)) throw new ApiError(403, 'Insufficient permissions to approve or reject purchase orders');
    return;
  }
  if (!has(P_PO.MANAGE)) throw new ApiError(403, 'Insufficient permissions');
}

// ── Settings & Approvers ─────────────────────────────────────────────────────

export async function getProcurementSettings(workspaceId: string | null | undefined): Promise<ProcurementSettingsView> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const [doc, base] = await Promise.all([ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).lean(), baseCurrencyFor(orgOid)]);
  return {
    poNumberPrefix: doc?.poNumberPrefix || 'PO-',
    poNumberPadding: Number(doc?.poNumberPadding) || 4,
    billMatchBasis: doc?.billMatchBasis === 'received' ? 'received' : 'ordered',
    billTolerancePercent: Number(doc?.billTolerancePercent) || 0,
    billOverAction: doc?.billOverAction === 'approval' ? 'approval' : 'block',
    requireVendorApproval: Boolean(doc?.requireVendorApproval),
    requiredVendorDocuments: (doc as { requiredVendorDocuments?: string[] } | null)?.requiredVendorDocuments ?? [],
    budgetAction: doc?.budgetAction === 'block' ? 'block' : 'warn',
    departmentBudgets: (doc?.departmentBudgets ?? []).map((b) => ({ department: b.department, year: b.year, amount: b.amount, currency: b.currency })),
    poTerms: doc?.poTerms ?? '',
    defaultCurrency: base ?? 'USD',
    singleApproverLimit: doc?.singleApproverLimit ?? null,
    maxOrderAmount: doc?.maxOrderAmount ?? null,
    secondApproverIds: (doc?.secondApproverIds ?? []).map(String),
    approverLimits: (doc?.approverLimits ?? []).map((r) => ({
      ...(r.userId ? { userId: String(r.userId) } : {}),
      ...(r.roleId ? { roleId: String(r.roleId) } : {}),
      maxAmount: r.maxAmount,
    })),
  };
}

export async function updateProcurementSettings(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  actorUserId?: string
): Promise<ProcurementSettingsView> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const update: Record<string, unknown> = {};

  if (input.poNumberPrefix !== undefined) {
    const prefix = String(input.poNumberPrefix ?? '').trim();
    if (!PO_PREFIX_RE.test(prefix)) {
      throw new ApiError(400, 'PO number prefix must be 1 to 12 letters, digits or / _ . - and start with a letter or digit');
    }
    update.poNumberPrefix = prefix;
  }
  if (input.poNumberPadding !== undefined) {
    const padding = Number(input.poNumberPadding);
    if (!Number.isInteger(padding) || padding < 1 || padding > 9) throw new ApiError(400, 'PO number digits must be a whole number from 1 to 9');
    update.poNumberPadding = padding;
  }

  if (input.billMatchBasis !== undefined) {
    if (input.billMatchBasis !== 'ordered' && input.billMatchBasis !== 'received') throw new ApiError(400, 'Bills are matched to what was ordered or what was received');
    update.billMatchBasis = input.billMatchBasis;
  }
  if (input.billTolerancePercent !== undefined) {
    const t = input.billTolerancePercent === null || input.billTolerancePercent === '' ? 0 : Number(input.billTolerancePercent);
    if (!Number.isFinite(t) || t < 0 || t > 100) throw new ApiError(400, 'Bill tolerance must be between 0 and 100 %');
    update.billTolerancePercent = Math.round(t * 100) / 100;
  }
  if (input.billOverAction !== undefined) {
    if (input.billOverAction !== 'block' && input.billOverAction !== 'approval') throw new ApiError(400, 'A bill over its PO is either refused or held for approval');
    update.billOverAction = input.billOverAction;
  }
  if (input.requireVendorApproval !== undefined) update.requireVendorApproval = Boolean(input.requireVendorApproval);
  if (input.requiredVendorDocuments !== undefined) {
    const { VENDOR_DOC_KINDS } = await import('./models/vendorProfile.model');
    const kinds = Array.isArray(input.requiredVendorDocuments) ? [...new Set((input.requiredVendorDocuments as unknown[]).map(String))] : null;
    if (!kinds || kinds.some((k) => !(VENDOR_DOC_KINDS as readonly string[]).includes(k))) throw new ApiError(400, `Required vendor documents must be among: ${VENDOR_DOC_KINDS.join(', ')}`);
    update.requiredVendorDocuments = kinds;
  }
  if (input.budgetAction !== undefined) {
    if (input.budgetAction !== 'warn' && input.budgetAction !== 'block') throw new ApiError(400, 'An over-budget PO either gets a warning or is refused');
    update.budgetAction = input.budgetAction;
  }
  if (input.departmentBudgets !== undefined) {
    if (!Array.isArray(input.departmentBudgets)) throw new ApiError(400, 'departmentBudgets must be a list');
    const seen = new Set<string>();
    update.departmentBudgets = input.departmentBudgets.map((raw) => {
      const b = raw as Record<string, unknown>;
      const department = String(b.department ?? '').trim().slice(0, 120);
      const year = Number(b.year);
      const amount = Number(b.amount);
      const currency = String(b.currency ?? '').trim().toUpperCase();
      if (!department) throw new ApiError(400, 'Each department budget needs a department');
      if (!Number.isInteger(year) || year < 2000 || year > 2200) throw new ApiError(400, `${department}: give the budget year, like 2027`);
      if (!Number.isFinite(amount) || amount < 0) throw new ApiError(400, `${department}: the budget must be 0 or more`);
      if (!/^[A-Z]{3}$/.test(currency)) throw new ApiError(400, `${department}: give a 3-letter currency code`);
      const key = `${department.toLowerCase()}:${year}`;
      if (seen.has(key)) throw new ApiError(400, `${department} has two budgets for ${year}`);
      seen.add(key);
      return { department, year, amount: Math.round(amount * 100) / 100, currency };
    });
  }
  if (input.poTerms !== undefined) update.poTerms = String(input.poTerms ?? '').slice(0, 4000);

  const singleLimit = parseOptionalLimit(input.singleApproverLimit, 'singleApproverLimit');
  if (singleLimit !== undefined) update.singleApproverLimit = singleLimit;

  const maxOrder = parseOptionalLimit(input.maxOrderAmount, 'maxOrderAmount');
  if (maxOrder !== undefined) update.maxOrderAmount = maxOrder;

  if (input.secondApproverIds !== undefined) {
    if (!Array.isArray(input.secondApproverIds)) throw new ApiError(400, 'secondApproverIds must be an array');
    const unique = [...new Set(input.secondApproverIds.map((id) => String(parseObjectId(id, 'secondApproverId'))))];
    update.secondApproverIds = unique.map((id) => new mongoose.Types.ObjectId(id));
  }

  if (input.approverLimits !== undefined) {
    if (!Array.isArray(input.approverLimits)) throw new ApiError(400, 'approverLimits must be an array');
    update.approverLimits = input.approverLimits.map((raw) => {
      const rule = raw as Record<string, unknown>;
      const maxAmount = parseOptionalLimit(rule.maxAmount, 'approverLimits.maxAmount');
      if (maxAmount === null || maxAmount === undefined) throw new ApiError(400, 'Each approver limit requires a non-negative maxAmount');
      if (!rule.userId && !rule.roleId) throw new ApiError(400, 'Each approver limit requires userId or roleId');
      return {
        ...(rule.userId ? { userId: parseObjectId(rule.userId, 'approverLimits.userId') } : {}),
        ...(rule.roleId ? { roleId: parseObjectId(rule.roleId, 'approverLimits.roleId') } : {}),
        maxAmount,
      };
    });
  }

  const current = await getProcurementSettings(workspaceId);
  const nextSingle = singleLimit !== undefined ? singleLimit : current.singleApproverLimit;
  const nextMax = maxOrder !== undefined ? maxOrder : current.maxOrderAmount;
  if (nextSingle != null && nextMax != null && nextSingle > nextMax) {
    throw new ApiError(400, 'Single-approver limit cannot exceed maximum order amount');
  }

  await ProcurementSettings.findOneAndUpdate(
    { taskflowOrganizationId: orgOid },
    { $set: update, $setOnInsert: { taskflowOrganizationId: orgOid } },
    { upsert: true }
  );
  const controls = ['billMatchBasis', 'billTolerancePercent', 'billOverAction', 'requireVendorApproval', 'requiredVendorDocuments', 'budgetAction', 'departmentBudgets', 'poTerms'].filter((k) => update[k] !== undefined);
  if (controls.length) {
    logAudit({
      userId: actorUserId,
      action: 'procurement.settings.controls_updated',
      resourceType: 'procurement_settings',
      resourceId: String(orgOid),
      meta: Object.fromEntries(controls.map((k) => [k, update[k]])),
    });
  }
  if (update.poNumberPrefix !== undefined || update.poNumberPadding !== undefined) {
    logAudit({
      userId: actorUserId,
      action: 'procurement.settings.numbering_updated',
      resourceType: 'procurement_settings',
      resourceId: String(orgOid),
      meta: { poNumberPrefix: update.poNumberPrefix, poNumberPadding: update.poNumberPadding },
    });
  }
  return getProcurementSettings(workspaceId);
}

/** The next PO number from the workspace counter, under the prefix and digits set in procurement settings (AUT-196). */
export async function nextPoNumber(orgOid: mongoose.Types.ObjectId): Promise<string> {
  const doc = await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('poNumberPrefix poNumberPadding').lean();
  return nextWorkspaceNumber(orgOid, {
    model: PurchaseOrder,
    field: 'poNumber',
    kind: 'purchase_order',
    prefix: doc?.poNumberPrefix || 'PO-',
    padding: Number(doc?.poNumberPadding) || 4,
    label: 'PO',
  });
}

export async function listProcurementApprovers(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const members = await OrganizationMember.find({ organization: orgOid, status: 'active' })
    .populate('user', 'name email enabled')
    .lean();
  return members
    .map((m) => m.user as unknown as { _id?: unknown; name?: string; email?: string; enabled?: boolean } | null)
    .filter((u): u is { _id: unknown; name?: string; email?: string; enabled?: boolean } => Boolean(u?._id && u.enabled !== false))
    .map((u) => ({ _id: String(u._id), name: u.name ?? u.email ?? 'User', email: u.email ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Vendors (CRM accounts of type vendor) ────────────────────────────────────

export const listVendors = vendors.listVendors;
export const createVendor = vendors.createVendor;

// ── Purchase orders ──────────────────────────────────────────────────────────

/** A project of this workspace, or nothing; another workspace's project is refused (AUT-201). */
async function workspaceProject(orgOid: mongoose.Types.ObjectId, value: unknown): Promise<mongoose.Types.ObjectId | undefined> {
  const raw = value && typeof value === 'object' && '_id' in (value as object) ? (value as { _id: unknown })._id : value;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (!mongoose.isValidObjectId(String(raw))) throw new ApiError(400, 'Invalid project');
  const p = await Project.findOne({ _id: raw, taskflowOrganizationId: orgOid }).select('_id').lean();
  if (!p) throw new ApiError(400, 'Project was not found in this workspace');
  return p._id as mongoose.Types.ObjectId;
}

export async function listPurchaseOrders(
  workspaceId: string | null | undefined,
  query: { status?: string; vendorAccountId?: string; category?: string } = {}
): Promise<Array<Record<string, unknown>>> {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (query.status) filter.status = query.status;
  if (query.vendorAccountId) filter.vendorAccountId = query.vendorAccountId;
  if (query.category) filter.category = query.category;
  const pos = await PurchaseOrder.find(filter).populate(PO_POPULATE).sort({ createdAt: -1 }).lean();
  // What has been billed against each PO and what is left (AUT-198).
  const billing = await poBillingSummaries(toOrgOid(orgId), pos as never);
  // What is left of the project or department budget, for POs not yet approved (AUT-201).
  const budgets = await budgetsForPos(toOrgOid(orgId), pos.filter((p) => ['draft', 'pending_approval', 'approved'].includes(p.status)) as never);
  return pos.map((p) => ({ ...p, billing: billing.get(String(p._id)), budget: budgets.get(String(p._id)) }));
}

export async function createPurchaseOrder(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const initialStatus = String(input.status ?? 'draft');
  if (initialStatus !== 'draft' && initialStatus !== 'pending_approval') {
    throw new ApiError(400, 'New purchase orders can only start as draft or pending_approval');
  }
  const vendor = mongoose.isValidObjectId(String(input.vendorAccountId ?? '')) ? await CrmAccount.findOne({ _id: input.vendorAccountId, taskflowOrganizationId: orgOid }) : null;
  if (!vendor) throw new ApiError(404, 'Vendor not found');
  // Not to a deactivated vendor, or one still waiting for approval (AUT-200).
  await assertVendorUsable(orgOid, vendor._id, 'po');
  const currency = input.currency && String(input.currency).trim() ? String(input.currency).trim().toUpperCase() : ((await baseCurrencyFor(orgOid)) ?? 'USD');
  const lines = normalizeLines(input.lines, currency);
  const category = (await checkPickValue(orgId, PO_CATEGORY_LIST, input.category ?? 'hardware')) ?? 'hardware';
  await checkLineCategories(orgId, lines);
  await assertLineProvisions(orgId, category, lines);
  const taxRate = Number(input.taxRate ?? 0);
  const { subtotal, taxTotal, total } = poTotals(lines, taxRate, currency);
  if (initialStatus === 'pending_approval') {
    const settings = await getProcurementSettings(orgId);
    if (settings.maxOrderAmount != null && total > settings.maxOrderAmount) {
      throw new ApiError(400, `Purchase order total (${total}) exceeds the workspace limit (${settings.maxOrderAmount})`);
    }
  }
  const projectId = await workspaceProject(orgOid, input.projectId);
  const department = String(input.department ?? '').trim().slice(0, 120) || undefined;
  const typed = input.poNumber && String(input.poNumber).trim() ? String(input.poNumber).trim() : '';
  // A number typed by hand must be free; the unique index backs this up when two requests race.
  if (typed && (await PurchaseOrder.exists({ taskflowOrganizationId: orgOid, poNumber: typed }))) throw new ApiError(409, 'PO number already exists');
  const number = typed || (await nextPoNumber(orgOid));
  // Sent straight for approval: checked against its budget first (AUT-201).
  const budget = initialStatus === 'pending_approval' ? await enforcePoBudget(orgOid, { total, currency, projectId, department }) : null;
  try {
    const doc = await PurchaseOrder.create({
      taskflowOrganizationId: orgOid,
      poNumber: number,
      title: String(input.title ?? 'Purchase order').trim(),
      vendorAccountId: vendor._id,
      category,
      status: initialStatus,
      currency,
      lines,
      taxRate,
      subtotal,
      taxTotal,
      total,
      expectedDate: asDate(input.expectedDate),
      contractId: input.contractId || undefined,
      projectId,
      department,
      ...(budget?.over ? { budgetWarning: budget.message } : {}),
      ...(input.purchaseRequestId && mongoose.isValidObjectId(String(input.purchaseRequestId)) ? { purchaseRequestId: input.purchaseRequestId } : {}),
      requestedBy: userId,
      notes: input.notes,
      ...(initialStatus === 'pending_approval' ? { submittedAt: new Date() } : {}),
    });
    if (initialStatus === 'pending_approval' && userId && (await isApprovalChainEnabled(orgId, 'purchase_order'))) {
      try {
        await submitForApproval(orgId, 'purchase_order', String(doc._id), userId);
      } catch (err) {
        await PurchaseOrder.updateOne({ _id: doc._id }, { $set: { status: 'draft' } });
        throw err;
      }
    }
    return PurchaseOrder.findById(doc._id).populate(PO_POPULATE).lean();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'PO number already exists');
    throw err;
  }
}

export async function updatePurchaseOrder(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!po) throw new ApiError(404, 'Purchase order not found');
  if (po.status !== 'draft' && po.status !== 'pending_approval') {
    throw new ApiError(400, 'Only draft or pending-approval purchase orders can be edited');
  }
  if ('status' in input && input.status !== po.status) {
    throw new ApiError(400, 'Use the status transition endpoint to change purchase order status');
  }
  if ('vendorAccountId' in input && String(input.vendorAccountId) !== String(po.vendorAccountId)) {
    const v = mongoose.isValidObjectId(String(input.vendorAccountId ?? '')) ? await CrmAccount.exists({ _id: input.vendorAccountId, taskflowOrganizationId: toOrgOid(orgId) }) : null;
    if (!v) throw new ApiError(404, 'Vendor not found');
    await assertVendorUsable(toOrgOid(orgId), input.vendorAccountId, 'po');
  }
  if ('category' in input) input = { ...input, category: await checkPickValue(orgId, PO_CATEGORY_LIST, input.category, po.category) };
  const fields = ['title', 'category', 'currency', 'notes', 'vendorAccountId', 'contractId'] as const;
  for (const key of fields) if (key in input) (po as unknown as Record<string, unknown>)[key] = input[key] === '' ? undefined : input[key];
  if ('projectId' in input) po.projectId = await workspaceProject(toOrgOid(orgId), input.projectId);
  if ('department' in input) po.department = String(input.department ?? '').trim().slice(0, 120) || undefined;
  if ('lines' in input || 'taxRate' in input || 'currency' in input) {
    // A change of currency works the amounts out again in its decimal places (AUT-359).
    const lines = 'lines' in input ? normalizeLines(input.lines, po.currency) : po.lines.map((l) => Object.assign(l, { amount: roundMoney(l.quantity * l.unitPrice, po.currency) }));
    if ('lines' in input) await checkLineCategories(orgId, lines, po.lines);
    const taxRate = 'taxRate' in input ? Number(input.taxRate) : poTaxRate(po);
    po.lines = lines;
    const t = poTotals(lines, taxRate, po.currency);
    po.taxRate = taxRate;
    po.subtotal = t.subtotal;
    po.taxTotal = t.taxTotal;
    po.total = t.total;
    if (po.status === 'pending_approval') {
      // Clear partial approval when the order amount/lines change so the revised total is re-reviewed.
      po.firstApprovedBy = undefined;
      po.firstApprovedAt = undefined;
    }
  }
  if ('expectedDate' in input) po.expectedDate = asDate(input.expectedDate);
  await assertLineProvisions(orgId, po.category, po.lines);
  await po.save();
  return PurchaseOrder.findById(po._id).populate(PO_POPULATE).lean();
}

export type ReceiptLineInput = { lineIndex?: unknown; receivedQty?: unknown; rejectedQty?: unknown; rejectReason?: unknown };

const qtyOf = (raw: unknown, field: string) => {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${field} must be a number of 0 or more`);
  return Math.round(n * 10000) / 10000;
};

/**
 * Make sure Assets holds what was accepted on each line (AUT-199, AUT-203): one asset per accepted unit of an asset
 * line, and seats on one licence per licence line; nothing for services or lines set to make nothing. It works out
 * what is still missing rather than adding what one delivery brought, so running it again after a failure part-way
 * finishes the job without making anything twice.
 */
async function provisionPurchaseOrder(
  poId: mongoose.Types.ObjectId,
  orgOid: mongoose.Types.ObjectId,
  date: Date,
  onlyLines?: number[]
): Promise<{ assetsCreated: number; licensesCreated: number }> {
  const po = await PurchaseOrder.findOne({ _id: poId, taskflowOrganizationId: orgOid });
  if (!po) throw new ApiError(404, 'Purchase order not found');
  let assetsCreated = 0;
  let licensesCreated = 0;
  const creates = await poCreates(orgOid, po.category);
  for (let lineIndex = 0; lineIndex < po.lines.length; lineIndex++) {
    if (onlyLines && !onlyLines.includes(lineIndex)) continue;
    const line = po.lines[lineIndex];
    // Lines received before receipts existed (AUT-199) were provisioned the old way and are left alone.
    if (line.receivedQty == null) continue;
    const kind = lineProvision(creates, line);
    const target = Math.max(0, Math.round(Number(line.receivedQty ?? 0)));
    if (kind === 'asset') {
      const existing = await Asset.countDocuments({ taskflowOrganizationId: orgOid, purchaseOrderId: po._id, purchaseOrderLine: lineIndex });
      for (let n = existing + 1; n <= target; n++) {
        const made = await Asset.create({
          taskflowOrganizationId: orgOid,
          assetTag: await nextAssetTag(orgOid),
          name: line.quantity > 1 ? `${line.description} #${n}` : line.description,
          category: assetCategoryFor(line),
          status: 'in_stock',
          vendorAccountId: po.vendorAccountId,
          purchaseOrderId: po._id,
          purchaseOrderLine: lineIndex,
          projectId: po.projectId,
          purchaseCost: Number(line.unitPrice ?? 0),
          currency: po.currency,
          purchaseDate: date,
          notes: `Provisioned from ${po.poNumber}`,
          history: [{ action: 'created', status: 'in_stock', at: new Date(), note: `Received on ${po.poNumber}` }],
        });
        // Capitalised on the receipt day when a class is the default for its category (AUT-212).
        await import('../assets/depreciation/depreciation.service').then((m) => m.capitaliseOnReceipt(orgOid, made));
        assetsCreated += 1;
      }
      if (line.provisionedQty !== Math.max(existing, target)) {
        await PurchaseOrder.updateOne({ _id: po._id }, { $set: { [`lines.${lineIndex}.provisionedQty`]: Math.max(existing, target) } });
      }
    } else if (kind === 'license') {
      const done = Number(line.provisionedQty ?? 0);
      const missing = Math.max(0, target - done);
      if (!missing) continue;
      const existing = await AssetLicense.findOneAndUpdate(
        { taskflowOrganizationId: orgOid, purchaseOrderId: po._id, purchaseOrderLine: lineIndex },
        { $inc: { seatsTotal: missing } },
        { new: true }
      );
      if (!existing) {
        await AssetLicense.create({
          taskflowOrganizationId: orgOid,
          name: line.description,
          vendorAccountId: po.vendorAccountId,
          status: 'active',
          seatsTotal: missing,
          seatCost: Number(line.unitPrice ?? 0),
          currency: po.currency,
          purchaseOrderId: po._id,
          purchaseOrderLine: lineIndex,
          notes: `Provisioned from ${po.poNumber}`,
        });
        licensesCreated += 1;
      }
      await PurchaseOrder.updateOne({ _id: po._id }, { $set: { [`lines.${lineIndex}.provisionedQty`]: target } });
    }
  }
  return { assetsCreated, licensesCreated };
}

/** Finish making the assets and seats of a PO whose last receipt stopped part-way (AUT-203). */
export async function retryProvisioning(id: string, workspaceId: string | null | undefined, userId?: string): Promise<Record<string, unknown>> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('receipts poNumber status').lean();
  if (!po) throw new ApiError(404, 'Purchase order not found');
  const last = po.receipts?.[po.receipts.length - 1];
  const provisioned = await provisionPurchaseOrder(po._id, orgOid, last?.date ?? new Date());
  await PurchaseOrder.updateOne(
    { _id: po._id },
    { $unset: { provisionError: 1 }, ...(po.status === 'received' ? { $set: { provisionedAt: new Date() } } : {}) }
  );
  logAudit({ userId, action: 'procurement.po.provisioned', resourceType: 'purchase_order', resourceId: String(po._id), meta: { poNumber: po.poNumber, ...provisioned } });
  const result = (await PurchaseOrder.findById(po._id).populate(PO_POPULATE).lean()) as Record<string, unknown> | null;
  return { ...result, provisioned };
}

/**
 * Record a delivery against an ordered PO (AUT-199): per line, the quantity accepted and the quantity turned away with
 * a reason, the delivery date and the delivery note number. Accepted quantities can't go past what was ordered. The
 * PO becomes partly received, or received once every line is in; assets and licences are made for what was accepted.
 * Without lines, everything still outstanding is received.
 */
export async function receivePurchaseOrder(
  id: string,
  workspaceId: string | null | undefined,
  input: { date?: unknown; deliveryNote?: unknown; lines?: unknown },
  userId?: string
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!po) throw new ApiError(404, 'Purchase order not found');
  if (po.status !== 'ordered' && po.status !== 'partially_received') {
    throw new ApiError(400, po.status === 'received' ? `${po.poNumber} is already fully received` : 'Mark the purchase order as ordered before receiving goods');
  }
  const date = input.date === undefined || input.date === null || input.date === '' ? new Date() : asDate(input.date);
  if (!date) throw new ApiError(400, 'Invalid delivery date');
  if (date.getTime() > Date.now() + 86_400_000) throw new ApiError(400, 'The delivery date cannot be in the future');
  const deliveryNote = String(input.deliveryNote ?? '').trim();
  if (deliveryNote.length > 60) throw new ApiError(400, 'Delivery note number is at most 60 characters');

  const creates = await poCreates(orgOid, po.category);
  const outstanding = (i: number) => Math.max(0, Number(po.lines[i].quantity ?? 0) - lineReceivedQty(po, po.lines[i]));
  let rows: Array<{ lineIndex: number; receivedQty: number; rejectedQty: number; rejectReason?: string }>;
  if (input.lines === undefined || input.lines === null) {
    rows = po.lines.map((_, i) => ({ lineIndex: i, receivedQty: outstanding(i), rejectedQty: 0 })).filter((r) => r.receivedQty > 0);
  } else {
    if (!Array.isArray(input.lines)) throw new ApiError(400, 'lines must be a list');
    const seen = new Set<number>();
    rows = (input.lines as ReceiptLineInput[]).map((raw) => {
      const lineIndex = Number(raw.lineIndex);
      if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex >= po.lines.length) throw new ApiError(400, 'Unknown purchase order line');
      if (seen.has(lineIndex)) throw new ApiError(400, 'Each line can appear once in a receipt');
      seen.add(lineIndex);
      const line = po.lines[lineIndex];
      const receivedQty = qtyOf(raw.receivedQty, 'Received quantity');
      const rejectedQty = qtyOf(raw.rejectedQty, 'Rejected quantity');
      const rejectReason = String(raw.rejectReason ?? '').trim().slice(0, 300);
      if (receivedQty > outstanding(lineIndex) + 1e-9) {
        throw new ApiError(400, `${line.description}: only ${outstanding(lineIndex)} still to receive, not ${receivedQty}`);
      }
      if (rejectedQty > Number(line.quantity ?? 0)) throw new ApiError(400, `${line.description}: more rejected than ordered`);
      if (rejectedQty > 0 && !rejectReason) throw new ApiError(400, `${line.description}: give a reason for the rejected items`);
      const kind = lineProvision(creates, line);
      if (kind === 'asset' && !Number.isInteger(receivedQty)) throw new ApiError(400, `${line.description}: assets are received in whole units`);
      return { lineIndex, receivedQty, rejectedQty, ...(rejectReason ? { rejectReason } : {}) };
    });
    rows = rows.filter((r) => r.receivedQty > 0 || r.rejectedQty > 0);
  }
  if (!rows.length) throw new ApiError(400, 'Enter a received or rejected quantity for at least one line');

  for (const r of rows) {
    const line = po.lines[r.lineIndex];
    // A licence line received before AUT-203 already has seats for what came in so far.
    if (line.provisionedQty == null && line.receivedQty != null && lineProvision(creates, line) === 'license') line.provisionedQty = Math.round(line.receivedQty);
    line.receivedQty = Math.round((lineReceivedQty(po, line) + r.receivedQty) * 10000) / 10000;
    line.rejectedQty = Math.round(((line.rejectedQty ?? 0) + r.rejectedQty) * 10000) / 10000;
  }
  po.markModified('lines');
  const complete = po.lines.every((l) => lineReceivedQty(po, l) >= Number(l.quantity ?? 0) - 1e-9);
  po.status = complete ? 'received' : 'partially_received';
  if (complete) po.receivedDate = date;
  po.receipts.push({ date, ...(deliveryNote ? { deliveryNote } : {}), lines: rows, ...(userId ? { receivedBy: userId } : {}), assetsCreated: 0, licensesCreated: 0 } as never);
  // Two receipts at the same moment: the second one's save fails on the version and is refused.
  po.increment();
  try {
    await po.save();
  } catch (err) {
    if ((err as { name?: string }).name === 'VersionError') throw new ApiError(409, `${po.poNumber} was changed at the same moment. Reload it and record the delivery again`);
    throw err;
  }
  // The delivery is saved; assets are made from what each line still lacks, so a failure here can be finished later
  // with Retry and never leaves a half-made receipt that makes duplicates when tried again (AUT-203).
  let provisioned = { assetsCreated: 0, licensesCreated: 0 };
  let provisionError: string | undefined;
  try {
    provisioned = await provisionPurchaseOrder(po._id, orgOid, date, rows.map((r) => r.lineIndex));
  } catch (err) {
    provisionError = err instanceof ApiError ? err.message : 'Some assets could not be made';
    console.error('[procurement] provisioning after receipt failed', err);
  }
  const receiptId = po.receipts[po.receipts.length - 1]._id;
  await PurchaseOrder.updateOne(
    { _id: po._id, 'receipts._id': receiptId },
    {
      $set: {
        'receipts.$.assetsCreated': provisioned.assetsCreated,
        'receipts.$.licensesCreated': provisioned.licensesCreated,
        ...(complete && !provisionError ? { provisionedAt: new Date() } : {}),
        ...(provisionError ? { provisionError } : {}),
      },
      ...(provisionError ? {} : { $unset: { provisionError: 1 } }),
    }
  );
  logAudit({
    userId,
    action: 'procurement.po.received',
    resourceType: 'purchase_order',
    resourceId: String(po._id),
    meta: { poNumber: po.poNumber, date: date.toISOString().slice(0, 10), deliveryNote: deliveryNote || undefined, lines: rows, complete },
  });
  const result = await PurchaseOrder.findById(po._id).populate(PO_POPULATE).lean();
  return { ...result, provisioned, provisionError, awaitingSecondApproval: false } as typeof result & { provisioned: typeof provisioned; provisionError?: string; awaitingSecondApproval: boolean };
}

export async function transitionPurchaseOrder(
  id: string,
  workspaceId: string | null | undefined,
  status: string,
  userId?: string,
  actor?: Omit<PoTransitionActor, 'userId'>,
  opts: { reason?: unknown } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!po) throw new ApiError(404, 'Purchase order not found');

  const nextStatus = assertValidPoTransition(po.status, status);
  assertTransitionPermission(po.status, nextStatus, actor?.permissions);
  // Receiving goes through receipts (AUT-199): "received" takes in everything still outstanding today.
  if (nextStatus === 'partially_received') throw new ApiError(400, 'Record a receipt with the quantities delivered to receive part of a purchase order');
  if (nextStatus === 'received') return receivePurchaseOrder(id, workspaceId, {}, userId);
  // A vendor deactivated or sent back for approval since the PO was raised holds it up (AUT-200).
  if (nextStatus === 'pending_approval' || nextStatus === 'approved' || nextStatus === 'ordered') await assertVendorUsable(orgOid, po.vendorAccountId, 'po');
  // Over the project or department budget: refused, or allowed with the warning kept on the PO (AUT-201).
  if (nextStatus === 'pending_approval' || nextStatus === 'approved') {
    const budget = await enforcePoBudget(orgOid, po);
    po.budgetWarning = budget.over ? budget.message : undefined;
    await PurchaseOrder.updateOne({ _id: po._id }, budget.over ? { $set: { budgetWarning: budget.message } } : { $unset: { budgetWarning: 1 } });
  }

  // Cancelling (AUT-197): an approved or ordered PO needs a reason, and nothing bought or billed against it may be left
  // pointing at a cancelled order.
  const reason = String(opts.reason ?? '').trim().slice(0, 500);
  const previousStatus = po.status;
  if (nextStatus === 'cancelled') {
    if ((po.status === 'approved' || po.status === 'ordered' || po.status === 'partially_received') && !reason) {
      throw new ApiError(400, 'Give a reason for cancelling an approved or ordered purchase order');
    }
    await assertNothingBuiltOnPo(orgOid, po._id, 'cancelled');
  }

  let awaitingSecondApproval = false;

  // With an approval chain turned on (Approvals → chains), the chain decides instead of the limits below.
  if (po.status === 'pending_approval' || nextStatus === 'pending_approval') {
    if (await isApprovalChainEnabled(orgId, 'purchase_order')) {
      if (!userId) throw new ApiError(401, 'Authentication required');
      const chainActor = { userId, permissions: actor?.permissions };
      const rejectsAsApprover = nextStatus === 'cancelled' && (await canDecideRecord(orgId, 'purchase_order', id, userId));
      if (nextStatus === 'approved' || rejectsAsApprover) {
        const r = await decideForRecord(orgId, 'purchase_order', id, chainActor, nextStatus === 'approved' ? 'approve' : 'reject', reason || undefined);
        if (nextStatus === 'cancelled' && reason) {
          await PurchaseOrder.updateOne({ _id: po._id, status: 'cancelled' }, { $set: { cancelReason: reason } });
        }
        const result = await PurchaseOrder.findById(po._id).populate(PO_POPULATE).lean();
        return {
          ...result,
          provisioned: { assetsCreated: 0, licensesCreated: 0 },
          awaitingSecondApproval: r.outcome === 'pending',
          approvalRequestId: String(r.request._id),
        } as typeof result & { provisioned: { assetsCreated: number; licensesCreated: number }; awaitingSecondApproval: boolean };
      }
      if (nextStatus === 'pending_approval') {
        const settings = await getProcurementSettings(orgId);
        if (settings.maxOrderAmount != null && po.total > settings.maxOrderAmount) {
          throw new ApiError(400, `Purchase order total (${po.total}) exceeds the workspace limit (${settings.maxOrderAmount})`);
        }
        await submitForApproval(orgId, 'purchase_order', id, userId);
      } else {
        await cancelForRecord(orgId, 'purchase_order', id, userId, `Purchase order moved to ${nextStatus}`);
      }
    }
  }

  if (nextStatus === 'pending_approval') {
    const settings = await getProcurementSettings(orgId);
    if (settings.maxOrderAmount != null && po.total > settings.maxOrderAmount) {
      throw new ApiError(400, `Purchase order total (${po.total}) exceeds the workspace limit (${settings.maxOrderAmount})`);
    }
    po.status = 'pending_approval';
    if (!po.submittedAt) po.submittedAt = new Date();
  } else if (nextStatus === 'approved') {
    const settings = await getProcurementSettings(orgId);
    const outcome = evaluatePoApproval({
      total: po.total,
      requestedBy: po.requestedBy ? String(po.requestedBy) : null,
      firstApprovedBy: po.firstApprovedBy ? String(po.firstApprovedBy) : null,
      userId,
      roleId: actor?.roleId,
      settings,
    });
    if (outcome === 'first_stage') {
      po.firstApprovedBy = userId as never;
      po.firstApprovedAt = new Date();
      awaitingSecondApproval = true;
    } else {
      po.status = 'approved';
      po.approvedBy = userId as never;
      po.approvedAt = new Date();
    }
  } else if (nextStatus === 'draft' || nextStatus === 'cancelled') {
    po.status = nextStatus;
    po.firstApprovedBy = undefined;
    po.firstApprovedAt = undefined;
    if (nextStatus === 'draft') {
      po.approvedBy = undefined;
      po.approvedAt = undefined;
    } else {
      po.cancelledAt = new Date();
      if (userId) po.cancelledBy = userId as never;
      if (reason) po.cancelReason = reason;
    }
  } else {
    po.status = nextStatus;
  }

  if (po.status === 'ordered' && !po.orderedDate) po.orderedDate = new Date();

  const provisioned = { assetsCreated: 0, licensesCreated: 0 };
  await po.save();
  if (nextStatus === 'cancelled') {
    logAudit({
      userId,
      action: 'procurement.po.cancelled',
      resourceType: 'purchase_order',
      resourceId: String(po._id),
      meta: { poNumber: po.poNumber, from: previousStatus, total: po.total, currency: po.currency, reason: reason || undefined },
    });
  }
  const result = await PurchaseOrder.findById(po._id).populate(PO_POPULATE).lean();
  return {
    ...result,
    provisioned,
    awaitingSecondApproval,
  } as typeof result & { provisioned: typeof provisioned; awaitingSecondApproval: boolean };
}

/** Approval chain finished (called by the approval engine). Rejected orders are cancelled, as before. */
export async function applyPoChainOutcome(orgId: string, id: string, outcome: 'approved' | 'rejected', userId: string) {
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId), status: 'pending_approval' });
  if (!po) return;
  po.firstApprovedBy = undefined;
  po.firstApprovedAt = undefined;
  if (outcome === 'approved') {
    po.status = 'approved';
    po.approvedBy = userId as never;
    po.approvedAt = new Date();
  } else {
    po.status = 'cancelled';
    po.cancelledAt = new Date();
    po.cancelledBy = userId as never;
  }
  await po.save();
}

/** Bills, assets and licences that point at a PO (AUT-197). */
async function recordsBuiltOnPo(orgOid: mongoose.Types.ObjectId, poId: unknown) {
  const [bills, assets, licences] = await Promise.all([
    VendorBill.countDocuments({ taskflowOrganizationId: orgOid, purchaseOrderId: poId, status: { $ne: 'void' } }),
    Asset.countDocuments({ taskflowOrganizationId: orgOid, purchaseOrderId: poId }),
    AssetLicense.countDocuments({ taskflowOrganizationId: orgOid, purchaseOrderId: poId }),
  ]);
  return { bills, assets, licences };
}

async function assertNothingBuiltOnPo(orgOid: mongoose.Types.ObjectId, poId: unknown, verb: 'cancelled' | 'deleted') {
  const { bills, assets, licences } = await recordsBuiltOnPo(orgOid, poId);
  const parts = [
    bills ? `${bills} vendor bill${bills === 1 ? '' : 's'}` : '',
    assets ? `${assets} asset${assets === 1 ? '' : 's'}` : '',
    licences ? `${licences} licence${licences === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  if (parts.length) {
    throw new ApiError(409, `This purchase order can't be ${verb}: ${parts.join(', ')} still point to it. Void the bills or return the items first`);
  }
}

/** Only a draft that was never sent for approval and has nothing built on it can be deleted (AUT-197). */
export function poCanBeDeleted(po: { status: string; submittedAt?: Date | null; approvedAt?: Date | null; firstApprovedAt?: Date | null; orderedDate?: Date | null; receivedDate?: Date | null }): boolean {
  return po.status === 'draft' && !po.submittedAt && !po.approvedAt && !po.firstApprovedAt && !po.orderedDate && !po.receivedDate;
}

export async function deletePurchaseOrder(id: string, workspaceId: string | null | undefined, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!po) throw new ApiError(404, 'Purchase order not found');
  const everSubmitted = !poCanBeDeleted(po) || (await ApprovalRequest.exists({ taskflowOrganizationId: orgOid, recordType: 'purchase_order', recordId: po._id }));
  if (everSubmitted) {
    throw new ApiError(400, 'Only a draft that was never sent for approval can be deleted. Cancel this purchase order with a reason instead');
  }
  await assertNothingBuiltOnPo(orgOid, po._id, 'deleted');
  const deleted = await PurchaseOrder.findOneAndDelete({ _id: po._id, taskflowOrganizationId: orgOid, status: 'draft', submittedAt: { $exists: false } });
  if (!deleted) throw new ApiError(409, 'This purchase order changed while it was being deleted. Reload and try again');
  logAudit({
    userId,
    action: 'procurement.po.deleted',
    resourceType: 'purchase_order',
    resourceId: String(po._id),
    meta: { poNumber: po.poNumber, title: po.title, total: po.total, currency: po.currency },
  });
  return { deleted: true };
}

// ── Dashboard ────────────────────────────────────────────────────────────────

export async function getProcurementDashboard(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const [pos, vendors] = await Promise.all([
    PurchaseOrder.find({ taskflowOrganizationId: orgOid }).populate('vendorAccountId', 'name').sort({ createdAt: -1 }).lean(),
    CrmAccount.find({ taskflowOrganizationId: orgOid, type: 'vendor' }).lean(),
  ]);

  const open = pos.filter((p) => !['received', 'cancelled'].includes(p.status));
  const committedSpend = Math.round(open.reduce((s, p) => s + (p.total ?? 0), 0) * 100) / 100;
  const totalSpend = Math.round(pos.filter((p) => p.status !== 'cancelled').reduce((s, p) => s + (p.total ?? 0), 0) * 100) / 100;

  const byStatus = ['draft', 'pending_approval', 'approved', 'ordered', 'partially_received', 'received', 'cancelled'].map((s) => ({
    name: s.replace('_', ' '),
    value: pos.filter((p) => p.status === s).length,
  }));

  const categoryNames = await pickListLabels(orgOid, PO_CATEGORY_LIST);
  const byCategory = [...new Set([...Object.keys(categoryNames), ...pos.map((p) => p.category)])].map((c) => ({
    name: categoryNames[c] ?? c,
    value: Math.round(pos.filter((p) => p.category === c && p.status !== 'cancelled').reduce((s, p) => s + (p.total ?? 0), 0) * 100) / 100,
  })).filter((r) => r.value > 0);

  const spendByVendor = Object.values(
    pos.filter((p) => p.status !== 'cancelled').reduce<Record<string, { name: string; value: number }>>((acc, p) => {
      const v = p.vendorAccountId as unknown as { _id?: unknown; name?: string } | null;
      const key = v?._id ? String(v._id) : 'unknown';
      const name = v?.name || 'Unknown';
      if (!acc[key]) acc[key] = { name, value: 0 };
      acc[key].value = Math.round((acc[key].value + (p.total ?? 0)) * 100) / 100;
      return acc;
    }, {})
  )
    .sort((a, b) => b.value - a.value)
    .slice(0, 8);

  const pendingApproval = pos
    .filter((p) => p.status === 'pending_approval')
    .slice(0, 10)
    .map((p) => ({
      _id: String(p._id),
      poNumber: p.poNumber,
      title: p.title,
      vendor: (p.vendorAccountId as unknown as { name?: string })?.name,
      total: p.total,
      currency: p.currency,
      awaitingSecondApproval: Boolean(p.firstApprovedBy),
    }));

  return {
    counts: {
      totalPos: pos.length,
      open: open.length,
      pendingApproval: pos.filter((p) => p.status === 'pending_approval').length,
      vendors: vendors.length,
      received: pos.filter((p) => p.status === 'received').length,
    },
    committedSpend,
    totalSpend,
    byStatus,
    byCategory,
    spendByVendor,
    pendingApprovalList: pendingApproval,
  };
}
