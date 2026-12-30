/**
 * Customer portal "My agreements" (AUT-141): the contracts of the signed-in customer user's own organisation,
 * for people their admin gave `contracts:view`. Each shows its status, term, renewal date and notice deadline,
 * the SLA targets, retainer hours included, used and left this period (the AUT-134 calculation) with the last
 * few periods, the signed agreement and its certificate, and the invoices with what is paid.
 *
 * Drafts are never shown, and neither are internal fields (notes, amendments, renewal deals, billing rows,
 * signers' audit trail). A customer with `contracts:request` can ask for a renewal or a change: it becomes a
 * CRM task for the account manager, who is also notified.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmContract, type ICrmContract } from '../models/crmContract.model';
import { hoursUsedFor, currentPeriod } from './contractHours';
import { keyDatesOf } from './contractRenewalDates';
import { isSigned } from './contractSignedRule';
import { portalObligationsAndSla } from './contractObligations.service';

type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };
export type AgreementCustomer = { id: string; orgId: string; name?: string; email?: string; ip?: string };

const USAGE_PERIODS = 6;
const SHOWN_STATUSES = ['active', 'expired', 'cancelled'];
const REQUEST_TYPES = ['renewal', 'change'] as const;
type RequestType = (typeof REQUEST_TYPES)[number];
/** One request of each kind per customer user and contract in this window, so the account manager isn't flooded. */
const REQUEST_WINDOW_MS = 10 * 60 * 1000;

function orgFilter(cu: AgreementCustomer) {
  if (!mongoose.isValidObjectId(cu.orgId)) throw new ApiError(403, 'Forbidden');
  return { customerOrgId: new mongoose.Types.ObjectId(cu.orgId), status: { $in: SHOWN_STATUSES } };
}

function tracksHours(c: Contract): boolean {
  return c.kind === 'retainer' || c.kind === 'amc' || Number(c.hoursIncluded) > 0;
}

async function hoursOf(c: Contract, withHistory: boolean) {
  if (!tracksHours(c)) return null;
  const now = await hoursUsedFor(c);
  const out = {
    included: c.hoursIncluded ?? 0,
    used: now.hoursUsed,
    remaining: now.hoursRemaining,
    percentUsed: now.percentUsed,
    periodStart: now.periodStart,
    periodEnd: now.periodEnd,
    history: [] as Array<{ periodStart: Date; periodEnd: Date | null; used: number }>,
  };
  if (!withHistory) return out;
  // The current period and the ones before it, oldest first, back to the start of the contract.
  let ref = new Date();
  for (let i = 0; i < USAGE_PERIODS; i += 1) {
    const period = currentPeriod(c, ref);
    const h = i === 0 ? now : await hoursUsedFor(c, ref);
    out.history.unshift({ periodStart: h.periodStart, periodEnd: h.periodEnd, used: h.hoursUsed });
    if (period.first) break;
    ref = new Date(period.from.getTime() - 1);
  }
  return out;
}

async function slaOf(c: Contract) {
  if (!c.slaPolicyId) return null;
  const p = await SlaPolicy.findOne({ _id: c.slaPolicyId, taskflowOrganizationId: c.taskflowOrganizationId, enabled: true })
    .select('name targets')
    .lean();
  if (!p) return null;
  return {
    name: p.name,
    targets: (p.targets ?? []).map((t) => ({ priority: t.priority, firstResponseMinutes: t.firstResponseMinutes, resolutionMinutes: t.resolutionMinutes })),
  };
}

function summary(c: Contract) {
  const k = keyDatesOf(c);
  return {
    _id: String(c._id),
    title: c.title,
    kind: c.kind,
    status: c.status,
    value: c.value,
    currency: c.currency,
    billingCycle: c.billingCycle,
    startDate: c.startDate,
    endDate: c.endDate ?? null,
    autoRenew: Boolean(c.autoRenew),
    renewalDate: k.renewalDate,
    noticeDeadline: k.noticeDeadline,
    daysToNotice: k.daysToNotice,
    daysToRenewal: k.daysToRenewal,
    signed: isSigned(c),
  };
}

