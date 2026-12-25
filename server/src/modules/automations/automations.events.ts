/**
 * What can start an automation (AUT-105). Some events are raised by the modules as they happen
 * (`emitWorkspaceEvent`); the others are conditions that become true with time, looked for every few minutes
 * (`find`). Each one says which fields its record has, and who may see it: the service account an automation runs
 * as, and whoever reads its history, must hold `needs`.
 */
import mongoose from 'mongoose';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import type { ModuleId } from '../../shared/constants/moduleAccess';
import { User } from '../auth/user.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmQuote } from '../crm/models/crmQuote.model';
import { localToday } from '../hrms/attendanceDay';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { managerUserIdOf } from '../hrms/managers';
import { Issue } from '../issues/issue.model';
import { Milestone } from '../milestones/milestone.model';
import { Project } from '../projects/project.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import type { Facts } from './automations.models';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const DAY = 86_400_000;
const MINUTE = 60_000;

export type FieldType = 'text' | 'number' | 'day' | 'person' | 'yesno' | 'list';
export type FieldDef = { key: string; label: string; type: FieldType };
export type RecordKind = 'deal' | 'lead' | 'quote' | 'ticket' | 'invoice' | 'employee' | 'leave' | 'project' | 'milestone' | 'issue';
export type Loaded = { title: string; link: string; facts: Facts };
export interface EventDef {
  key: string;
  label: string;
  module: ModuleId;
  record: RecordKind;
  fields: FieldDef[];
  needs: string[];
  /** Many a day: only kept for testing when an automation uses it. */
  noisy?: boolean;
  /** Shown under the trigger in the builder. */
  hint?: string;
  /** Checked on a schedule instead of raised by a module: payloads that may qualify now, each with a key that lets it count once. */
  find?: (org: mongoose.Types.ObjectId, now: Date) => Promise<Array<{ payload: Payload; onceKey: string }>>;
}
type Payload = Record<string, unknown>;
type Id = mongoose.Types.ObjectId | string | null | undefined;

const f = (key: string, label: string, type: FieldType = 'text'): FieldDef => ({ key, label, type });
const iso = (d: unknown) => (d ? new Date(d as string).toISOString().slice(0, 10) : null);
const daysBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / DAY);
const round = (n: number) => Math.round(n * 100) / 100;
const str = (v: unknown) => (v ? String(v) : null);

async function person(id: Id) {
  if (!id) return null;
  const u = await User.findById(id).select('name').lean();
  return u ? { _id: String(u._id), name: u.name } : null;
}
/** The customer of a record: its account, or the account of the customer organisation it names. */
async function account(id: Id, customerOrgId?: Id) {
  const pick = 'name ownerId';
  const a = (id ? await CrmAccount.findById(id).select(pick).lean() : null) ?? (customerOrgId ? await CrmAccount.findOne({ customerOrgId }).select(pick).lean() : null);
  const name = a?.name ?? (customerOrgId ? (await CustomerOrg.findById(customerOrgId).select('name').lean())?.name : null);
  return { accountId: str(a?._id), accountName: name ?? null, accountOwner: await person(a?.ownerId) };
}
const ACCOUNT = [f('accountName', 'Customer'), f('accountOwner', "Customer's account owner", 'person')];

/** Hours on a quotation: the quantities of its hourly lines. */
const hoursOf = (q: { lineItems?: Array<{ billingType?: string; quantity?: number }> } | null) => round((q?.lineItems ?? []).filter((l) => l.billingType === 'hourly').reduce((s, l) => s + (Number(l.quantity) || 0), 0));

