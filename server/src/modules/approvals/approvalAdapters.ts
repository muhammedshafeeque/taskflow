/**
 * The record types that use the shared approval engine. Loaded lazily by approvalRegistry.
 */
import mongoose from 'mongoose';
import { toOrgOid } from '../crm/crmWorkspace';
import { registerApprovalAdapter } from './approvalRegistry';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { applyExpenseChainOutcome } from '../accounts/accounts.service';
import { PurchaseOrder } from '../procurement/models/purchaseOrder.model';
import { applyPoChainOutcome } from '../procurement/procurement.service';
import { VendorBill } from '../ledger/ledger.models';
import { applyBillChainOutcome, assertBillApprovableByChain } from '../ledger/payables.service';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { applyLeaveDecision } from '../hrms/hrms.service';
import { HrmsCompOff } from '../hrms/models/hrmsCompOff.model';
import { applyCompOffDecision } from '../hrms/compOff.service';
import { HrmsOvertime } from '../hrms/models/hrmsOvertime.model';
import { applyOvertimeDecision, hoursText } from '../hrms/overtime.service';
import { ApiError } from '../../utils/ApiError';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { HrmsPayrollRun } from '../hrms/models/hrmsPayroll.model';
import { netByCurrency, netPayInBase, netPayText } from '../hrms/payrollMoney';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { HrmsOffer } from '../hrms/models/hrmsOffer.model';
import { HrmsCandidate } from '../hrms/models/hrmsPeople.model';
import { HrmsHiringRequest } from '../hrms/models/hrmsHiringRequest.model';
import { quoteDiscountPercent } from '../crm/quotes/discountLimits';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { VendorProfile } from '../procurement/models/vendorProfile.model';
import { applyVendorDecision } from '../procurement/vendorProfile.service';
import '../customer-portal/customer-org/customerOrg.model';

const valid = (id: string) => mongoose.Types.ObjectId.isValid(id);
const str = (v: unknown) => (v == null ? null : String(v));

registerApprovalAdapter({
  type: 'expense',
  label: 'Expense claims',
  mode: 'decision',
  amountLabel: 'Amount',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const x = await AccountExpense.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!x) return null;
    return { title: `Expense ${x.reference}: ${x.description}`, amount: x.amount, currency: x.currency, requesterUserId: str(x.submittedBy), link: '/accounts/expenses' };
  },
  onApproved: (orgId, id, userId) => applyExpenseChainOutcome(orgId, id, 'approved', userId),
  onRejected: (orgId, id, userId) => applyExpenseChainOutcome(orgId, id, 'rejected', userId),
});

registerApprovalAdapter({
  type: 'purchase_order',
  label: 'Purchase orders',
  mode: 'decision',
  amountLabel: 'Total',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!po) return null;
    return { title: `${po.poNumber}: ${po.title}`, amount: po.total, currency: po.currency, requesterUserId: str(po.requestedBy), link: '/procurement/pos' };
  },
  onApproved: (orgId, id, userId) => applyPoChainOutcome(orgId, id, 'approved', userId),
  onRejected: (orgId, id, userId) => applyPoChainOutcome(orgId, id, 'rejected', userId),
});

registerApprovalAdapter({
  type: 'bill',
  label: 'Vendor bills',
  mode: 'decision',
  amountLabel: 'Total',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const b = await VendorBill.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).populate('vendorAccountId', 'name').lean();
    if (!b) return null;
    const vendor = (b.vendorAccountId as unknown as { name?: string } | null)?.name ?? 'Vendor';
    // A bill over its purchase order says so to the approver (AUT-198).
    const over = (b as { matchExceptions?: string[] }).matchExceptions?.length ? ' (over its PO)' : '';
    return { title: `Bill ${b.number}: ${vendor}${over}`, amount: b.total, currency: b.currency, requesterUserId: str(b.submittedBy ?? b.createdBy), link: '/accounts/bills' };
  },
  onApproved: (orgId, id, userId) => applyBillChainOutcome(orgId, id, 'approved', userId),
  onRejected: (orgId, id, userId) => applyBillChainOutcome(orgId, id, 'rejected', userId),
  // Whoever entered the bill can't approve it, even when someone else sent it for approval (AUT-161).
  async assertCanApprove(orgId, id, userId) {
    const b = await VendorBill.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('createdBy').lean();
    if (b?.createdBy && String(b.createdBy) === userId) throw new ApiError(403, 'The person who entered a bill cannot approve it');
    // Checked against its purchase order again at each approval (AUT-329).
    await assertBillApprovableByChain(orgId, id, userId);
  },
});

