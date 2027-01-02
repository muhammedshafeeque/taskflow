import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { endOrphanBookings } from '../resources/projectBookings';
import { purgeOldApplications } from '../hrms/candidateRetention.service';
import { expireReservations } from '../crm/simulator/reservations';
import { runControlGuard } from '../guard/guard.jobs';
import { runRiskRadar } from '../radar/radar.jobs';
import { processDueRuns, scanEvents } from '../automations/automations.engine';
import { localToday } from '../hrms/attendanceDay';
import { closeDueExits } from '../hrms/exit.service';
import { draftScheduledReports } from '../projects/statusReports.service';
import { runPermissionExceptions } from '../users/exceptions.service';
import { applyDueJobChanges } from '../hrms/jobChange.service';
import { syncAllMailAccounts } from '../mail/mailSync.service';
import { HrmsSettings } from '../hrms/models/hrmsPolicy.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { WorkLog } from '../workLogs/workLog.model';
import { TimesheetSubmission, weekStartOf } from '../workLogs/timesheetApproval';
import mongoose from 'mongoose';
import { Issue } from '../issues/issue.model';
import { Project } from '../projects/project.model';
import { getClosedStatusNamesFromStatuses } from '../projects/statusClassification';
import { Milestone } from '../milestones/milestone.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmActivity } from '../crm/models/crmActivity.model';
import { CrmContract } from '../crm/models/crmContract.model';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { Asset } from '../assets/models/asset.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { COVERAGE_REMINDER_DAYS, coverageBucket } from '../assets/assetMath';
import { CmdbCi } from '../assets/cmdb/cmdb.models';
import { BillingSubscription } from '../billing/models/billingSubscription.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { autoInvoiceOn, emailInvoice, generateSubscriptionInvoice } from '../billing/billing.service';
import { BillingSettings } from '../billing/models/billingSettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { notifyUser, type NotifyUserParams } from '../notifications/notificationDispatch.service';
import { claimReminder, ReminderLog } from './reminderLog.model';
import { CrmContractSettings } from '../crm/models/crmContractSettings.model';
import { cleanReminderDays, DEFAULT_RENEWAL_REMINDER_DAYS, noticeDeadlineOf, reminderBucket } from '../crm/contracts/contractRenewalDates';
import { autoEscalate } from '../service-desk/escalation.service';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BATCH = 500;

type Id = mongoose.Types.ObjectId | string | null | undefined;

function day(d: Date | string | undefined | null): string {
  return d ? new Date(d).toISOString().slice(0, 10) : 'none';
}

function fmtDate(d: Date | string | undefined | null): string {
  return d ? new Date(d).toDateString() : '';
}

/** Send to each distinct user once; failures are logged, never thrown. */
async function notifyMany(userIds: Id[], params: Omit<NotifyUserParams, 'userId'>): Promise<void> {
  const unique = [...new Set(userIds.filter(Boolean).map(String))];
  await Promise.all(
    unique.map((userId) =>
      notifyUser({ ...params, userId }).catch((err) => console.error('reminder notify failed', err))
    )
  );
}

const adminCache = new Map<string, { at: number; ids: string[] }>();

/** Workspace admins — the fallback audience for records without an owner. */
async function orgAdmins(orgId: Id): Promise<string[]> {
  if (!orgId) return [];
  const key = String(orgId);
  const hit = adminCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.ids;
  const rows = await OrganizationMember.find({ organization: orgId, role: 'org_admin', status: 'active' })
    .select('user')
    .lean();
  const ids = rows.map((r) => String(r.user));
  adminCache.set(key, { at: Date.now(), ids });
  return ids;
}

// ── Project management ────────────────────────────────────────────────────

async function closedStatusesByProject(projectIds: Id[]): Promise<{ closed: Map<string, Set<string>>; orgOf: Map<string, string> }> {
  const projects = await Project.find({ _id: { $in: projectIds } })
    .select('statuses taskflowOrganizationId')
    .lean();
  const closed = new Map<string, Set<string>>();
  const orgOf = new Map<string, string>();
  for (const p of projects) {
    closed.set(String(p._id), new Set(getClosedStatusNamesFromStatuses(p.statuses)));
    if (p.taskflowOrganizationId) orgOf.set(String(p._id), String(p.taskflowOrganizationId));
  }
  return { closed, orgOf };
}

export async function remindIssueDueDates(now = new Date()): Promise<number> {
  // Each workspace sets its own timing (AUT-242); one query covers the widest, then each issue is checked against its own.
  const tunings = await allReminderTunings();
  const issues = await Issue.find({
    assignee: { $exists: true, $ne: null },
    dueDate: { $gte: new Date(now.getTime() - tunings.widest('issue_due', 'overdueDays') * DAY), $lte: new Date(now.getTime() + tunings.widest('issue_due', 'dueSoonDays') * DAY) },
  })
    .select('title key status assignee project dueDate')
    .limit(BATCH * 4)
    .lean();
  if (!issues.length) return 0;

  const { closed, orgOf } = await closedStatusesByProject([...new Set(issues.map((i) => String(i.project)))]);
  let sent = 0;
  for (const issue of issues) {
    if (closed.get(String(issue.project))?.has(issue.status)) continue;
    const t = tunings.of(orgOf.get(String(issue.project)));
    if (!t.enabled('issue_due')) continue;
    const due = new Date(issue.dueDate as Date).getTime();
    if (due > now.getTime() + t.param('issue_due', 'dueSoonDays') * DAY || due < now.getTime() - t.param('issue_due', 'overdueDays') * DAY) continue;
    const overdue = new Date(issue.dueDate as Date) < now;
    const kind = overdue ? 'task_overdue' : 'task_due_soon';
    if (!(await claimReminder(kind, `${issue._id}:${day(issue.dueDate)}`))) continue;
    const label = issue.key ? `${issue.key} ${issue.title}` : issue.title;
    await notifyMany([issue.assignee], {
      eventKey: kind,
      title: overdue ? `Overdue: ${label}` : `Due soon: ${label}`,
      body: `${overdue ? 'Was due' : 'Due'} ${fmtDate(issue.dueDate)} · status ${issue.status}`,
      link: `/projects/${issue.project}/issues/${issue.key ?? issue._id}`,
      metadata: { issueId: String(issue._id), projectId: String(issue.project) },
    });
    sent++;
  }
  return sent;
}

