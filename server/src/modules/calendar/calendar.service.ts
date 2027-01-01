import { ApiError } from '../../utils/ApiError';
import { checkPickValue } from '../core/pickLists';
import { EVENT_KIND_LIST } from './calendarPickLists';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CalendarEvent } from './models/calendarEvent.model';
import { CrmActivity } from '../crm/models/crmActivity.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { BillingSubscription } from '../billing/models/billingSubscription.model';
import { FULL_CONTRACT_ACCESS, contractAccessOf, contractFilter, seesNoContracts } from '../contracts/contractAccess';
import mongoose from 'mongoose';
import { getPlatformEnabledModules } from '../core/core.service';
import { isModuleEnabled } from '../../shared/constants/moduleAccess';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { crmReachOf } from '../crm/crmScope';
import { activityReachFilter } from '../crm/activities/activities.service';

function asDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export type UnifiedEvent = {
  id: string;
  source: 'calendar' | 'activity' | 'contract_renewal' | 'ticket_sla' | 'subscription';
  kind: string;
  title: string;
  start: Date;
  end?: Date;
  allDay: boolean;
  editable: boolean;
  link?: string;
  meta?: Record<string, unknown>;
};

// ── Manual events CRUD ──────────────────────────────────────────────────────

export async function listEvents(
  workspaceId: string | null | undefined,
  query: { kind?: string; from?: string; to?: string } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (query.kind) filter.kind = query.kind;
  const from = asDate(query.from);
  const to = asDate(query.to);
  if (from || to) filter.start = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  return CalendarEvent.find(filter).populate('accountId', 'name').populate('ownerId', 'name').sort({ start: 1 }).lean();
}

export async function createEvent(workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!input.title || !String(input.title).trim()) throw new ApiError(400, 'Title is required');
  const start = asDate(input.start);
  if (!start) throw new ApiError(400, 'Start date is required');
  const kind = (await checkPickValue(orgId, EVENT_KIND_LIST, input.kind ?? 'meeting')) ?? 'meeting';
  const doc = await CalendarEvent.create({
    taskflowOrganizationId: toOrgOid(orgId),
    title: String(input.title).trim(),
    kind,
    start,
    end: asDate(input.end),
    allDay: Boolean(input.allDay),
    location: input.location,
    meetingUrl: input.meetingUrl,
    accountId: input.accountId || undefined,
    dealId: input.dealId || undefined,
    projectId: input.projectId || undefined,
    attendeeIds: Array.isArray(input.attendeeIds) ? input.attendeeIds : [],
    ownerId: userId || undefined,
    notes: input.notes,
  });
  return doc.toObject();
}

export async function updateEvent(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const ev = await CalendarEvent.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!ev) throw new ApiError(404, 'Event not found');
  if ('kind' in input) input = { ...input, kind: (await checkPickValue(orgId, EVENT_KIND_LIST, input.kind, ev.kind)) ?? ev.kind };
  const fields = ['title', 'kind', 'location', 'meetingUrl', 'accountId', 'dealId', 'projectId', 'notes'] as const;
  for (const key of fields) if (key in input) (ev as unknown as Record<string, unknown>)[key] = input[key] === '' ? undefined : input[key];
  if ('start' in input) ev.start = asDate(input.start) ?? ev.start;
  if ('end' in input) ev.end = asDate(input.end);
  if ('allDay' in input) ev.allDay = Boolean(input.allDay);
  if ('attendeeIds' in input && Array.isArray(input.attendeeIds)) ev.attendeeIds = input.attendeeIds as never;
  await ev.save();
  return ev.toObject();
}

export async function deleteEvent(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const deleted = await CalendarEvent.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'Event not found');
  return { deleted: true };
}

// ── Unified feed (aggregates dated items across modules) ─────────────────────

/** Who is looking: contract renewals and notice deadlines follow their contract access (AUT-293). */
export type FeedViewer = { userId: string; permissions: string[] };