// Change requests on configuration items (AUT-209). The amount is the risk: 1 low, 2 medium, 3 high.
registerApprovalAdapter({
  type: 'change',
  label: 'Infrastructure changes',
  mode: 'decision',
  amountLabel: 'Risk (1 low, 2 medium, 3 high)',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { CmdbChange } = await import('../assets/cmdb/changes.models');
    const c = await CmdbChange.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('changeKey title risk type requestedBy').lean();
    if (!c) return null;
    const amount = c.risk === 'high' ? 3 : c.risk === 'medium' ? 2 : 1;
    return { title: `${c.changeKey}: ${c.title} (${c.type}, ${c.risk} risk)`, amount, requesterUserId: str(c.requestedBy), link: `/assets/changes?change=${id}` };
  },
  onApproved: (orgId, id, userId) => import('../assets/cmdb/changes.service').then((m) => m.applyChangeDecision(orgId, id, 'approved', userId)),
  onRejected: (orgId, id, userId, note) => import('../assets/cmdb/changes.service').then((m) => m.applyChangeDecision(orgId, id, 'rejected', userId, note)),
  async assertCanApprove(orgId, id, userId) {
    const { CmdbChange } = await import('../assets/cmdb/changes.models');
    const c = await CmdbChange.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('requestedBy').lean();
    if (c?.requestedBy && String(c.requestedBy) === userId) throw new ApiError(403, 'The person who raised a change cannot approve it');
  },
});

// Device requests from Me (AUT-211): the workspace's chain, or by default the manager and then IT.
registerApprovalAdapter({
  type: 'device_request',
  label: 'Device requests',
  mode: 'decision',
  amountLabel: 'Not used',
  load: (orgId, id) => import('../assets/lifecycle/lifecycle.service').then((m) => m.requestInfo(orgId, id)),
  builtInSteps: () => import('../assets/lifecycle/lifecycle.service').then((m) => m.builtInRequestSteps()),
  onApproved: (orgId, id, userId) => import('../assets/lifecycle/lifecycle.service').then((m) => m.applyRequestDecision(orgId, id, 'approved', userId)),
  onRejected: (orgId, id, userId, note) => import('../assets/lifecycle/lifecycle.service').then((m) => m.applyRequestDecision(orgId, id, 'rejected', userId, note)),
  onCancelled: (orgId, id, userId) => import('../assets/lifecycle/lifecycle.service').then((m) => m.applyRequestDecision(orgId, id, 'cancelled', userId)),
});

// Licence renewal decisions above the workspace threshold (AUT-213). The amount is the yearly cost change, either way.
registerApprovalAdapter({
  type: 'license_renewal',
  label: 'Licence renewal decisions',
  mode: 'decision',
  amountLabel: 'Yearly cost change',
  load: (orgId, id) => import('../assets/licences/licences.service').then((m) => m.decisionInfo(orgId, id)),
  builtInSteps: () => import('../assets/licences/licences.service').then((m) => m.builtInDecisionSteps()),
  onApproved: (orgId, id, userId) => import('../assets/licences/licences.service').then((m) => m.applyApprovalOutcome(orgId, id, 'approved', userId)),
  onRejected: (orgId, id, userId, note) => import('../assets/licences/licences.service').then((m) => m.applyApprovalOutcome(orgId, id, 'rejected', userId, note)),
  onCancelled: (orgId, id, userId) => import('../assets/licences/licences.service').then((m) => m.applyApprovalOutcome(orgId, id, 'cancelled', userId)),
});

// New vendors, when Procurement requires vendor approval (AUT-200).
registerApprovalAdapter({
  type: 'vendor',
  label: 'Vendors',
  mode: 'decision',
  amountLabel: 'Amount',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const [acc, p] = await Promise.all([
      CrmAccount.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId), type: 'vendor' }).select('name').lean(),
      VendorProfile.findOne({ taskflowOrganizationId: toOrgOid(orgId), accountId: id }).select('submittedBy').lean(),
    ]);
    if (!acc) return null;
    return { title: `New vendor: ${acc.name}`, amount: 0, requesterUserId: str(p?.submittedBy), link: '/procurement/vendors' };
  },
  onApproved: (orgId, id, userId) => applyVendorDecision(orgId, id, 'approved', userId),
  onRejected: (orgId, id, userId) => applyVendorDecision(orgId, id, 'rejected', userId),
});

