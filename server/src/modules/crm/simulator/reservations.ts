/**
 * Tentative team bookings for a quotation (AUT-107). They are soft allocations that carry the quotation instead
 * of a project, with a date they are kept until. Winning the deal makes them firm; losing it, rejecting or
 * deleting the quotation, or letting the date pass removes them.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { notifyUsers } from '../../notifications/domainNotify';
import { addDays, dayKey, parseDay, today } from '../../resources/planning';
import { ResourceAllocation } from '../../resources/models/resourceAllocation.model';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmQuote } from '../models/crmQuote.model';
import { clearSimulatorCache, teamBookings, type SimInput } from './quoteSimulator';
import { getSimulatorSettings } from './simulatorSettings';

const MAX_KEEP_DAYS = 180;

export async function listReservations(workspaceId: string | null | undefined, quoteId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  if (!mongoose.isValidObjectId(quoteId)) throw new ApiError(404, 'Quote not found');
  const rows = await ResourceAllocation.find({ taskflowOrganizationId: toOrgOid(orgId), quoteId }).populate('userId', 'name').sort({ startDate: 1 }).lean();
  return rows.map((a) => {
    const u = a.userId as unknown as { _id: unknown; name?: string } | null;
    return {
      _id: String(a._id),
      userId: u ? String(u._id) : '',
      name: u?.name ?? 'Former member',
      percent: a.percent,
      startDate: dayKey(a.startDate),
      endDate: a.endDate ? dayKey(a.endDate) : null,
      firm: !a.softBooked,
      expiresAt: a.expiresAt ? dayKey(a.expiresAt) : null,
    };
  });
}

/** Book the simulated team tentatively. Reserving again replaces the earlier reservation. */
export async function reserveTeam(
  workspaceId: string | null | undefined,
  quoteId: string,
  actorUserId: string,
  input: Pick<SimInput, 'team' | 'delayWeeks' | 'contractors'> & { keepUntil?: string }
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const quote = mongoose.isValidObjectId(quoteId) ? await CrmQuote.findOne({ _id: quoteId, taskflowOrganizationId: orgOid }).lean() : null;
  if (!quote) throw new ApiError(404, 'Quote not found');
  if (quote.status !== 'draft' && quote.status !== 'sent') throw new ApiError(400, 'A team can be reserved only for a draft or sent quotation');
  const deal = quote.dealId ? await CrmDeal.findOne({ _id: quote.dealId, taskflowOrganizationId: orgOid }).select('status projectId').lean() : null;
  if (deal?.status === 'lost') throw new ApiError(400, 'The deal is lost; reopen it before reserving a team');

  const settings = await getSimulatorSettings(orgId);
  const now = today();
  const keepUntil = input.keepUntil ? parseDay(input.keepUntil, now) : addDays(now, settings.reservationDays);
  if (keepUntil < now || keepUntil > addDays(now, MAX_KEEP_DAYS)) throw new ApiError(400, `Keep the reservation until a date within ${MAX_KEEP_DAYS} days`);

  const bookings = await teamBookings(orgId, {
    lineItems: quote.lineItems,
    currency: quote.currency,
    discountPercent: quote.discountPercent,
    issueDate: quote.issueDate,
    quoteId: String(quote._id),
    team: input.team,
    delayWeeks: input.delayWeeks,
    contractors: input.contractors,
  });
  if (!bookings.length) throw new ApiError(400, 'There is nobody to reserve: give the lines a skill and hours that someone on the team matches');

  const before = await ResourceAllocation.find({ taskflowOrganizationId: orgOid, quoteId: quote._id, softBooked: true }).distinct('_id');
  await ResourceAllocation.insertMany(
    bookings.map((b) => ({
      taskflowOrganizationId: orgOid,
      userId: b.userId,
      projectId: deal?.projectId ?? null,
      quoteId: quote._id,
      percent: b.percent,
      startDate: new Date(`${b.start}T00:00:00Z`),
      endDate: new Date(`${b.end}T00:00:00Z`),
      softBooked: true,
      billable: true,
      roleLabel: b.skills.join(', ').slice(0, 120) || undefined,
      expiresAt: keepUntil,
      createdBy: actorUserId,
    }))
  );
  await ResourceAllocation.deleteMany({ _id: { $in: before } });
  clearSimulatorCache(orgId);
  logAudit({ userId: actorUserId, action: 'crm.quote.reserve_team', resourceType: 'crm_quote', resourceId: quoteId, meta: { people: bookings.length, replaced: before.length, keepUntil: dayKey(keepUntil) } });
  return listReservations(orgId, quoteId);
}