export async function remindMilestones(now = new Date()): Promise<number> {
  const tunings = await allReminderTunings();
  const milestones = await Milestone.find({
    status: { $nin: ['completed', 'closed', 'done'] },
    dueDate: { $gte: now, $lte: new Date(now.getTime() + tunings.widest('milestone_due', 'dueSoonDays') * DAY) },
  })
    .select('name project dueDate')
    .limit(BATCH)
    .lean();
  let sent = 0;
  for (const m of milestones) {
    const project = await Project.findById(m.project).select('lead name taskflowOrganizationId').lean();
    const t = tunings.of(project?.taskflowOrganizationId);
    if (!t.enabled('milestone_due') || new Date(m.dueDate as Date).getTime() > now.getTime() + t.param('milestone_due', 'dueSoonDays') * DAY) continue;
    if (!(await claimReminder('milestone_due_soon', `${m._id}:${day(m.dueDate)}`))) continue;
    await notifyMany([project?.lead], {
      eventKey: 'milestone_due_soon',
      title: `Milestone due soon: ${m.name}`,
      body: `${project?.name ?? 'Project'} · due ${fmtDate(m.dueDate)}`,
      link: `/projects/${m.project}/roadmap`,
      metadata: { milestoneId: String(m._id), projectId: String(m.project) },
    });
    sent++;
  }
  return sent;
}

/** Tells webhooks about a milestone whose date passed while it was not done, once for each due date (AUT-105). */
export async function reportMissedMilestones(now = new Date()): Promise<number> {
  const today = localToday(now);
  const tunings = await allReminderTunings();
  const rows = await Milestone.find({ status: { $nin: ['completed', 'closed', 'done'] }, dueDate: { $lt: today, $gte: new Date(today.getTime() - tunings.widest('milestone_missed', 'lookbackDays') * DAY) } }).select('name project dueDate').limit(BATCH).lean();
  let told = 0;
  for (const m of rows) {
    const project = await Project.findById(m.project).select('taskflowOrganizationId key archived').lean();
    const t = tunings.of(project?.taskflowOrganizationId);
    if (!t.enabled('milestone_missed') || new Date(m.dueDate as Date).getTime() < today.getTime() - t.param('milestone_missed', 'lookbackDays') * DAY) continue;
    if (!project?.taskflowOrganizationId || project.archived || !(await claimReminder('milestone_missed', `${m._id}:${day(m.dueDate)}`))) continue;
    emitWorkspaceEvent(String(project.taskflowOrganizationId), 'milestone.missed', { milestoneId: String(m._id), name: m.name, projectId: String(m.project), projectKey: project.key, dueDate: m.dueDate });
    told++;
  }
  return told;
}

// ── Service desk SLA ──────────────────────────────────────────────────────

const MINUTE = 60 * 1000;

export async function remindSla(now = new Date()): Promise<number> {
  // How long before a target the warning goes out is set per workspace (AUT-242); breaches are always sent.
  const tunings = await allReminderTunings();
  const horizon = new Date(now.getTime() + tunings.widest('sla_warning', 'warnMinutes') * MINUTE);
  const tickets = await ServiceTicket.find({
    status: { $nin: ['resolved', 'closed'] },
    $or: [
      { firstRespondedAt: null, firstResponseDueAt: { $lte: horizon } },
      { resolutionDueAt: { $lte: horizon } },
    ],
  })
    .select('subject taskflowOrganizationId assigneeId firstResponseDueAt firstRespondedAt resolutionDueAt priority')
    .limit(BATCH)
    .lean();

  let sent = 0;
  for (const t of tickets) {
    const tuning = tunings.of(t.taskflowOrganizationId);
    const ownHorizon = new Date(now.getTime() + tuning.param('sla_warning', 'warnMinutes') * MINUTE);
    const checks: Array<{ what: 'response' | 'resolution'; due?: Date | null }> = [
      { what: 'response', due: t.firstRespondedAt ? null : t.firstResponseDueAt },
      { what: 'resolution', due: t.resolutionDueAt },
    ];
    for (const { what, due } of checks) {
      if (!due || new Date(due) > ownHorizon) continue;
      const breached = new Date(due) <= now;
      if (!breached && !tuning.enabled('sla_warning')) continue;
      const kind = breached ? 'sla_breached' : 'sla_breach_warning';
      if (!(await claimReminder(kind, `${t._id}:${what}:${new Date(due).toISOString()}`))) continue;
      if (!breached) emitWorkspaceEvent(String(t.taskflowOrganizationId), 'sla.at_risk', { ticketId: String(t._id), subject: t.subject, priority: t.priority, clock: what, dueAt: due });
      const audience: Id[] = t.assigneeId ? [t.assigneeId] : await orgAdmins(t.taskflowOrganizationId);
      // Breaches also go to admins so an unattended queue gets noticed.
      if (breached && t.assigneeId) audience.push(...(await orgAdmins(t.taskflowOrganizationId)));
      await notifyMany(audience, {
        eventKey: kind,
        title: breached ? `SLA breached (${what}): ${t.subject}` : `SLA at risk (${what}): ${t.subject}`,
        body: `${t.priority} priority · ${what} due ${new Date(due).toLocaleString()}`,
        link: `/service/tickets?ticket=${t._id}`,
        metadata: { ticketId: String(t._id) },
      });
      sent++;
    }
  }
  return sent;
}