registerApprovalAdapter({
  type: 'leave',
  label: 'Leave requests',
  mode: 'decision',
  amountLabel: 'Days',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const leave = await HrmsLeaveRequest.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!leave) return null;
    const emp = await HrmsEmployee.findById(leave.employeeId).select('name userId').lean();
    return {
      title: `Leave: ${emp?.name ?? 'Employee'}, ${leave.days} day(s) from ${new Date(leave.startDate).toDateString()}`,
      amount: leave.days,
      requesterUserId: str(emp?.userId),
      link: '/hrms/leave',
    };
  },
  onApproved: async (orgId, id, userId) => {
    try {
      await applyLeaveDecision(id, orgId, 'approved', userId, true);
    } catch (err) {
      // The chain finished, but comp-off leave can't go through when the earned days ran out or expired meanwhile
      // (AUT-55). Close it as rejected and say why, instead of leaving the leave pending behind an approved request.
      if (!(err instanceof ApiError) || err.statusCode !== 409) throw err;
      await applyLeaveDecision(id, orgId, 'rejected', userId, true);
      const leave = await HrmsLeaveRequest.findById(id).select('employeeId').lean();
      const emp = leave ? await HrmsEmployee.findById(leave.employeeId).select('userId').lean() : null;
      if (emp?.userId) void notifyUser({ userId: String(emp.userId), eventKey: 'system_alert', title: 'Leave could not be approved', body: err.message, link: '/me?tab=leave' }).catch(() => undefined);
    }
  },
  onRejected: async (orgId, id, userId) => {
    await applyLeaveDecision(id, orgId, 'rejected', userId, true);
  },
});

registerApprovalAdapter({
  type: 'comp_off',
  label: 'Comp-off claims',
  mode: 'decision',
  amountLabel: 'Days',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const claim = await HrmsCompOff.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!claim) return null;
    const emp = await HrmsEmployee.findById(claim.employeeId).select('name userId').lean();
    return {
      title: `Comp-off: ${emp?.name ?? 'Employee'}, ${claim.days} day(s) for working ${new Date(claim.workDate).toDateString()}${claim.dayLabel ? ` (${claim.dayLabel})` : ''}`,
      amount: claim.days,
      requesterUserId: str(emp?.userId) ?? str(claim.requestedBy),
      link: '/hrms/leave?tab=comp-off',
    };
  },
  onApproved: async (orgId, id, userId) => {
    await applyCompOffDecision(id, orgId, 'approved', userId, true);
  },
  onRejected: async (orgId, id, userId) => {
    await applyCompOffDecision(id, orgId, 'rejected', userId, true);
  },
});

registerApprovalAdapter({
  type: 'overtime',
  label: 'Overtime',
  mode: 'decision',
  amountLabel: 'Hours',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const o = await HrmsOvertime.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!o) return null;
    const emp = await HrmsEmployee.findById(o.employeeId).select('name userId').lean();
    return {
      title: `Overtime: ${emp?.name ?? 'Employee'}, ${hoursText(o.minutes)} on ${new Date(o.workDate).toDateString()}${o.dayLabel ? ` (${o.dayLabel})` : ''}${o.compensation === 'comp_off' ? ', as comp-off' : ''}`,
      amount: Math.round((o.minutes / 60) * 100) / 100,
      requesterUserId: str(emp?.userId) ?? str(o.requestedBy),
      link: '/hrms/attendance?tab=overtime',
    };
  },
  // A decision that can't go through any more (comp-off ran out, already claimed) closes the overtime as rejected.
  onApproved: async (orgId, id, userId) => {
    try {
      await applyOvertimeDecision(id, orgId, 'approved', userId, true);
    } catch (err) {
      if (!(err instanceof ApiError) || err.statusCode !== 409) throw err;
      await applyOvertimeDecision(id, orgId, 'rejected', userId, true);
    }
  },
  onRejected: async (orgId, id, userId) => {
    await applyOvertimeDecision(id, orgId, 'rejected', userId, true);
  },
});