/** Reads the record as it is now. Null when it no longer exists in this workspace. */
const LOADERS: Record<RecordKind, (org: mongoose.Types.ObjectId, p: Payload, now: Date) => Promise<Loaded | null>> = {
  async deal(org, p) {
    const d = await CrmDeal.findOne({ _id: p.dealId, taskflowOrganizationId: org }).lean();
    if (!d) return null;
    const quote = await CrmQuote.findOne({ dealId: d._id, taskflowOrganizationId: org, status: { $in: ['accepted', 'sent', 'draft'] } }).sort({ status: 1, updatedAt: -1 }).select('title lineItems').lean();
    // Without a quotation, the hourly lines on the deal itself.
    const quoteHours = hoursOf(quote) || hoursOf(d);
    return {
      title: d.title,
      link: `/crm/deals/${d._id}`,
      facts: { dealId: String(d._id), title: d.title, value: d.value, currency: d.currency, owner: await person(d.ownerId), ...(await account(d.accountId, d.customerOrgId)), quoteTitle: quote?.title ?? null, quoteHours, projectId: str(d.projectId) },
    };
  },
  async lead(org, p) {
    const l = await CrmLead.findOne({ _id: p.leadId, taskflowOrganizationId: org }).lean();
    if (!l) return null;
    const x = l as unknown as { title?: string; source?: string; companyName?: string; assigneeId?: Id };
    return { title: x.title ?? 'Lead', link: `/crm/leads/${l._id}`, facts: { leadId: String(l._id), dealId: str(p.dealId), title: x.title, company: x.companyName ?? null, source: x.source ?? null, owner: await person(x.assigneeId) } };
  },
  async quote(org, p) {
    const q = await CrmQuote.findOne({ _id: p.quoteId, taskflowOrganizationId: org }).lean();
    if (!q) return null;
    const deal = q.dealId ? await CrmDeal.findOne({ _id: q.dealId, taskflowOrganizationId: org }).select('ownerId accountId customerOrgId').lean() : null;
    return {
      title: q.title,
      link: `/crm/quotes/${q._id}`,
      facts: { quoteId: String(q._id), dealId: str(q.dealId), title: q.title, total: q.total, currency: q.currency, quoteHours: hoursOf(q), owner: await person(deal?.ownerId ?? q.createdBy), ...(await account(q.accountId ?? deal?.accountId, q.customerOrgId ?? deal?.customerOrgId)) },
    };
  },
  async ticket(org, p, now) {
    const t = await ServiceTicket.findOne({ _id: p.ticketId, taskflowOrganizationId: org }).lean();
    if (!t) return null;
    const clock = slaClock(t);
    return {
      title: t.subject,
      link: `/service/tickets?ticket=${t._id}`,
      facts: {
        ticketId: String(t._id), title: t.subject, status: t.status, priority: t.priority, queue: t.queue, source: t.source ?? null, supportLevel: t.supportLevel ?? null,
        assignee: await person(t.assigneeId), ...(await account(t.accountId, t.customerOrgId)), customerVisible: t.customerVisible !== false, changes: p.changes ?? [],
        slaClock: clock?.name ?? null, slaDueAt: clock?.due.toISOString() ?? null, minutesLeft: clock ? Math.round((clock.due.getTime() - now.getTime()) / MINUTE) : null,
      },
    };
  },
  async invoice(org, p, now) {
    const i = await BillingInvoice.findOne({ _id: p.invoiceId, taskflowOrganizationId: org }).lean();
    if (!i) return null;
    return {
      title: `Invoice ${i.number}`,
      link: `/billing/invoices/${i._id}`,
      facts: {
        invoiceId: String(i._id), title: `Invoice ${i.number}`, number: i.number, status: i.status, total: i.total, outstanding: round(i.total - (i.amountPaid ?? 0) - (i.amountCredited ?? 0)), currency: i.currency, ...(await account(i.accountId)),
        dueDate: iso(i.dueDate), daysOverdue: i.dueDate ? Math.max(0, daysBetween(new Date(iso(i.dueDate)!), localToday(now))) : 0, projectId: str(i.projectId),
      },
    };
  },
  async employee(org, p, now) {
    const e = await HrmsEmployee.findOne({ _id: p.employeeId, taskflowOrganizationId: org }).lean();
    if (!e) return null;
    return { title: e.name, link: `/employees/${e._id}`, facts: { ...(await employeeFacts(e, now)), title: e.name } };
  },
  async leave(org, p, now) {
    const l = await HrmsLeaveRequest.findOne({ _id: p.leaveId, taskflowOrganizationId: org }).populate('leaveTypeId', 'name').lean();
    const e = l ? await HrmsEmployee.findById(l.employeeId).lean() : null;
    if (!l || !e) return null;
    const title = `${e.name}: ${l.days} day(s) from ${iso(l.startDate)}`;
    return { title, link: '/hrms/leave', facts: { ...(await employeeFacts(e, now)), title, leaveId: String(l._id), leaveType: (l.leaveTypeId as unknown as { name?: string } | null)?.name ?? l.type, days: l.days, startDate: iso(l.startDate), endDate: iso(l.endDate) } };
  },
  async project(org, p) {
    const x = await Project.findOne({ _id: p.projectId, taskflowOrganizationId: org }).select('name key lead crmAccountId orgId').lean();
    return x ? { title: x.name, link: `/projects/${x._id}`, facts: { ...(await projectFacts(x)), title: x.name, ...(await account(x.crmAccountId, x.orgId)) } } : null;
  },
  async milestone(org, p, now) {
    const m = await Milestone.findById(p.milestoneId).lean();
    const x = m ? await Project.findOne({ _id: m.project, taskflowOrganizationId: org }).select('name key lead').lean() : null;
    if (!m || !x) return null;
    return { title: m.name, link: `/projects/${x._id}/roadmap`, facts: { ...(await projectFacts(x)), milestoneId: String(m._id), title: m.name, status: m.status, dueDate: iso(m.dueDate), daysLate: m.dueDate ? Math.max(0, daysBetween(new Date(iso(m.dueDate)!), localToday(now))) : 0 } };
  },
  async issue(org, p) {
    const i = await Issue.findById(p.issueId).lean();
    const x = i ? await Project.findOne({ _id: i.project, taskflowOrganizationId: org }).select('name key lead').lean() : null;
    if (!i || !x) return null;
    return {
      title: `${i.key ?? ''} ${i.title}`.trim(),
      link: `/projects/${x._id}/issues/${i.key ?? i._id}`,
      facts: { ...(await projectFacts(x)), issueId: String(i._id), key: i.key, title: i.title, type: i.type, status: i.status, fromStatus: p.fromStatus ?? null, priority: i.priority, assignee: await person(i.assignee as Id), reporter: await person(i.reporter as Id), dueDate: iso(i.dueDate), changes: p.changedFields ?? [] },
    };
  },
};