// ── CRM ───────────────────────────────────────────────────────────────────

export async function remindCrmFollowUps(now = new Date()): Promise<number> {
  const tunings = await allReminderTunings();
  const soon = new Date(now.getTime() + tunings.widest('crm_follow_up', 'beforeMinutes') * MINUTE);
  const weekAgo = new Date(now.getTime() - tunings.widest('crm_follow_up', 'lateDays') * DAY);
  // Inside the widest window, each record is checked against its own workspace's timing.
  const inWindow = (orgId: unknown, at: Date | null | undefined) => {
    const t = tunings.of(orgId);
    if (!at || !t.enabled('crm_follow_up')) return false;
    const ms = new Date(at).getTime();
    return ms <= now.getTime() + t.param('crm_follow_up', 'beforeMinutes') * MINUTE && ms >= now.getTime() - t.param('crm_follow_up', 'lateDays') * DAY;
  };
  const [leads, activities] = await Promise.all([
    CrmLead.find({
      status: { $nin: ['converted', 'unqualified'] },
      assigneeId: { $exists: true, $ne: null },
      nextFollowUpAt: { $gte: weekAgo, $lte: soon },
    })
      .select('title companyName assigneeId nextFollowUpAt taskflowOrganizationId')
      .limit(BATCH)
      .lean(),
    CrmActivity.find({
      completedAt: null,
      dueAt: { $gte: weekAgo, $lte: soon },
    })
      .select('subject type assigneeId createdBy dueAt relatedType relatedId taskflowOrganizationId')
      .limit(BATCH)
      .lean(),
  ]);

  let sent = 0;
  for (const lead of leads) {
    if (!inWindow(lead.taskflowOrganizationId, lead.nextFollowUpAt as Date)) continue;
    if (!(await claimReminder('crm_follow_up_due', `lead:${lead._id}:${new Date(lead.nextFollowUpAt as Date).toISOString()}`))) continue;
    await notifyMany([lead.assigneeId], {
      eventKey: 'crm_follow_up_due',
      title: `Follow up: ${lead.title}`,
      body: `${lead.companyName ? `${lead.companyName} · ` : ''}due ${new Date(lead.nextFollowUpAt as Date).toLocaleString()}`,
      link: `/crm/leads/${lead._id}`,
      metadata: { leadId: String(lead._id) },
    });
    sent++;
  }
  for (const a of activities) {
    if (!inWindow(a.taskflowOrganizationId, a.dueAt as Date)) continue;
    if (!(await claimReminder('crm_follow_up_due', `activity:${a._id}:${new Date(a.dueAt as Date).toISOString()}`))) continue;
    await notifyMany([a.assigneeId ?? a.createdBy], {
      eventKey: 'crm_follow_up_due',
      title: `${a.type.replace('_', ' ')} due: ${a.subject}`,
      body: `Due ${new Date(a.dueAt as Date).toLocaleString()}`,
      link: a.relatedType === 'lead' ? `/crm/leads/${a.relatedId}` : '/crm/follow-ups',
      metadata: { activityId: String(a._id) },
    });
    sent++;
  }
  return sent;
}

export async function remindStaleDeals(now = new Date()): Promise<number> {
  const tunings = await allReminderTunings();
  // The shortest stale time in use, so every workspace's stale deals are in the query; each is then checked.
  const shortest = tunings.shortest('crm_stale_deal', 'staleDays');
  const deals = await CrmDeal.find({
    status: 'open',
    ownerId: { $exists: true, $ne: null },
    updatedAt: { $lt: new Date(now.getTime() - shortest * DAY) },
  })
    .select('title ownerId updatedAt value currency taskflowOrganizationId')
    .limit(BATCH)
    .lean();
  let sent = 0;
  for (const d of deals) {
    const t = tunings.of(d.taskflowOrganizationId);
    if (!t.enabled('crm_stale_deal') || new Date(d.updatedAt as Date).getTime() >= now.getTime() - t.param('crm_stale_deal', 'staleDays') * DAY) continue;
    // Once per deal per period of inactivity; touching the deal resets the key.
    if (!(await claimReminder('crm_deal_stale', `${d._id}:${day(d.updatedAt)}`))) continue;
    await notifyMany([d.ownerId], {
      eventKey: 'crm_deal_stale',
      title: `Stale deal: ${d.title}`,
      body: `No activity since ${fmtDate(d.updatedAt)} · ${d.currency} ${d.value}`,
      link: '/crm/deals',
      metadata: { dealId: String(d._id) },
    });
    sent++;
  }
  return sent;
}

// ── Renewals ──────────────────────────────────────────────────────────────