registerApprovalAdapter({
  type: 'payroll',
  label: 'Payroll runs',
  mode: 'gate',
  amountLabel: 'Net pay',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const run = await HrmsPayrollRun.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('period totals totalsByCurrency createdAt').lean();
    if (!run) return null;
    const byCurrency = netByCurrency(run);
    if (byCurrency.length <= 1) return { title: `Payroll ${run.period}`, amount: run.totals?.net ?? 0, currency: run.totals?.currency ?? undefined, link: '/hrms/payroll' };
    // Several currencies (AUT-220): the chain weighs all of them, converted to the base currency with the rates in
    // force when the run was made, so the amount stays the same while it waits. The title lists each currency.
    const whole = await netPayInBase(orgId, run, run.createdAt ?? new Date());
    if (whole.missing.length) {
      throw new ApiError(400, `This run pays in ${netPayText(byCurrency)}. Add an exchange rate for ${whole.missing.join(', ')} to ${whole.base} so the approval chain can weigh the whole run.`);
    }
    return { title: `Payroll ${run.period} (${netPayText(byCurrency)})`, amount: whole.net, currency: whole.base, link: '/hrms/payroll' };
  },
});

registerApprovalAdapter({
  type: 'invoice',
  label: 'Invoices',
  mode: 'gate',
  amountLabel: 'Total',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const inv = await BillingInvoice.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('number total currency createdBy').lean();
    if (!inv) return null;
    return { title: `Invoice ${inv.number}`, amount: inv.total, currency: inv.currency, requesterUserId: str(inv.createdBy), link: `/billing/invoices/${id}` };
  },
});

registerApprovalAdapter({
  type: 'quote',
  label: 'Quotations',
  mode: 'gate',
  amountLabel: 'Total',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const q = await CrmQuote.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('title total currency createdBy lineItems subtotal discountAmount').lean();
    if (!q) return null;
    const discountPercent = quoteDiscountPercent(q);
    return {
      title: `Quote: ${q.title}${discountPercent > 0 ? ` (${discountPercent}% off)` : ''}`,
      amount: q.total,
      currency: q.currency,
      requesterUserId: str(q.createdBy),
      link: `/crm/quotes/${id}`,
      discountPercent,
    };
  },
});

registerApprovalAdapter({
  type: 'offer',
  label: 'Job offers',
  mode: 'decision',
  amountLabel: 'Annual CTC',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const o = await HrmsOffer.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('candidateId designation annualCtc currency createdBy aboveBand').lean();
    if (!o) return null;
    const c = await HrmsCandidate.findById(o.candidateId).select('name').lean();
    return {
      title: `Offer: ${c?.name ?? 'Candidate'}${o.designation ? `, ${o.designation}` : ''}${o.aboveBand ? ' (above band)' : ''}`,
      amount: o.annualCtc,
      currency: o.currency ?? undefined,
      requesterUserId: str(o.createdBy),
      link: '/hrms/recruitment',
    };
  },
  onApproved: async (orgId, id, userId) => {
    const { applyOfferDecision } = await import('../hrms/offers.service');
    await applyOfferDecision(orgId, id, 'approved', userId);
  },
  onRejected: async (orgId, id, userId, note) => {
    const { applyOfferDecision } = await import('../hrms/offers.service');
    await applyOfferDecision(orgId, id, 'rejected', userId, note);
  },
});

registerApprovalAdapter({
  type: 'hiring_request',
  label: 'Hiring requests',
  mode: 'decision',
  amountLabel: 'Annual budget (headcount × top of band)',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const r = await HrmsHiringRequest.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('title department headcount budgetMin budgetMax currency requestedBy').lean();
    if (!r) return null;
    return {
      title: `Hiring request: ${r.headcount} × ${r.title}${r.department ? ` (${r.department})` : ''}`,
      amount: r.headcount * (r.budgetMax ?? r.budgetMin ?? 0),
      currency: r.currency ?? undefined,
      requesterUserId: str(r.requestedBy),
      link: '/hrms/hiring-requests',
    };
  },
  onApproved: async (orgId, id, userId) => {
    const { applyHiringRequestDecision } = await import('../hrms/hiringRequests.service');
    await applyHiringRequestDecision(orgId, id, 'approved', userId);
  },
  onRejected: async (orgId, id, userId, note) => {
    const { applyHiringRequestDecision } = await import('../hrms/hiringRequests.service');
    await applyHiringRequestDecision(orgId, id, 'rejected', userId, note);
  },
});