/**
 * Which other modules' dates a viewer sees in the feed (AUT-397): CRM activities with an activity permission,
 * narrowed to their CRM record scope; ticket SLA deadlines with a ticket permission; subscriptions with a
 * subscription permission. Each also needs its module on in the workspace.
 */
async function feedSources(orgOid: mongoose.Types.ObjectId, orgId: string, viewer: FeedViewer) {
  const perms = viewer.permissions ?? [];
  const modules = await getPlatformEnabledModules(orgId);
  const has = (...codes: string[]) => codes.some((c) => userHasPermission(perms, c));
  const A = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.ACTIVITY;
  const T = TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.TICKET;
  const S = TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING.SUBSCRIPTION;
  let activities: Record<string, unknown> | null = null;
  if (isModuleEnabled('crm', modules) && has(A.LIST, A.READ)) {
    activities = await activityReachFilter(orgOid, { reach: await crmReachOf(orgOid, viewer), userId: viewer.userId });
  }
  return {
    activities,
    tickets: isModuleEnabled('service', modules) && has(T.LIST, T.READ),
    subscriptions: isModuleEnabled('billing', modules) && has(S.LIST, S.MANAGE),
  };
}

export async function getUnifiedFeed(
  workspaceId: string | null | undefined,
  query: { from?: string; to?: string } = {},
  viewer?: FeedViewer
): Promise<UnifiedEvent[]> {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const from = asDate(query.from) ?? new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1);
  const to = asDate(query.to) ?? new Date(new Date().getFullYear(), new Date().getMonth() + 2, 0);

  // Without a viewer (internal callers) every contract counts; with one, only the contracts the contracts list
  // would show them, by kind and CRM record scope, and none at all without a contract permission.
  const access = viewer ? await contractAccessOf(orgOid, viewer) : FULL_CONTRACT_ACCESS;
  const contractConds = seesNoContracts(access) ? null : await contractFilter(orgId, access);
  const contractsWhere = (extra: Record<string, unknown>) =>
    contractConds === null
      ? null
      : CrmContract.find({ taskflowOrganizationId: orgOid, ...extra, $and: [{}, ...contractConds] }).populate('accountId', 'name').lean();

  // CRM follow-ups, ticket SLA deadlines and subscriptions follow their own module's access, like contracts (AUT-397).
  const sees = viewer ? await feedSources(orgOid, orgId, viewer) : { activities: {}, tickets: true, subscriptions: true };

  const [events, activities, contracts, tickets, subscriptions, noticeDeadlines] = await Promise.all([
    CalendarEvent.find({ taskflowOrganizationId: orgOid, start: { $gte: from, $lte: to } }).populate('accountId', 'name').lean(),
    sees.activities
      ? CrmActivity.find({ taskflowOrganizationId: orgOid, dueAt: { $gte: from, $lte: to }, completedAt: { $exists: false }, ...sees.activities }).lean()
      : [],
    contractsWhere({ renewalDate: { $gte: from, $lte: to }, status: 'active' }) ?? [],
    sees.tickets
      ? ServiceTicket.find({
          taskflowOrganizationId: orgOid,
          resolutionDueAt: { $gte: from, $lte: to },
          status: { $nin: ['resolved', 'closed'] },
        }).lean()
      : [],
    sees.subscriptions
      ? BillingSubscription.find({ taskflowOrganizationId: orgOid, nextBillingDate: { $gte: from, $lte: to }, status: 'active' }).populate('accountId', 'name').lean()
      : [],
    // The last day to cancel or renegotiate a contract with a notice period (AUT-139).
    contractsWhere({ noticeDeadline: { $gte: from, $lte: to }, noticePeriodDays: { $gt: 0 }, status: 'active' }) ?? [],
  ]);

  const feed: UnifiedEvent[] = [];

  for (const e of events) {
    feed.push({
      id: `event-${e._id}`,
      source: 'calendar',
      kind: e.kind,
      title: e.title,
      start: e.start,
      end: e.end,
      allDay: e.allDay,
      editable: true,
      meta: { account: (e.accountId as unknown as { name?: string })?.name, location: e.location, meetingUrl: e.meetingUrl },
    });
  }
  for (const a of activities) {
    feed.push({
      id: `activity-${a._id}`,
      source: 'activity',
      kind: a.type,
      title: `${a.type === 'demo' ? 'Demo' : a.type === 'meeting' ? 'Meeting' : 'Follow-up'}: ${a.subject}`,
      start: a.dueAt as Date,
      allDay: false,
      editable: false,
      link: '/crm/activities',
    });
  }
  for (const c of contracts) {
    feed.push({
      id: `contract-${c._id}`,
      source: 'contract_renewal',
      kind: 'renewal',
      title: `Renewal: ${c.title}`,
      start: c.renewalDate as Date,
      allDay: true,
      editable: false,
      link: '/contracts/renewals',
      meta: { account: (c.accountId as unknown as { name?: string })?.name, value: c.value, currency: c.currency },
    });
  }
  for (const c of noticeDeadlines) {
    feed.push({
      id: `contract-notice-${c._id}`,
      source: 'contract_renewal',
      kind: 'notice_deadline',
      title: `Notice deadline: ${c.title}`,
      start: c.noticeDeadline as Date,
      allDay: true,
      editable: false,
      link: `/contracts/${c._id}`,
      meta: { account: (c.accountId as unknown as { name?: string })?.name, value: c.value, currency: c.currency },
    });
  }
  for (const t of tickets) {
    feed.push({
      id: `ticket-${t._id}`,
      source: 'ticket_sla',
      kind: 'sla',
      title: `SLA due: ${t.subject}`,
      start: t.resolutionDueAt as Date,
      allDay: false,
      editable: false,
      link: '/service/tickets',
      meta: { priority: t.priority },
    });
  }
  for (const s of subscriptions) {
    feed.push({
      id: `sub-${s._id}`,
      source: 'subscription',
      kind: 'billing',
      title: `Billing: ${s.name}`,
      start: s.nextBillingDate as Date,
      allDay: true,
      editable: false,
      link: '/billing/subscriptions',
      meta: { account: (s.accountId as unknown as { name?: string })?.name, amount: s.amount, currency: s.currency },
    });
  }

  return feed.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
}