async function projectFacts(x: { _id: unknown; name: string; key: string; lead?: unknown }) {
  return { projectId: String(x._id), projectName: x.name, projectKey: x.key, projectLead: await person(x.lead as Id) };
}
async function employeeFacts(e: { _id: unknown; name: string; email?: string; department?: string; designation?: string; level?: string | null; employmentType?: string; status?: string; joinedDate?: Date; exitDate?: Date; userId?: Id; managerId?: unknown }, now: Date) {
  const today = localToday(now);
  return {
    employeeId: String(e._id), employeeName: e.name, email: e.email ?? null, department: e.department ?? null, designation: e.designation ?? null, level: e.level ?? null, employmentType: e.employmentType ?? null, status: e.status,
    joinedDate: iso(e.joinedDate), daysSinceJoining: e.joinedDate ? daysBetween(new Date(iso(e.joinedDate)!), today) : null,
    exitDate: iso(e.exitDate), daysToExit: e.exitDate ? daysBetween(today, new Date(iso(e.exitDate)!)) : null,
    hasAccount: Boolean(e.userId), employee: await person(e.userId), manager: await person(await managerUserIdOf(e)),
  };
}

type Clocked = { firstRespondedAt?: Date; firstResponseDueAt?: Date; resolutionDueAt?: Date; status: string };
/** The SLA deadline a ticket runs into next. */
function slaClock(t: Clocked): { name: string; due: Date } | null {
  if (t.status === 'resolved' || t.status === 'closed') return null;
  const clocks = [
    ...(!t.firstRespondedAt && t.firstResponseDueAt ? [{ name: 'first response', due: new Date(t.firstResponseDueAt) }] : []),
    ...(t.resolutionDueAt ? [{ name: 'resolution', due: new Date(t.resolutionDueAt) }] : []),
  ];
  return clocks.sort((a, b) => a.due.getTime() - b.due.getTime())[0] ?? null;
}