// The role part of a job change its HR approver may not give out (AUT-95): decided by someone who may.
registerApprovalAdapter({
  type: 'job_change_role',
  label: 'Role changes from job changes',
  mode: 'decision',
  amountLabel: 'Amount',
  load: async (orgId, id) => (await import('../hrms/jobChange.service')).roleApprovalInfo(orgId, id),
  builtInSteps: async (orgId, id) => (await import('../hrms/jobChange.service')).roleApprovalSteps(orgId, id),
  assertCanApprove: async (orgId, id, userId) => (await import('../hrms/jobChange.service')).assertCanApproveRole(orgId, id, userId),
  onApproved: async (orgId, id, userId) => (await import('../hrms/jobChange.service')).applyRoleDecision(orgId, id, 'approved', userId),
  onRejected: async (orgId, id, userId, note) => (await import('../hrms/jobChange.service')).applyRoleDecision(orgId, id, 'rejected', userId, note),
  onCancelled: async (orgId, id, userId) => (await import('../hrms/jobChange.service')).applyRoleDecision(orgId, id, 'cancelled', userId),
});

registerApprovalAdapter({
  type: 'commission',
  label: 'Sales commission',
  mode: 'decision',
  amountLabel: 'Commission',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { CommissionEntry } = await import('../crm/commissions/commissions');
    const e = await CommissionEntry.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) })
      .populate<{ userId: { _id: unknown; name?: string } | null }>('userId', 'name')
      .populate<{ dealId: { title?: string } | null }>('dealId', 'title')
      .lean();
    if (!e) return null;
    return {
      title: `Commission for ${e.userId?.name ?? 'a salesperson'}: ${e.dealId?.title ?? 'deal'}`,
      amount: e.amount,
      currency: e.currency ?? undefined,
      // The earner is who asks, so the engine never lets them decide it.
      requesterUserId: str(e.userId?._id),
      link: '/crm/commissions',
    };
  },
  onApproved: async (orgId, id, userId) => void (await (await import('../crm/commissions/commissionDecisions')).applyCommissionDecision(orgId, id, 'approved', userId)),
  onRejected: async (orgId, id, userId, note) => void (await (await import('../crm/commissions/commissionDecisions')).applyCommissionDecision(orgId, id, 'void', userId, note)),
});

// A step of an automation that waits for a person's decision (AUT-105).
registerApprovalAdapter({
  type: 'automation',
  label: 'Automation steps',
  mode: 'decision',
  amountLabel: 'Amount',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { Automation, AutomationRun } = await import('../automations/automations.models');
    const { fill } = await import('../automations/automations.actions');
    const run = await AutomationRun.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    const a = run ? await Automation.findById(run.automationId).select('createdBy updatedBy').lean() : null;
    // The step being asked about: the first approval not yet answered.
    const step = run?.steps.find((s) => s.type === 'approval' && !['done', 'failed', 'skipped'].includes(s.status));
    if (!run || !a) return null;
    return {
      title: `${run.name}: ${String(fill(step?.params.question, run.facts) ?? '') || run.title}`,
      amount: Number(run.facts.value ?? run.facts.outstanding ?? run.facts.total ?? 0) || 0,
      currency: run.facts.currency ? String(run.facts.currency) : undefined,
      // Whoever last set it up is who asks, so they never approve their own automation.
      requesterUserId: str(a.updatedBy ?? a.createdBy),
      link: run.link ?? '/core/automations',
    };
  },
  onApproved: async (orgId, id) => (await import('../automations/automations.engine')).decideRun(orgId, id, 'approved'),
  onRejected: async (orgId, id, _userId, note) => (await import('../automations/automations.engine')).decideRun(orgId, id, 'rejected', note),
  onCancelled: async (orgId, id) => (await import('../automations/automations.engine')).decideRun(orgId, id, 'cancelled'),
});