export async function remindRenewals(now = new Date()): Promise<number> {
  // Contract reminders count back from the notice deadline, with lead times set per workspace (AUT-139).
  const settingsRows = await CrmContractSettings.find({ renewalReminderDays: { $exists: true } }).select('taskflowOrganizationId renewalReminderDays').lean();
  const leadByOrg = new Map(settingsRows.map((r) => [String(r.taskflowOrganizationId), cleanReminderDays(r.renewalReminderDays)]));
  const maxLead = Math.max(30, ...[...leadByOrg.values()].map((d) => d[0] ?? 0));
  const contractHorizon = new Date(now.getTime() + maxLead * DAY);
  const tunings = await allReminderTunings();
  const horizon = new Date(now.getTime() + tunings.widestDays('licence_renewal') * DAY);
  const [contracts, licenses] = await Promise.all([
    CrmContract.find({
      status: 'active',
      $or: [
        // A deadline is a whole day, so it still counts on the day itself.
        { noticeDeadline: { $gte: new Date(now.getTime() - DAY), $lte: contractHorizon } },
        // Contracts saved before notice deadlines were kept.
        { noticeDeadline: { $exists: false }, renewalDate: { $gte: now, $lte: contractHorizon } },
        { noticeDeadline: { $exists: false }, endDate: { $gte: now, $lte: contractHorizon } },
      ],
    })
      .select('title taskflowOrganizationId dealId renewalOwnerId renewalDate endDate noticePeriodDays noticeDeadline autoRenew value currency')
      .sort({ noticeDeadline: 1 })
      .limit(BATCH)
      .lean(),
    AssetLicense.find({ status: 'active', renewalDate: { $gte: now, $lte: horizon } })
      .select('name vendor taskflowOrganizationId renewalDate seatsTotal seatCost currency')
      .limit(BATCH)
      .lean(),
  ]);

  let sent = 0;
  for (const c of contracts) {
    const leadDays = leadByOrg.get(String(c.taskflowOrganizationId)) ?? DEFAULT_RENEWAL_REMINDER_DAYS;
    const hasNotice = Number(c.noticePeriodDays) > 0;
    const deadline = c.noticeDeadline ? new Date(c.noticeDeadline) : hasNotice ? noticeDeadlineOf(c) : c.renewalDate || c.endDate ? new Date((c.renewalDate ?? c.endDate) as Date) : null;
    if (!deadline) continue;
    const bucket = reminderBucket(deadline, now, leadDays);
    if (bucket === null) continue;
    if (!(await claimReminder('contract_renewal_due', `${c._id}:${day(deadline)}:${bucket}`))) continue;
    const deal = c.dealId ? await CrmDeal.findById(c.dealId).select('ownerId').lean() : null;
    const audience = [c.renewalOwnerId, deal?.ownerId, ...(await orgAdmins(c.taskflowOrganizationId))];
    const when = bucket === 0 ? 'today' : `${bucket} day${bucket > 1 ? 's' : ''}`;
    const renews = c.renewalDate ?? c.endDate;
    await notifyMany(audience, {
      eventKey: 'contract_renewal_due',
      title: hasNotice
        ? `Notice deadline: ${c.title}`
        : `${c.autoRenew ? 'Contract auto-renews' : 'Contract renewal due'}: ${c.title}`,
      body: hasNotice
        ? `Last day to cancel or renegotiate is ${fmtDate(deadline)} (${when}), ${c.noticePeriodDays} days before it ${c.autoRenew ? 'auto-renews' : 'renews'} on ${fmtDate(renews)} · ${c.currency} ${c.value}`
        : `${fmtDate(deadline)} (${when}) · ${c.currency} ${c.value}`,
      link: `/contracts/${c._id}`,
      metadata: { contractId: String(c._id) },
    });
    sent++;
  }
  for (const l of licenses) {
    const date = new Date(l.renewalDate as Date);
    // Days before renewal are set per workspace (AUT-242); the claim key holds the date and bucket, so changing them never sends twice for one bucket.
    const t = tunings.of(l.taskflowOrganizationId);
    if (!t.enabled('licence_renewal')) continue;
    const bucket = dayBucket(date, now, t.days('licence_renewal'));
    if (bucket === null) continue;
    if (!(await claimReminder('license_renewal_due', `${l._id}:${day(date)}:${bucket}`))) continue;
    await notifyMany(await orgAdmins(l.taskflowOrganizationId), {
      eventKey: 'license_renewal_due',
      title: `License renewal: ${l.name}`,
      body: `${l.vendor ? `${l.vendor} · ` : ''}renews ${fmtDate(date)} · ${l.seatsTotal} seats`,
      link: '/assets/licenses',
      metadata: { licenseId: String(l._id) },
    });
    sent++;
  }
  return sent;
}

/**
 * Warranty and AMC end dates, 30 and 7 days ahead (AUT-206). They go to the asset's owner team (its lead and members);
 * an asset without an owner team goes to the person it is assigned to and the workspace admins. Retired assets are skipped.
 */
export async function remindAssetCoverage(now = new Date()): Promise<number> {
  const horizon = new Date(now.getTime() + Math.max(...COVERAGE_REMINDER_DAYS) * DAY);
  const assets = await Asset.find({
    status: { $nin: ['retired', 'disposed'] },
    $or: [{ warrantyExpiry: { $gte: now, $lte: horizon } }, { amcExpiry: { $gte: now, $lte: horizon } }],
  })
    .select('name assetTag taskflowOrganizationId ownerTeamId assignedUserId warrantyExpiry amcExpiry')
    .limit(BATCH)
    .lean();
  const teamIds = [...new Set(assets.map((a) => a.ownerTeamId).filter(Boolean).map(String))];
  const teams = teamIds.length ? await ResourceTeam.find({ _id: { $in: teamIds } }).select('leadId memberIds').lean() : [];
  const teamAudience = new Map(teams.map((t) => [String(t._id), [t.leadId, ...(t.memberIds ?? [])] as Id[]]));
  let sent = 0;
  for (const a of assets) {
    for (const field of ['warrantyExpiry', 'amcExpiry'] as const) {
      const ends = a[field];
      if (!ends) continue;
      const bucket = coverageBucket(ends, now);
      if (bucket === null) continue;
      const kind = field === 'warrantyExpiry' ? 'Warranty' : 'AMC';
      if (!(await claimReminder('asset_coverage_due', `${a._id}:${field}:${day(ends)}:${bucket}`))) continue;
      const team = a.ownerTeamId ? teamAudience.get(String(a.ownerTeamId)) : undefined;
      const audience = team && team.filter(Boolean).length ? team : [a.assignedUserId, ...(await orgAdmins(a.taskflowOrganizationId))];
      await notifyMany(audience, {
        eventKey: 'asset_coverage_due',
        title: `${kind} ends soon: ${a.name}`,
        body: `${a.assetTag} · ${kind} ends ${fmtDate(ends)} (within ${bucket} days)`,
        link: '/assets/warranty',
        metadata: { assetId: String(a._id), coverage: field === 'warrantyExpiry' ? 'warranty' : 'amc' },
      });
      sent++;
    }
  }
  return sent;
}