export async function getCalendarDashboard(workspaceId: string | null | undefined, viewer?: FeedViewer) {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const to = new Date(now.getFullYear(), now.getMonth() + 2, 0);
  const feed = await getUnifiedFeed(workspaceId, { from: from.toISOString(), to: to.toISOString() }, viewer);

  const in7 = new Date();
  in7.setDate(in7.getDate() + 7);
  const upcoming = feed.filter((e) => new Date(e.start) >= now).slice(0, 12);

  const bySource = ['calendar', 'activity', 'contract_renewal', 'ticket_sla', 'subscription'].map((s) => ({
    name: s.replace('_', ' '),
    value: feed.filter((e) => e.source === s).length,
  }));

  // events per day for next 14 days
  const byDay: { day: string; count: number }[] = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(now);
    d.setDate(now.getDate() + i);
    const key = d.toISOString().slice(0, 10);
    byDay.push({
      day: key.slice(5),
      count: feed.filter((e) => new Date(e.start).toISOString().slice(0, 10) === key).length,
    });
  }

  return {
    counts: {
      total: feed.length,
      thisWeek: feed.filter((e) => new Date(e.start) >= now && new Date(e.start) <= in7).length,
      meetings: feed.filter((e) => e.source === 'calendar').length,
      renewals: feed.filter((e) => e.source === 'contract_renewal').length,
      slaDue: feed.filter((e) => e.source === 'ticket_sla').length,
    },
    bySource,
    byDay,
    upcoming,
  };
}