// Contracts (AUT-142): activating, sending for signature, and raising the value or extending the term are held
// until the chain approves those exact terms (see contractApproval.ts). The amount is the contract's value.
const CONTRACT_KIND: Record<string, string> = { msa: 'MSA', retainer: 'Retainer', amc: 'AMC', hourly: 'Hourly', other: 'Contract' };
registerApprovalAdapter({
  type: 'contract',
  label: 'Contracts',
  mode: 'gate',
  amountLabel: 'Contract value',
  // The amount is the value the change would give the contract, checked again by the gate (contractApproval.ts).
  amountFromChange: true,
  // Red flags from the AI contract review go to the workspace's red-flag approvers (AUT-144).
  async builtInSteps(orgId) {
    const { redFlagApproversOf } = await import('../crm/contracts/contractReview.service');
    const userIds = (await redFlagApproversOf(orgId)).map((id) => new mongoose.Types.ObjectId(id));
    return [{ name: 'Red-flag review', kind: 'users', userIds, aboveAmount: null }];
  },
  async load(orgId, id) {
    if (!valid(id)) return null;
    const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) })
      .select('title kind value currency accountId customerOrgId')
      .populate('accountId', 'name')
      .populate('customerOrgId', 'name')
      .lean();
    if (!c) return null;
    const customer = (c.accountId as unknown as { name?: string } | undefined)?.name ?? (c.customerOrgId as unknown as { name?: string } | undefined)?.name;
    return {
      title: `${CONTRACT_KIND[c.kind] ?? 'Contract'}: ${c.title}${customer ? ` for ${customer}` : ''}`,
      amount: c.value,
      currency: c.currency,
      link: `/contracts/${id}`,
      kind: c.kind ?? 'other',
    };
  },
  // A renewal won through a renewal deal waits for the chain when it raises the value; approving it applies it (AUT-302).
  async onApproved(orgId, id, userId) {
    const { applyApprovedRenewal } = await import('../crm/contracts/contractRenewals.service');
    await applyApprovedRenewal(orgId, id, userId);
  },
});

// Salary advances and employee loans (AUT-187): the chain decides; neither the person nor whoever asked approves it.
registerApprovalAdapter({
  type: 'loan',
  label: 'Advances and loans',
  mode: 'decision',
  amountLabel: 'Amount',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { HrmsLoan } = await import('../hrms/models/hrmsLoan.model');
    const l = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!l) return null;
    const emp = await HrmsEmployee.findById(l.employeeId).select('name userId').lean();
    return {
      title: `${l.kind === 'loan' ? 'Loan' : 'Salary advance'} ${l.number}: ${emp?.name ?? 'Employee'}, ${l.instalments} instalment(s)`,
      amount: l.amount,
      currency: l.currency,
      requesterUserId: str(emp?.userId) ?? str(l.requestedBy),
      link: '/hrms/loans',
    };
  },
  async assertCanApprove(orgId, id, userId) {
    const { HrmsLoan } = await import('../hrms/models/hrmsLoan.model');
    const l = await HrmsLoan.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('requestedBy').lean();
    if (l && String(l.requestedBy) === userId) throw new ApiError(403, 'You asked for this advance or loan, so someone else must approve it');
  },
  onApproved: async (orgId, id, userId) => void (await (await import('../hrms/loans.service')).applyLoanDecision(id, orgId, 'approved', userId)),
  onRejected: async (orgId, id, userId, note) => void (await (await import('../hrms/loans.service')).applyLoanDecision(id, orgId, 'rejected', userId, { note })),
  onCancelled: async (orgId, id, userId) => void (await (await import('../hrms/loans.service')).applyLoanDecision(id, orgId, 'cancelled', userId)),
});

// Full and final settlements (AUT-182): approving one is held until the chain approves it; whoever prepared it never does.
registerApprovalAdapter({
  type: 'settlement',
  label: 'Full and final settlements',
  mode: 'gate',
  amountLabel: 'Net amount',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { HrmsSettlement } = await import('../hrms/models/hrmsSettlement.model');
    const st = await HrmsSettlement.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('number employeeId totals currency').lean();
    if (!st) return null;
    const emp = await HrmsEmployee.findById(st.employeeId).select('name').lean();
    return { title: `Final settlement ${st.number}: ${emp?.name ?? 'Employee'}`, amount: Math.abs(st.totals?.net ?? 0), currency: st.currency, link: '/hrms/settlements' };
  },
  async assertCanApprove(orgId, id, userId) {
    const { HrmsSettlement } = await import('../hrms/models/hrmsSettlement.model');
    const st = await HrmsSettlement.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('preparedBy').lean();
    if (st && String(st.preparedBy) === userId) throw new ApiError(403, 'You prepared this settlement, so someone else must approve it');
  },
});