/**
 * Certificates, domains and any other configuration item whose type has an expiry field, 30 and 7 days ahead
 * (AUT-207). They go to the owner team, or to the workspace admins when the item has none. Retired items are skipped.
 */
export async function remindCiExpiry(now = new Date()): Promise<number> {
  const horizon = new Date(now.getTime() + Math.max(...COVERAGE_REMINDER_DAYS) * DAY);
  const cis = await CmdbCi.find({ lifecycle: { $ne: 'retired' }, expiresOn: { $gte: now, $lte: horizon } })
    .select('ciKey name typeKey taskflowOrganizationId ownerTeamId expiresOn')
    .limit(BATCH)
    .lean();
  const teamIds = [...new Set(cis.map((c) => c.ownerTeamId).filter(Boolean).map(String))];
  const teams = teamIds.length ? await ResourceTeam.find({ _id: { $in: teamIds } }).select('leadId memberIds').lean() : [];
  const teamAudience = new Map(teams.map((t) => [String(t._id), [t.leadId, ...(t.memberIds ?? [])] as Id[]]));
  let sent = 0;
  for (const c of cis) {
    const bucket = coverageBucket(c.expiresOn as Date, now);
    if (bucket === null) continue;
    if (!(await claimReminder('asset_coverage_due', `ci:${c._id}:${day(c.expiresOn)}:${bucket}`))) continue;
    const team = c.ownerTeamId ? teamAudience.get(String(c.ownerTeamId))?.filter(Boolean) : undefined;
    await notifyMany(team && team.length ? team : await orgAdmins(c.taskflowOrganizationId), {
      eventKey: 'asset_coverage_due',
      title: `Expires soon: ${c.name}`,
      body: `${c.ciKey} (${c.typeKey.replace('_', ' ')}) expires ${fmtDate(c.expiresOn)} (within ${bucket} days)`,
      link: `/assets/cmdb?ci=${c._id}`,
      metadata: { ciId: String(c._id) },
    });
    sent++;
  }
  return sent;
}

/**
 * Installed software whose support is about to end (AUT-272): one reminder per asset, product, version and end
 * date, when the date comes within the workspace's warning window (90 days by default). It goes to the owner team,
 * or to the person it is assigned to and the workspace admins. Retired assets are skipped.
 */
export async function remindSoftwareSupport(now = new Date()): Promise<number> {
  const { MAX_SOON_DAYS, softwareSoonDays, supportOf } = await import('../assets/software');
  const horizon = new Date(now.getTime() + MAX_SOON_DAYS * DAY);
  const assets = await Asset.find({ status: { $nin: ['retired', 'disposed'] }, softwareEndsOn: { $gte: now, $lte: horizon } })
    .select('name assetTag taskflowOrganizationId ownerTeamId assignedUserId installedSoftware')
    .limit(BATCH)
    .lean();
  const teamIds = [...new Set(assets.map((a) => a.ownerTeamId).filter(Boolean).map(String))];
  const teams = teamIds.length ? await ResourceTeam.find({ _id: { $in: teamIds } }).select('leadId memberIds').lean() : [];
  const teamAudience = new Map(teams.map((t) => [String(t._id), [t.leadId, ...(t.memberIds ?? [])] as Id[]]));
  const windows = new Map<string, number>();
  let sent = 0;
  for (const a of assets) {
    const org = String(a.taskflowOrganizationId);
    if (!windows.has(org)) windows.set(org, await softwareSoonDays(org));
    for (const e of a.installedSoftware ?? []) {
      const support = supportOf(e, windows.get(org)!, now);
      if (support.state !== 'ending' || !support.endsOn) continue;
      const what = [e.name, e.version].filter(Boolean).join(' ');
      if (!(await claimReminder('asset_coverage_due', `sw:${a._id}:${e.product ?? e.name}:${e.version ?? ''}:${support.endsOn}`))) continue;
      const team = a.ownerTeamId ? teamAudience.get(String(a.ownerTeamId))?.filter(Boolean) : undefined;
      await notifyMany(team && team.length ? team : [a.assignedUserId, ...(await orgAdmins(a.taskflowOrganizationId))], {
        eventKey: 'asset_coverage_due',
        title: `Support ends soon: ${what} on ${a.name}`,
        body: `${a.assetTag} · ${what} stops getting security updates on ${fmtDate(new Date(`${support.endsOn}T00:00:00Z`))}. Plan the upgrade.`,
        link: `/assets/inventory?asset=${a._id}`,
        metadata: { assetId: String(a._id), software: what },
      });
      sent++;
    }
  }
  return sent;
}

// ── Billing ───────────────────────────────────────────────────────────────