/** The signed version and its certificate; nothing that is still being negotiated. */
function signedDocuments(c: Contract) {
  if (!isSigned(c) || !c.signing) return [];
  const docs: Array<{ label: string; url: string; originalName: string; version?: number }> = [];
  // One file with the signatures appended, when there is one (AUT-294).
  const copy = c.signing.signedCopyUrl ? (c.documents ?? []).find((d) => d.source === 'signed_copy' && d.url === c.signing!.signedCopyUrl) : undefined;
  if (copy) {
    docs.push({ label: 'Signed agreement', url: copy.url, originalName: copy.originalName, version: copy.version });
    return docs;
  }
  const signedDoc = (c.documents ?? []).find((d) => String(d._id) === String(c.signing!.documentId));
  if (signedDoc) docs.push({ label: 'Signed agreement', url: signedDoc.url, originalName: signedDoc.originalName, version: signedDoc.version });
  if (c.signing.certificateUrl) docs.push({ label: 'Signature certificate', url: c.signing.certificateUrl, originalName: 'Signature certificate.pdf' });
  return docs;
}

async function invoicesOf(c: Contract) {
  const rows = await BillingInvoice.find({ taskflowOrganizationId: c.taskflowOrganizationId, contractId: c._id, status: { $in: ['sent', 'paid', 'overdue'] } })
    .select('number status issueDate dueDate currency total amountPaid amountCredited paymentLink')
    .sort({ issueDate: -1 })
    .limit(50)
    .lean();
  return rows.map((i) => {
    const total = Number(i.total) || 0;
    const settled = Math.min(total, (Number(i.amountPaid) || 0) + (Number(i.amountCredited) || 0));
    return {
      _id: String(i._id),
      number: i.number,
      status: i.status,
      issueDate: i.issueDate,
      dueDate: i.dueDate ?? null,
      currency: i.currency,
      total,
      amountPaid: Number(i.amountPaid) || 0,
      balance: Math.round((total - settled) * 100) / 100,
      payUrl: i.status !== 'paid' && i.paymentLink?.url ? i.paymentLink.url : null,
    };
  });
}

export async function listAgreements(cu: AgreementCustomer) {
  const rows = (await CrmContract.find(orgFilter(cu)).sort({ status: 1, endDate: 1 }).limit(100).lean()) as unknown as Contract[];
  return Promise.all(
    rows.map(async (c) => ({ ...summary(c), hours: await hoursOf(c, false), sla: await slaOf(c) }))
  );
}

async function agreementFor(id: string, cu: AgreementCustomer): Promise<Contract> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Agreement not found');
  const c = await CrmContract.findOne({ _id: id, ...orgFilter(cu) }).lean();
  if (!c) throw new ApiError(404, 'Agreement not found');
  return c as unknown as Contract;
}

export async function getAgreement(id: string, cu: AgreementCustomer) {
  const c = await agreementFor(id, cu);
  return {
    ...summary(c),
    hours: await hoursOf(c, true),
    sla: await slaOf(c),
    documents: signedDocuments(c),
    invoices: await invoicesOf(c),
    // What each side promised and the SLA report for last month and this one (AUT-143).
    ...(await portalObligationsAndSla(c)),
  };
}

/** Who looks after this customer: the renewal owner, else the account owner, else the deal owner. */
async function accountManagerOf(c: Contract): Promise<string | null> {
  if (c.renewalOwnerId) return String(c.renewalOwnerId);
  if (c.accountId) {
    const a = await CrmAccount.findOne({ _id: c.accountId, taskflowOrganizationId: c.taskflowOrganizationId }).select('ownerId').lean();
    if (a?.ownerId) return String(a.ownerId);
  }
  if (c.dealId) {
    const d = await CrmDeal.findOne({ _id: c.dealId, taskflowOrganizationId: c.taskflowOrganizationId }).select('ownerId').lean();
    const owner = (d as { ownerId?: unknown } | null)?.ownerId;
    if (owner) return String(owner);
  }
  return null;
}

