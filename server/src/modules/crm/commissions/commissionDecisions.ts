/**
 * Approving, paying and voiding commission (AUT-96). Approved commission is paid through payroll, so:
 * - Whoever earns it never approves, pays or voids it, or changes its amount.
 * - It moves only pending → approved or void, and approved → paid or void.
 * - With a commission approval chain on, pending entries are decided by the chain; otherwise by anyone with
 *   `commission.approve`. Paying, and voiding an approved entry, always need that permission.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { guardSoon } from '../../guard/guard.realtime';
import { logAudit } from '../../auditLogs/logAudit';
import { cancelForRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../../approvals/approvals.service';
import { HrmsPayrollRun } from '../../hrms/models/hrmsPayroll.model';
import { CommissionEntry } from './commissions';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.COMMISSION;
export const COMMISSION_STATUSES = ['pending', 'approved', 'paid', 'void'] as const;
export type CommissionStatus = (typeof COMMISSION_STATUSES)[number];
const MOVES: Record<CommissionStatus, CommissionStatus[]> = { pending: ['approved', 'void'], approved: ['paid', 'void'], paid: [], void: [] };

type Actor = { userId: string; permissions?: string[] };

async function load(orgId: string, id: string) {
  const entry = mongoose.isValidObjectId(id) ? await CommissionEntry.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean() : null;
  if (!entry) throw new ApiError(404, 'Entry not found');
  return entry;
}
type Entry = Awaited<ReturnType<typeof load>>;

function assertNotEarner(entry: Entry, userId: string) {
  if (String(entry.userId) === userId) throw new ApiError(403, 'You cannot approve, pay, void or change your own commission');
}

/** A finalized or paid payroll run has already committed to paying it. */
async function assertNotInPayroll(entry: Entry) {
  if (!entry.payrollRunId) return;
  const run = await HrmsPayrollRun.findById(entry.payrollRunId).select('status period').lean();
  if (run && run.status !== 'draft') throw new ApiError(409, `This commission is in the ${run.period} payroll, which is ${run.status}`);
}

/** Only if nothing moved since it was read: two people deciding, or a payroll run picking it up. */
async function save(entry: Entry, set: Record<string, unknown>) {
  const doc = await CommissionEntry.findOneAndUpdate(
    { _id: entry._id, status: entry.status, amount: entry.amount, payrollRunId: entry.payrollRunId ?? null },
    // A draft payroll run that holds it lets go, and picks it up again (or not) when recalculated.
    { $set: { ...set, payrollRunId: null } },
    { new: true, runValidators: true }
  ).lean();
  if (!doc) throw new ApiError(409, 'This commission has just changed; reload and try again');
  return doc;
}

/** Write a decision. Used directly by the approval engine. */
export async function applyCommissionDecision(orgId: string, id: string, status: CommissionStatus, userId: string, note?: string) {
  const entry = await load(orgId, id);
  assertNotEarner(entry, userId);
  if (!MOVES[entry.status as CommissionStatus].includes(status)) throw new ApiError(409, `This commission is ${entry.status} and can't be set to ${status}`);
  await assertNotInPayroll(entry);
  const doc = await save(entry, { status, decidedBy: userId, decidedAt: new Date(), ...(status === 'paid' ? { paidAt: new Date() } : {}), ...(note ? { note: note.slice(0, 1000) } : {}) });
  logAudit({ userId, action: `crm.commission.${status}`, resourceType: 'commission', resourceId: id, meta: { from: entry.status, amount: entry.amount, currency: entry.currency, earner: String(entry.userId) } });
  guardSoon(entry.taskflowOrganizationId, 'commission_reopened_deal');
  return doc;
}