/**
 * Creates invoices for subscriptions whose billing date has arrived, in workspaces that switched automatic invoicing
 * on in billing settings (AUT-151). Each workspace chooses whether they stay drafts or are emailed to the customer.
 * BILLING_AUTO_INVOICE=false switches it off on the whole server; a workspace that never chose follows
 * BILLING_AUTO_INVOICE=true, as before.
 * Subscriptions more than one cycle behind are skipped (and reported once) so a
 * stale record doesn't mint a pile of back-dated invoices.
 */
export async function generateDueSubscriptionInvoices(now = new Date()): Promise<number> {
  if (process.env.BILLING_AUTO_INVOICE === 'false') return 0;
  // Opt-in per workspace: creating invoices automatically is a business decision.
  const settings = await BillingSettings.find({}).select('taskflowOrganizationId autoInvoice autoInvoiceMode').lean();
  const byOrg = new Map(settings.map((s) => [String(s.taskflowOrganizationId), s]));
  const orgFilter: Record<string, unknown> =
    autoInvoiceOn(null)
      ? { taskflowOrganizationId: { $nin: settings.filter((s) => s.autoInvoice === false).map((s) => s.taskflowOrganizationId) } }
      : { taskflowOrganizationId: { $in: settings.filter((s) => autoInvoiceOn(s.autoInvoice)).map((s) => s.taskflowOrganizationId) } };
  const subs = await BillingSubscription.find({
    ...orgFilter,
    status: 'active',
    autoRenew: true,
    nextBillingDate: { $lte: now },
    $or: [{ endDate: null }, { endDate: { $gte: now } }],
  })
    .select('name taskflowOrganizationId nextBillingDate billingCycle createdBy')
    .limit(100)
    .lean();

  let made = 0;
  for (const sub of subs) {
    const org = String(sub.taskflowOrganizationId);
    if (!autoInvoiceOn(byOrg.get(org)?.autoInvoice)) continue;
    const next = new Date(sub.nextBillingDate as Date);
    const maxLagDays = sub.billingCycle === 'annual' ? 366 : sub.billingCycle === 'quarterly' ? 92 : 31;
    const admins = await orgAdmins(sub.taskflowOrganizationId);
    if (now.getTime() - next.getTime() > maxLagDays * DAY) {
      if (await claimReminder('invoice_generated', `stale:${sub._id}:${day(next)}`)) {
        await notifyMany(admins, {
          eventKey: 'invoice_generated',
          title: `Subscription needs review: ${sub.name}`,
          body: `Next billing date ${fmtDate(next)} is over a cycle behind — no invoice was auto-generated.`,
          link: '/billing/subscriptions',
        });
      }
      continue;
    }
    // Claim first so two instances never both generate.
    if (!(await claimReminder('subscription_invoice', `${sub._id}:${day(next)}`))) continue;
    try {
      const invoice = await generateSubscriptionInvoice(String(sub._id), org);
      made++;
      let sentTo = '';
      let notSent = '';
      if (invoice && byOrg.get(org)?.autoInvoiceMode === 'send') {
        // Send mode: email it to the customer's billing contact when it can be sent; otherwise it stays a draft.
        const to = invoice.customerOrgId
          ? (await CustomerOrg.findById(invoice.customerOrgId).select('contactEmail').lean())?.contactEmail ?? ''
          : '';
        if (!to) notSent = 'the customer has no portal company with a contact email';
        else {
          try {
            await emailInvoice(String(invoice._id), org, { toEmail: to, message: `Here is your invoice ${invoice.number} for ${sub.name}.` }, sub.createdBy ? String(sub.createdBy) : undefined);
            sentTo = to;
          } catch (err) {
            notSent = (err as Error).message || 'it could not be sent';
          }
        }
      }
      await notifyMany([sub.createdBy, ...admins], {
        eventKey: 'invoice_generated',
        title: sentTo ? `Invoice ${invoice?.number ?? ''} sent` : `Draft invoice ${invoice?.number ?? ''} generated`,
        body: sentTo
          ? `${sub.name} · ${invoice?.currency ?? ''} ${invoice?.total ?? ''} — emailed to ${sentTo}.`
          : `${sub.name} · ${invoice?.currency ?? ''} ${invoice?.total ?? ''} — review and send.${notSent ? ` Not sent automatically: ${notSent}.` : ''}`,
        link: invoice ? `/billing/invoices/${invoice._id}` : '/billing/invoices',
        metadata: { subscriptionId: String(sub._id), invoiceId: invoice ? String(invoice._id) : undefined },
      });
    } catch (err) {
      console.error('auto subscription invoice failed', sub._id, err);
    }
  }
  return made;
}

/**
 * Renewal and end-of-term notices for subscriptions (AUT-152): the account owner (else whoever set the subscription
 * up and the workspace admins) hears N days before a quarterly or annual subscription renews, and N days before any
 * subscription reaches its end date. N is the workspace's renewal notice days in billing settings; 0 turns them off.
 */