/** People who manage contracts in the workspace, else its admins: who gets a portal request nobody else looks after. */
async function contractAdminsOf(c: Contract): Promise<string[]> {
  const { usersWithPermission } = await import('../../auth/usersWithPermission');
  const { TASK_FLOW_PERMISSIONS } = await import('../../../shared/constants/permissions');
  const { OrganizationMember } = await import('../../organizations/organizationMember.model');
  const managers = await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.CONTRACT.UPDATE, String(c.taskflowOrganizationId)).catch(() => [] as string[]);
  const valid = managers.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
  const active = valid.length
    ? (await OrganizationMember.find({ organization: c.taskflowOrganizationId, user: { $in: valid }, status: 'active' }).select('user').lean()).map((m) => String(m.user))
    : [];
  if (active.length) return active.slice(0, 20);
  const admins = await OrganizationMember.find({ organization: c.taskflowOrganizationId, role: 'org_admin', status: 'active' }).select('user').lean();
  return admins.map((m) => String(m.user)).slice(0, 20);
}

export async function requestFromPortal(id: string, input: Record<string, unknown>, cu: AgreementCustomer) {
  const c = await agreementFor(id, cu);
  const type = String(input.type ?? '') as RequestType;
  if (!REQUEST_TYPES.includes(type)) throw new ApiError(400, 'Choose a renewal or a change');
  if (type === 'renewal' && c.status === 'cancelled') throw new ApiError(409, 'A cancelled agreement can’t be renewed. Ask for a new one instead');
  const message = String(input.message ?? '').trim().slice(0, 2000);
  if (type === 'change' && message.length < 5) throw new ApiError(400, 'Tell us what you would like to change');

  // Without an account manager the request goes to the workspace's contract managers, else its admins (AUT-303).
  const managerId = await accountManagerOf(c);
  const recipients = managerId ? [managerId] : await contractAdminsOf(c);
  if (!recipients.length) throw new ApiError(409, 'Nobody is set to look after this agreement yet. Please contact us directly');
  const assigneeId = recipients[0];

  const who = cu.name || cu.email || 'A customer';
  const subject = type === 'renewal' ? `Renewal requested in the portal: ${c.title}` : `Change requested in the portal: ${c.title}`;
  const marker = `[portal:${cu.id}:${type}]`;
  const recent = await CrmActivity.findOne({
    taskflowOrganizationId: c.taskflowOrganizationId,
    subject,
    body: { $regex: `^${marker.replace(/[[\]]/g, '\\$&')}` },
    createdAt: { $gte: new Date(Date.now() - REQUEST_WINDOW_MS) },
  })
    .select('_id')
    .lean();
  if (recent) throw new ApiError(429, 'We already have this request. Your account manager will be in touch');

  const body = `${marker} ${who}${cu.email ? ` (${cu.email})` : ''} asked for a ${type} of ${c.title}.${message ? `\n\n${message}` : ''}\n\nContract: /contracts/${String(c._id)}`;
  // A CRM task on the account (or the deal) so it shows on the customer's timeline.
  const related = c.accountId ? { relatedType: 'account' as const, relatedId: c.accountId } : c.dealId ? { relatedType: 'deal' as const, relatedId: c.dealId } : null;
  let activityId: string | null = null;
  if (related) {
    const activity = await CrmActivity.create({
      taskflowOrganizationId: c.taskflowOrganizationId,
      type: 'task',
      subject,
      body,
      dueAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      assigneeId,
      // The customer isn't a staff user: the task is created by the person it's for, and shows who asked.
      createdBy: assigneeId,
      requestedByCustomer: { customerUserId: new mongoose.Types.ObjectId(cu.id), name: cu.name, email: cu.email },
      ...related,
    });
    activityId = String(activity._id);
  }
  await Promise.all(
    recipients.map((userId) =>
      notifyUser({ userId, eventKey: 'document_shared', title: subject, body: message || `${who} asked for a ${type}.`, link: `/contracts/${String(c._id)}` }).catch(() => undefined)
    )
  );
  logAudit({ action: `contract.portal_${type}_requested`, resourceType: 'crm_contract', resourceId: String(c._id), meta: { customerUserId: cu.id, activityId, ip: cu.ip } });
  return { requested: type, activityId };
}