const DEAL = [f('title', 'Deal'), f('value', 'Value', 'number'), f('currency', 'Currency'), f('owner', 'Deal owner', 'person'), ...ACCOUNT, f('quoteTitle', 'Quotation'), f('quoteHours', 'Hours on the quotation', 'number')];
const QUOTE = [f('title', 'Quotation'), f('total', 'Total', 'number'), f('currency', 'Currency'), f('quoteHours', 'Hours on the quotation', 'number'), f('owner', 'Deal owner', 'person'), ...ACCOUNT];
const TICKET = [f('title', 'Subject'), f('status', 'Status'), f('priority', 'Priority'), f('queue', 'Queue'), f('source', 'Source'), f('supportLevel', 'Support level key'), f('assignee', 'Assignee', 'person'), ...ACCOUNT, f('customerVisible', 'Customer can see it', 'yesno')];
const SLA = [f('minutesLeft', 'Minutes left (below 0: breached)', 'number'), f('slaClock', 'Which deadline (first response or resolution)'), f('slaDueAt', 'Due at')];
const INVOICE = [f('number', 'Invoice number'), f('status', 'Status'), f('total', 'Total', 'number'), f('outstanding', 'Outstanding', 'number'), f('currency', 'Currency'), ...ACCOUNT, f('dueDate', 'Due date', 'day'), f('daysOverdue', 'Days overdue', 'number')];
const EMPLOYEE = [f('employeeName', 'Employee'), f('email', 'Email'), f('department', 'Department'), f('designation', 'Job title'), f('level', 'Level'), f('employmentType', 'Employment type'), f('status', 'Status'), f('joinedDate', 'First day', 'day'), f('daysSinceJoining', 'Days since the first day', 'number'), f('hasAccount', 'Has an account', 'yesno'), f('employee', 'The employee', 'person'), f('manager', 'Their manager', 'person')];
const PROJECT = [f('projectName', 'Project'), f('projectKey', 'Project key'), f('projectLead', 'Project lead', 'person')];
const ISSUE = [f('key', 'Issue key'), f('title', 'Title'), f('type', 'Type'), f('status', 'Status'), f('priority', 'Priority'), f('assignee', 'Assignee', 'person'), f('reporter', 'Reporter', 'person'), f('dueDate', 'Due date', 'day'), ...PROJECT];
const MILESTONE = [f('title', 'Milestone'), f('status', 'Status'), f('dueDate', 'Due date', 'day'), f('daysLate', 'Days late', 'number'), ...PROJECT];

const seeDeals = [T.CRM.DEAL.READ, T.CRM.SCOPE.ALL];
const seeLeads = [T.CRM.LEAD.READ, T.CRM.SCOPE.ALL];
const seeQuotes = [T.CRM.QUOTE.READ, T.CRM.SCOPE.ALL];
const seeTickets = [T.SERVICE.TICKET.READ];
const seeInvoices = [T.BILLING.INVOICE.LIST];
const seeEmployees = [T.HR.EMPLOYEE.READ, T.HR.SCOPE.ALL];
const seeProjects = [T.PROJECT.LIST_ALL];

const crm = { module: 'crm', record: 'deal', fields: DEAL, needs: seeDeals } as const;
const quote = { module: 'crm', record: 'quote', fields: QUOTE, needs: seeQuotes } as const;
const ticket = { module: 'service', record: 'ticket', fields: TICKET, needs: seeTickets } as const;
const invoice = { module: 'billing', record: 'invoice', fields: INVOICE, needs: seeInvoices } as const;
const employee = { module: 'hrms', record: 'employee', fields: EMPLOYEE, needs: seeEmployees } as const;
const issue = { module: 'pm', record: 'issue', fields: ISSUE, needs: seeProjects, noisy: true } as const;
const LIMIT = 1000;