export async function remindSubscriptionRenewals(now = new Date()): Promise<number> {
  const settings = await BillingSettings.find({}).select('taskflowOrganizationId renewalNoticeDays').lean();
  const daysByOrg = new Map(settings.map((s) => [String(s.taskflowOrganizationId), typeof s.renewalNoticeDays === 'number' ? s.renewalNoticeDays : 30]));
  const longest = Math.max(30, ...daysByOrg.values());
  const horizon = new Date(now.getTime() + longest * DAY);
  const subs = await BillingSubscription.find({
    status: { $in: ['active', 'trial'] },
    $or: [
      { endDate: { $gte: now, $lte: horizon } },
      { autoRenew: true, billingCycle: { $in: ['quarterly', 'annual'] }, nextBillingDate: { $gte: now, $lte: horizon } },
    ],
  })
    .select('name taskflowOrganizationId accountId createdBy billingCycle nextBillingDate endDate autoRenew amount currency seats')
    .limit(BATCH)
    .lean();

  let sent = 0;
  for (const sub of subs) {
    const days = daysByOrg.get(String(sub.taskflowOrganizationId)) ?? 30;
    if (days <= 0) continue;
    const limit = now.getTime() + days * DAY;
    const ends = sub.endDate && new Date(sub.endDate).getTime() <= limit ? new Date(sub.endDate) : null;
    // A subscription that ends before it would renew gets the end-of-term notice only.
    const renews =
      !ends && sub.autoRenew && (sub.billingCycle === 'quarterly' || sub.billingCycle === 'annual') && sub.nextBillingDate && new Date(sub.nextBillingDate).getTime() <= limit
        ? new Date(sub.nextBillingDate)
        : null;
    const when = ends ?? renews;
    if (!when) continue;
    const kind = ends ? 'end' : 'renewal';
    if (!(await claimReminder('subscription_renewal_due', `${sub._id}:${kind}:${day(when)}`))) continue;
    const account = await CrmAccount.findOne({ _id: sub.accountId, taskflowOrganizationId: sub.taskflowOrganizationId }).select('name ownerId').lean();
    const audience = account?.ownerId ? [account.ownerId] : [sub.createdBy, ...(await orgAdmins(sub.taskflowOrganizationId))];
    const inDays = Math.max(0, Math.ceil((when.getTime() - now.getTime()) / DAY));
    await notifyMany(audience, {
      eventKey: 'subscription_renewal_due',
      title: ends ? `Subscription ends: ${sub.name}` : `Subscription renews: ${sub.name}`,
      body: `${account?.name ? `${account.name} · ` : ''}${ends ? 'ends' : 'renews'} ${fmtDate(when)} (${inDays === 0 ? 'today' : `in ${inDays} day${inDays === 1 ? '' : 's'}`}) · ${sub.currency} ${sub.amount} ${sub.billingCycle}`,
      link: '/billing/subscriptions',
      metadata: { subscriptionId: String(sub._id) },
    });
    sent++;
  }
  return sent;
}

export async function markOverdueInvoices(now = new Date()): Promise<number> {
  const invoices = await BillingInvoice.find({ status: 'sent', dueDate: { $lt: now } })
    .select('number taskflowOrganizationId createdBy dueDate total amountPaid currency')
    .limit(BATCH)
    .lean();
  let sent = 0;
  for (const inv of invoices) {
    if ((inv.amountPaid ?? 0) >= (inv.total ?? 0) && (inv.total ?? 0) > 0) continue;
    const turned = await BillingInvoice.updateOne({ _id: inv._id, status: 'sent' }, { $set: { status: 'overdue' } });
    if (turned.modifiedCount) {
      emitWorkspaceEvent(String(inv.taskflowOrganizationId), 'invoice.overdue', { invoiceId: String(inv._id), number: inv.number, status: 'overdue', total: inv.total, amountPaid: inv.amountPaid ?? 0, currency: inv.currency, dueDate: inv.dueDate });
    }
    if (!(await claimReminder('invoice_overdue', `${inv._id}:${day(inv.dueDate)}`))) continue;
    await notifyMany([inv.createdBy, ...(await orgAdmins(inv.taskflowOrganizationId))], {
      eventKey: 'invoice_overdue',
      title: `Invoice ${inv.number} is overdue`,
      body: `Due ${fmtDate(inv.dueDate)} · ${inv.currency} ${(inv.total ?? 0) - (inv.amountPaid ?? 0)} outstanding`,
      link: `/billing/invoices/${inv._id}`,
      metadata: { invoiceId: String(inv._id) },
    });
    sent++;
  }
  return sent;
}

/**
 * Weekly nudge for people whose logged time this week is under ~80% of the
 * expected hours (both set per workspace in HR settings; off unless a weekday is chosen).
 */
export async function remindTimesheets(now = new Date()): Promise<number> {
  const settingsList = await HrmsSettings.find({ timesheetReminderWeekday: { $ne: null } }).lean();
  let sent = 0;
  for (const s of settingsList) {
    if (now.getUTCDay() !== s.timesheetReminderWeekday || now.getUTCHours() < 11) continue;
    const week = weekStartOf(now);
    const employees = await HrmsEmployee.find({ taskflowOrganizationId: s.taskflowOrganizationId, status: { $in: ['active', 'probation'] }, userId: { $ne: null } })
      .select('userId')
      .lean();
    const target = (s.expectedWeeklyHours ?? 40) * 60 * 0.8;
    for (const e of employees) {
      const submitted = await TimesheetSubmission.exists({ userId: e.userId, weekStart: week });
      if (submitted) continue;
      const logged = await WorkLog.aggregate<{ m: number }>([
        { $match: { author: e.userId, date: { $gte: week, $lt: new Date(week.getTime() + 7 * DAY) } } },
        { $group: { _id: null, m: { $sum: '$minutesSpent' } } },
      ]);
      const minutes = logged[0]?.m ?? 0;
      if (minutes >= target) continue;
      if (!(await claimReminder('timesheet_reminder', `${e.userId}:${day(week)}`))) continue;
      await notifyMany([e.userId], {
        eventKey: 'timesheet_reminder',
        title: 'Timesheet reminder',
        body: `You've logged ${(minutes / 60).toFixed(1)}h this week (expected ${s.expectedWeeklyHours ?? 40}h). A draft made from what you did is ready: check it, then log and submit your time.`,
        link: `/timesheet?week=${day(week)}`,
      });
      sent++;
    }
  }
  return sent;
}