async function decide(orgId: string, id: string, rawStatus: unknown, actor: Actor, note?: string) {
  if (!COMMISSION_STATUSES.includes(rawStatus as CommissionStatus)) throw new ApiError(400, `Status must be one of: ${COMMISSION_STATUSES.join(', ')}`);
  const status = rawStatus as CommissionStatus;
  const entry = await load(orgId, id);
  assertNotEarner(entry, actor.userId);
  if (!MOVES[entry.status as CommissionStatus].includes(status)) throw new ApiError(409, `This commission is ${entry.status} and can't be set to ${status}`);
  if (entry.status === 'pending' && (await isApprovalChainEnabled(orgId, 'commission'))) {
    await decideForRecord(orgId, 'commission', id, actor, status === 'approved' ? 'approve' : 'reject', note);
    return load(orgId, id);
  }
  if (!userHasPermission(actor.permissions ?? [], C.APPROVE)) throw new ApiError(403, 'Approving, paying or voiding commission needs the approve commission permission');
  const doc = await applyCommissionDecision(orgId, id, status, actor.userId, note);
  // Left over from a chain that has since been turned off.
  await cancelForRecord(orgId, 'commission', id, actor.userId, `Commission set to ${status}`);
  return doc;
}

async function changeAmount(orgId: string, id: string, rawAmount: unknown, actor: Actor) {
  const amount = Number(rawAmount);
  if (rawAmount === null || rawAmount === '' || !Number.isFinite(amount) || amount < 0) throw new ApiError(400, 'Amount must be zero or more');
  const entry = await load(orgId, id);
  assertNotEarner(entry, actor.userId);
  if (entry.status !== 'pending' && entry.status !== 'approved') throw new ApiError(409, `This commission is ${entry.status}, so its amount can no longer change`);
  await assertNotInPayroll(entry);
  const chain = await isApprovalChainEnabled(orgId, 'commission');
  // What was approved is this amount: another one needs approving again, unless this person is who approves.
  const again = entry.status === 'approved' && (chain || !userHasPermission(actor.permissions ?? [], C.APPROVE));
  const doc = await save(entry, { amount: Math.round(amount * 100) / 100, ...(again ? { status: 'pending', decidedBy: null, decidedAt: null } : {}) });
  logAudit({ userId: actor.userId, action: 'crm.commission.amount', resourceType: 'commission', resourceId: id, meta: { from: entry.amount, to: doc.amount, currency: entry.currency, earner: String(entry.userId), needsApproval: doc.status === 'pending' } });
  if (chain) await submitCommission(orgId, id);
  return doc;
}

/** PATCH /entries/:id: a decision, a new amount, or a note. */
export async function updateCommissionEntry(workspaceId: string | null | undefined, id: string, input: { status?: unknown; amount?: unknown; note?: unknown }, actor: Actor) {
  const orgId = requireWorkspaceId(workspaceId);
  const note = typeof input.note === 'string' ? input.note.slice(0, 1000) : undefined;
  if (input.status !== undefined && input.amount !== undefined) throw new ApiError(400, 'Change the amount and the status separately');
  if (input.status !== undefined) return decide(orgId, id, input.status, actor, note);
  if (input.amount !== undefined) {
    if (!userHasPermission(actor.permissions ?? [], C.MANAGE)) throw new ApiError(403, 'Changing an amount needs the manage commission permission');
    const doc = await changeAmount(orgId, id, input.amount, actor);
    if (note === undefined) return doc;
  }
  await load(orgId, id);
  return (await CommissionEntry.findByIdAndUpdate(id, { $set: note === undefined ? {} : { note } }, { new: true }).lean())!;
}

/**
 * Send a pending entry through the chain, when there is one. Deals are won whether or not an approver can be
 * found, so a failure is logged and the entry stays pending; "Recalculate" tries again.
 */
export async function submitCommission(orgId: string, id: string): Promise<void> {
  try {
    if (!(await isApprovalChainEnabled(orgId, 'commission'))) return;
    const entry = await load(orgId, id);
    if (entry.status === 'pending') await submitForApproval(orgId, 'commission', id, String(entry.userId));
  } catch (err) {
    console.error(`[commission] entry ${id} could not be sent for approval:`, err instanceof Error ? err.message : err);
  }
}

/** Pending entries from before the chain was turned on. Those already waiting are left as they are. */
export async function submitPendingCommissions(orgId: string): Promise<void> {
  if (!(await isApprovalChainEnabled(orgId, 'commission'))) return;
  for (const id of await CommissionEntry.find({ taskflowOrganizationId: toOrgOid(orgId), status: 'pending' }).distinct('_id')) await submitCommission(orgId, String(id));
}