export const EVENTS: EventDef[] = [
  { key: 'deal.won', label: 'A deal is won', ...crm },
  { key: 'lead.converted', label: 'A lead is converted', module: 'crm', record: 'lead', fields: [f('title', 'Lead'), f('company', 'Company'), f('source', 'Source'), f('owner', 'Lead owner', 'person')], needs: seeLeads },
  { key: 'quote.sent', label: 'A quotation is sent', ...quote },
  { key: 'quote.accepted', label: 'A quotation is accepted', ...quote },
  { key: 'quote.rejected', label: 'A quotation is rejected', ...quote },
  { key: 'ticket.created', label: 'A ticket is created', ...ticket },
  { key: 'ticket.updated', label: 'A ticket changes', ...ticket, fields: [...TICKET, f('changes', 'What changed', 'list')], noisy: true },
  { key: 'ticket.resolved', label: 'A ticket is resolved', ...ticket },
  {
    key: 'sla.at_risk',
    label: "A ticket's SLA is running out",
    ...ticket,
    fields: [...TICKET, ...SLA],
    hint: 'Looked for every few minutes. Say when it counts as at risk with a condition on the minutes left, for example 60 or less. It runs once for each deadline.',
    async find(org, now) {
      const window = { $gte: new Date(now.getTime() - 7 * DAY), $lte: new Date(now.getTime() + 2 * DAY) };
      const rows = await ServiceTicket.find({ taskflowOrganizationId: org, status: { $nin: ['resolved', 'closed'] }, $or: [{ firstRespondedAt: null, firstResponseDueAt: window }, { resolutionDueAt: window }] })
        .select('status firstRespondedAt firstResponseDueAt resolutionDueAt')
        .sort({ _id: -1 })
        .limit(LIMIT)
        .lean();
      return rows.flatMap((t) => {
        const c = slaClock(t);
        return c ? [{ payload: { ticketId: t._id }, onceKey: `${t._id}:${c.name}:${c.due.toISOString()}` }] : [];
      });
    },
  },
  { key: 'invoice.sent', label: 'An invoice is sent', ...invoice },
  { key: 'invoice.paid', label: 'An invoice is paid', ...invoice },
  { key: 'invoice.payment_recorded', label: 'A payment is recorded', ...invoice },
  { key: 'invoice.payment_reversed', label: 'A payment is reversed or refunded', ...invoice },
  { key: 'invoice.reminder_sent', label: 'A payment reminder is sent to the customer', ...invoice },
  {
    key: 'invoice.overdue',
    label: 'An invoice is overdue',
    ...invoice,
    hint: 'Looked for every few minutes. Add a condition on the days overdue to wait longer. It runs once for each due date.',
    async find(org, now) {
      const rows = await BillingInvoice.find({ taskflowOrganizationId: org, status: { $in: ['sent', 'overdue'] }, dueDate: { $lt: localToday(now) } }).select('dueDate').sort({ dueDate: -1 }).limit(LIMIT).lean();
      return rows.map((i) => ({ payload: { invoiceId: i._id }, onceKey: `${i._id}:${iso(i.dueDate)}` }));
    },
  },
  {
    key: 'employee.joined',
    label: "A new hire's first day comes",
    ...employee,
    hint: 'Runs once, on the first day in their HR record.',
    async find(org, now) {
      // A week back, so a day the server was down is made up for.
      const today = localToday(now);
      const rows = await HrmsEmployee.find({ taskflowOrganizationId: org, status: { $ne: 'terminated' }, archivedAt: null, joinedDate: { $gte: new Date(today.getTime() - 7 * DAY), $lt: new Date(today.getTime() + DAY) } }).select('joinedDate').limit(LIMIT).lean();
      return rows.map((e) => ({ payload: { employeeId: e._id }, onceKey: `${e._id}:${iso(e.joinedDate)}` }));
    },
  },
  {
    key: 'employee.exiting',
    label: 'An employee is leaving',
    ...employee,
    hint: 'Runs once a last day is set. Add a condition on the days until the last day to wait until it is near.',
    fields: [...EMPLOYEE, f('exitDate', 'Last day', 'day'), f('daysToExit', 'Days until the last day', 'number')],
    async find(org, now) {
      const today = localToday(now);
      const rows = await HrmsEmployee.find({ taskflowOrganizationId: org, archivedAt: null, exitDate: { $gte: new Date(today.getTime() - 7 * DAY) } }).select('exitDate').limit(LIMIT).lean();
      return rows.map((e) => ({ payload: { employeeId: e._id }, onceKey: `${e._id}:${iso(e.exitDate)}` }));
    },
  },
  { key: 'leave.approved', label: 'Leave is approved', module: 'hrms', record: 'leave', needs: [...seeEmployees, T.HR.LEAVE.READ], fields: [...EMPLOYEE, f('leaveType', 'Leave type'), f('days', 'Days', 'number'), f('startDate', 'From', 'day'), f('endDate', 'To', 'day')] },
  { key: 'project.created', label: 'A project is created', module: 'pm', record: 'project', needs: seeProjects, fields: [...PROJECT, ...ACCOUNT] },
  {
    key: 'milestone.missed',
    label: 'A milestone is missed',
    module: 'pm',
    record: 'milestone',
    needs: seeProjects,
    fields: MILESTONE,
    hint: 'Runs once for each due date that passes while the milestone is not done.',
    async find(org, now) {
      const today = localToday(now);
      const projects = await Project.find({ taskflowOrganizationId: org, archived: { $ne: true } }).distinct('_id');
      const rows = await Milestone.find({ project: { $in: projects }, status: { $nin: ['completed', 'closed', 'done'] }, dueDate: { $lt: today, $gte: new Date(today.getTime() - 90 * DAY) } }).select('dueDate').limit(LIMIT).lean();
      return rows.map((m) => ({ payload: { milestoneId: m._id }, onceKey: `${m._id}:${iso(m.dueDate)}` }));
    },
  },
  { key: 'issue.created', label: 'An issue is created', ...issue },
  { key: 'issue.updated', label: 'An issue changes', ...issue, fields: [...ISSUE, f('changes', 'Changed fields', 'list')] },
  { key: 'issue.status_changed', label: "An issue's status changes", ...issue, fields: [...ISSUE, f('fromStatus', 'Previous status')] },
];