import { remindPendingPolicies } from '../documents/policyAcceptance';
import { retrainAllLeadScores } from '../crm/copilot/leadScore.service';
import { remindProbations } from '../hrms/probation.service';
import { remindDocumentExpiry } from '../hrms/employeeDocuments.service';
import { remindTrainings } from '../hrms/training.service';

import { purgeExpiredTrash } from '../issues/trash/issueTrash.service';
import { allReminderTunings, dayBucket } from './reminderSettings';

export const REMINDER_JOBS = {
  timesheets: remindTimesheets,
  issueDueDates: remindIssueDueDates,
  milestones: remindMilestones,
  sla: remindSla,
  crmFollowUps: remindCrmFollowUps,
  staleDeals: remindStaleDeals,
  renewals: remindRenewals,
  // Warranty and AMC end dates (AUT-206).
  assetCoverage: async () => (await remindAssetCoverage()) + (await remindCiExpiry()) + (await remindSoftwareSupport()),
  // Licence renewal decisions and cancellations at renewal (AUT-213).
  licenceRenewals: async () => (await import('../assets/licences/licences.service')).openRenewalDecisions(),
  // Vendor documents with an expiry date (AUT-332).
  vendorDocuments: async () => (await import('../procurement/vendorDocumentReminders')).remindVendorDocuments(),
  // Workspaces whose 30 days after a delete request are over (AUT-345).
  workspaceDeletes: async () => (await import('../organizations/workspaceLifecycle')).purgeDueWorkspaces(),
  subscriptionInvoices: generateDueSubscriptionInvoices,
  subscriptionRenewals: remindSubscriptionRenewals,
  overdueInvoices: markOverdueInvoices,
  mailSync: syncAllMailAccounts,
  employeeExits: () => closeDueExits(),
  jobChanges: () => applyDueJobChanges(),
  policyAcceptance: () => remindPendingPolicies(),
  probation: () => remindProbations(),
  documentExpiry: () => remindDocumentExpiry(),
  training: () => remindTrainings(),
  // Rejected or withdrawn applications past the workspace's retention time (AUT-372).
  candidateRetention: () => purgeOldApplications(),
  // Bookings left running by a deleted project (AUT-373).
  orphanBookings: () => endOrphanBookings(),
  // Survey rounds, onboarding and training surveys, and reminders before a round closes (AUT-190).
  hrSurveys: () => import('../hrms/surveys.service').then((m) => m.runSurveySchedule()),
  permissionExceptions: () => runPermissionExceptions(),
  statusReports: () => draftScheduledReports(),
  slaEscalation: () => autoEscalate(),
  missedMilestones: () => reportMissedMilestones(),
  automationEvents: () => scanEvents(),
  automationRuns: () => processDueRuns(),
  webhookRetries: () => import('../crm/ecosystem/ecosystem.service').then((m) => m.runDueWebhookRetries()),
  riskRadar: () => runRiskRadar(),
  controlGuard: () => runControlGuard(),
  quoteReservations: () => expireReservations(),
  leadScores: () => retrainAllLeadScores(),
  // Deleted issues past their project's trash days (AUT-121).
  issueTrash: () => purgeExpiredTrash(),
  // Files of attachments deleted more than 30 days ago (AUT-289).
  attachmentCleanup: () => import('../attachments/attachmentCleanup').then((m) => m.cleanupDeletedAttachments()),
  // Recurring issues (AUT-129).
  recurringIssues: () => import('../issues/recurring/recurringIssues.service').then((m) => m.runDueSeries()),
  // Renewal deals ahead of each contract's notice deadline (AUT-139).
  renewalDeals: () =>
    import('../crm/contracts/contractRenewals.service').then((m) => m.runRenewalDeals().then((r) => r.created)),
  // Draft invoices from contract payment schedules, and retainer overage (AUT-140).
  contractBilling: () =>
    import('../crm/contracts/contractBilling.service').then((m) => m.runContractBilling().then((r) => r.invoiced + r.overage)),
  // Contract obligations: status reports tick them, reminders before, alerts when missed (AUT-143).
  contractObligations: () =>
    import('../crm/contracts/contractObligations.service').then((m) =>
      m.runObligationAlerts().then((r) => r.reminded + r.missed + r.ticked)
    ),
  // Service credits owed for the month that ended, recorded for finance (AUT-303).
  contractSlaCredits: () => import('../crm/contracts/contractObligations.service').then((m) => m.recordOwedSlaCredits().then((r) => r.recorded)),
  // Journals that repeat on a schedule: rent, depreciation, accruals (AUT-168).
  recurringJournals: () => import('../ledger/ledgerSetup.service').then((m) => m.runRecurringJournals()),
  // Payment reminders to customers before and after the due date (AUT-154).
  paymentReminders: () =>
    import('../billing/paymentReminders.service').then((m) =>
      m.runPaymentReminders(new Date(), {
        claim: claimReminder,
        release: (kind, key) => ReminderLog.deleteOne({ key: `${kind}:${key}` }).then(() => undefined),
        notifyNoEmail: async (inv) =>
          notifyMany([inv.createdBy as Id, ...(await orgAdmins(inv.taskflowOrganizationId as Id))], {
            eventKey: 'invoice_overdue',
            title: `No billing email for invoice ${inv.number}`,
            body: 'A payment reminder is due, but the account has no billing email and no portal contact. Add one on the account.',
            link: `/billing/invoices/${inv._id}`,
            metadata: { invoiceId: String(inv._id) },
          }),
      })
    ),
  // Expire or auto-renew contracts past their end date (AUT-131).
  contractLifecycle: () =>
    import('../crm/contracts/contractLifecycle.service').then((m) =>
      m.runContractLifecycle().then((r) => r.renewed + r.expired)
    ),
} as const;

export type ReminderJobName = keyof typeof REMINDER_JOBS;