async function release(orgId: string, quoteIds: unknown[], why: string, actorUserId?: string, alsoUnplaced = false): Promise<number> {
  if (!quoteIds.length) return 0;
  const res = await ResourceAllocation.deleteMany({
    taskflowOrganizationId: toOrgOid(orgId),
    quoteId: { $in: quoteIds },
    // Firm bookings that already moved to a project belong to its manager.
    ...(alsoUnplaced ? { $or: [{ softBooked: true }, { projectId: null }] } : { softBooked: true }),
  });
  if (res.deletedCount) {
    clearSimulatorCache(orgId);
    for (const id of quoteIds) logAudit({ userId: actorUserId, action: 'crm.quote.release_team', resourceType: 'crm_quote', resourceId: String(id), meta: { why } });
  }
  return res.deletedCount;
}

/** Give the reserved people back: by hand, or because the quotation was rejected or deleted. */
export function releaseQuoteTeam(orgId: string, quoteId: unknown, why: string, actorUserId?: string) {
  return release(orgId, [quoteId], why, actorUserId);
}

async function makeFirm(orgId: string, quoteId: unknown, projectId: unknown) {
  await ResourceAllocation.updateMany(
    { taskflowOrganizationId: toOrgOid(orgId), quoteId, softBooked: true },
    { $set: { softBooked: false, ...(projectId ? { projectId } : {}) }, $unset: { expiresAt: 1 } }
  );
  clearSimulatorCache(orgId);
}

/** A quotation without a deal was accepted (with a deal, winning the deal does this). */
export async function firmQuoteTeam(orgId: string, quote: { _id: unknown; projectId?: unknown }) {
  await makeFirm(orgId, quote._id, quote.projectId);
}

/**
 * The deal's status changed. Won: the accepted quotation's team becomes firm (or, when no quotation was accepted,
 * the team reserved last) and other reservations of the deal go. Lost: all go. Reopened: firm bookings that have no
 * project yet become tentative again.
 */
export async function syncDealReservations(orgId: string, deal: { _id: unknown; status: string; projectId?: unknown }) {
  const orgOid = toOrgOid(orgId);
  const quotes = await CrmQuote.find({ taskflowOrganizationId: orgOid, dealId: deal._id }).select('status').lean();
  const ids = quotes.map((q) => q._id);
  if (!ids.length) return;
  if (deal.status === 'lost') {
    await release(orgId, ids, 'deal lost', undefined, true);
    return;
  }
  if (deal.status === 'won') {
    const soft = await ResourceAllocation.find({ taskflowOrganizationId: orgOid, quoteId: { $in: ids }, softBooked: true }).select('quoteId').sort({ createdAt: -1 }).lean();
    if (!soft.length) return;
    const accepted = quotes.filter((q) => q.status === 'accepted').map((q) => String(q._id));
    const keep = accepted.length ? accepted : [String(soft[0].quoteId)];
    for (const id of keep) await makeFirm(orgId, id, deal.projectId);
    await release(orgId, ids.filter((id) => !keep.includes(String(id))), 'another quotation won the deal');
    return;
  }
  const { reservationDays } = await getSimulatorSettings(orgId);
  await ResourceAllocation.updateMany(
    { taskflowOrganizationId: orgOid, quoteId: { $in: ids }, projectId: null, softBooked: false },
    { $set: { softBooked: true, expiresAt: addDays(today(), reservationDays) } }
  );
  clearSimulatorCache(orgId);
}

/** The deal got its delivery project: the team booked from its quotations is booked on that project. */
export async function moveReservationsToProject(orgId: string, dealId: unknown, projectId: unknown) {
  const ids = await CrmQuote.find({ taskflowOrganizationId: toOrgOid(orgId), dealId }).distinct('_id');
  if (ids.length) await ResourceAllocation.updateMany({ taskflowOrganizationId: toOrgOid(orgId), quoteId: { $in: ids }, projectId: null }, { $set: { projectId } });
}

/** Hourly job: drop reservations whose date has passed, and tell who made them. */
export async function expireReservations(): Promise<number> {
  const due = await ResourceAllocation.find({ softBooked: true, quoteId: { $ne: null }, expiresAt: { $lt: today() } }).select('quoteId createdBy taskflowOrganizationId').lean();
  const byQuote = new Map(due.map((a) => [String(a.quoteId), a]));
  let removed = 0;
  for (const [quoteId, a] of byQuote) {
    const orgId = String(a.taskflowOrganizationId);
    const res = await ResourceAllocation.deleteMany({ quoteId: a.quoteId, softBooked: true, expiresAt: { $lt: today() } });
    if (!res.deletedCount) continue;
    removed += res.deletedCount;
    clearSimulatorCache(orgId);
    const q = await CrmQuote.findById(quoteId).select('title').lean();
    void notifyUsers([a.createdBy], 'crm_reservation_ended', {
      title: `Reserved team released: ${q?.title ?? 'quotation'}`,
      body: 'The date it was kept until has passed. Open the quotation to reserve the team again.',
      link: `/crm/quotes/${quoteId}`,
    });
  }
  return removed;
}