export const eventDef = (key: string) => EVENTS.find((e) => e.key === key);
export const loadFacts = (def: EventDef, org: mongoose.Types.ObjectId, payload: Payload, now = new Date()) => LOADERS[def.record](org, payload, now);

/** The record behind a run as it is now, keeping what only the event knew (what changed). */
export async function refreshFacts(def: EventDef, org: mongoose.Types.ObjectId, facts: Facts): Promise<Facts> {
  const now = await loadFacts(def, org, { ...facts, changedFields: facts.changes });
  return now ? now.facts : facts;
}

/** The record an event is about, for "once per record". */
export const recordKey = (def: EventDef, facts: Facts) => `${def.record}:${String(facts[`${def.record}Id`])}`;

/** Other records each kind of event leads to, so an action can tell whether it fits the event. */
const IDS: Record<RecordKind, string[]> = {
  deal: ['dealId', 'accountId', 'projectId'],
  lead: ['leadId', 'dealId'],
  quote: ['quoteId', 'dealId', 'accountId'],
  ticket: ['ticketId', 'accountId'],
  invoice: ['invoiceId', 'accountId', 'projectId'],
  employee: ['employeeId'],
  leave: ['leaveId', 'employeeId'],
  project: ['projectId', 'accountId'],
  milestone: ['milestoneId', 'projectId'],
  issue: ['issueId', 'projectId'],
};
export const leadsTo = (def: EventDef, id: string) => IDS[def.record].includes(id);

/** Latest records of the kind, to try an automation on before its event has ever happened. */
export async function sampleRecords(def: EventDef, org: mongoose.Types.ObjectId, now = new Date()): Promise<Payload[]> {
  if (def.find) return (await def.find(org, now)).slice(0, 5).map((x) => x.payload);
  const mine = { taskflowOrganizationId: org };
  const ids = async (model: mongoose.Model<any>, filter: object, key: string) => (await model.find(filter).sort({ _id: -1 }).limit(5).select('_id').lean()).map((r) => ({ [key]: (r as { _id: unknown })._id }));
  switch (def.record) {
    case 'deal': return ids(CrmDeal, { ...mine, status: 'won' }, 'dealId');
    case 'lead': return ids(CrmLead, mine, 'leadId');
    case 'quote': return ids(CrmQuote, mine, 'quoteId');
    case 'ticket': return ids(ServiceTicket, mine, 'ticketId');
    case 'invoice': return ids(BillingInvoice, mine, 'invoiceId');
    case 'employee': return ids(HrmsEmployee, mine, 'employeeId');
    case 'leave': return ids(HrmsLeaveRequest, { ...mine, status: 'approved' }, 'leaveId');
    case 'project': return ids(Project, mine, 'projectId');
    case 'milestone': return [];
    case 'issue': return ids(Issue, { project: { $in: await Project.find(mine).distinct('_id') } }, 'issueId');
  }
}