// Attendance corrections and work from home from Me (AUT-183): the chain decides; nobody approves their own.
registerApprovalAdapter({
  type: 'attendance_request',
  label: 'Attendance corrections and work from home',
  mode: 'decision',
  amountLabel: 'Days',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { HrmsAttendanceRequest } = await import('../hrms/models/hrmsAttendanceRequest.model');
    const r = await HrmsAttendanceRequest.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!r) return null;
    const emp = await HrmsEmployee.findById(r.employeeId).select('name userId').lean();
    const first = new Date(r.dates[0]).toDateString();
    return {
      title: r.kind === 'wfh' ? `Work from home: ${emp?.name ?? 'Employee'}, ${r.dates.length} day(s) from ${first}` : `Attendance correction: ${emp?.name ?? 'Employee'}, ${first} as ${r.status.replace('_', ' ')}`,
      amount: r.dates.length,
      requesterUserId: str(emp?.userId) ?? str(r.requestedBy),
      link: '/hrms/attendance?tab=requests',
    };
  },
  onApproved: async (orgId, id, userId) => void (await (await import('../hrms/attendanceRequests.service')).applyDecision(id, orgId, 'approved', userId, { viaChain: true })),
  onRejected: async (orgId, id, userId, note) => void (await (await import('../hrms/attendanceRequests.service')).applyDecision(id, orgId, 'rejected', userId, { note, viaChain: true })),
  onCancelled: async (orgId, id, userId) => void (await (await import('../hrms/attendanceRequests.service')).applyDecision(id, orgId, 'cancelled', userId, { viaChain: true })),
});

// Changes to personal details and bank accounts asked for from Me (AUT-184): the chain decides; nobody approves their own.
registerApprovalAdapter({
  type: 'detail_change',
  label: 'Personal details and bank account changes',
  mode: 'decision',
  amountLabel: 'Changes',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { HrmsDetailChange } = await import('../hrms/models/hrmsPersonalDetails.model');
    const { SECTION_LABELS } = await import('../hrms/myDetails');
    const c = await HrmsDetailChange.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!c) return null;
    const emp = await HrmsEmployee.findById(c.employeeId).select('name userId').lean();
    return {
      title: `${SECTION_LABELS[c.section] ?? 'Details'} change: ${emp?.name ?? 'Employee'}, ${c.from} → ${c.to}${c.nearPayroll ? ' (close to payroll)' : ''}`,
      amount: 1,
      requesterUserId: str(emp?.userId) ?? str(c.requestedBy),
      link: '/hrms/detail-changes',
    };
  },
  assertCanApprove: async (orgId, id, userId) => void (await (await import('../hrms/myDetails.service')).assertCanDecideChange(orgId, id, userId)),
  onApproved: async (orgId, id, userId) => void (await (await import('../hrms/myDetails.service')).applyChangeDecision(id, orgId, 'approved', userId)),
  onRejected: async (orgId, id, userId, note) => void (await (await import('../hrms/myDetails.service')).applyChangeDecision(id, orgId, 'rejected', userId, { note })),
  onCancelled: async (orgId, id, userId) => void (await (await import('../hrms/myDetails.service')).applyChangeDecision(id, orgId, 'cancelled', userId)),
});

// Resignations (AUT-325): the chain approves (a manager step can come first), then HR accepts with the last day.
registerApprovalAdapter({
  type: 'resignation',
  label: 'Resignations',
  mode: 'decision',
  amountLabel: 'Notice days',
  async load(orgId, id) {
    if (!valid(id)) return null;
    const { HrmsResignation } = await import('../hrms/models/hrmsResignation.model');
    const r = await HrmsResignation.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).lean();
    if (!r) return null;
    const emp = await HrmsEmployee.findById(r.employeeId).select('name userId').lean();
    return {
      title: `Resignation: ${emp?.name ?? 'Employee'}, last day asked ${r.requestedLastDay.toISOString().slice(0, 10)}`,
      amount: r.noticePeriodDays ?? 0,
      requesterUserId: str(emp?.userId),
      link: '/hrms/resignations',
    };
  },
  assertCanApprove: async (orgId, id, userId) => void (await (await import('../hrms/resignation.service')).assertCanDecideResignation(orgId, id, userId)),
  onApproved: async (orgId, id, userId) => void (await (await import('../hrms/resignation.service')).applyResignationApproval(orgId, id, 'approved', userId)),
  onRejected: async (orgId, id, userId, note) => void (await (await import('../hrms/resignation.service')).applyResignationApproval(orgId, id, 'rejected', userId, note)),
  onCancelled: async (orgId, id) => void (await (await import('../hrms/resignation.service')).cancelResignationFromChain(orgId, id)),
});
