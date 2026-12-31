import mongoose from 'mongoose';
import { CrmContract, type ICrmContract } from '../models/crmContract.model';
import { CrmContractSettings } from '../models/crmContractSettings.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmPipeline } from '../models/crmPipeline.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { logAudit } from '../../auditLogs/logAudit';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { addMonthsUtc, nextEndDate, startOfUtcDay } from './contractLifecycle.service';
import { cleanReminderDays, noticeDeadlineOf, upliftedValue } from './contractRenewalDates';
import { mainCurrencyOf, moneyFigure } from './contractMoney';

/**
 * Renewal workflow (AUT-139). Ahead of each active contract's notice deadline a "Renewal: …" deal is made in the
 * workspace's renewal pipeline with the uplifted value. Winning it starts the next term (new dates, the deal's
 * value, a history entry with who approved it); losing it turns auto-renew off so the contract expires at its end
 * date, and the people looking after it are told so they can plan the end of support.
 */

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 200;

type Id = mongoose.Types.ObjectId | string | null | undefined;
const oid = (v: Id) => new mongoose.Types.ObjectId(String(v));
const fmt = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

// ── Settings ───────────────────────────────────────────────────────────────

export type RenewalSettings = {
  renewalReminderDays: number[];
  renewalDealsEnabled: boolean;
  renewalDealLeadDays: number;
  renewalPipelineId: string | null;
  /** Renewals that raise the value go through the contract approval chain (AUT-302). */
  renewalsNeedApproval: boolean;
};

export function renewalSettingsOf(doc: Record<string, unknown> | null | undefined): RenewalSettings {
  const lead = Number(doc?.renewalDealLeadDays);
  return {
    renewalReminderDays: cleanReminderDays(doc?.renewalReminderDays),
    renewalDealsEnabled: doc?.renewalDealsEnabled === undefined ? true : Boolean(doc.renewalDealsEnabled),
    renewalDealLeadDays: Number.isFinite(lead) && lead >= 0 ? Math.min(365, Math.floor(lead)) : 30,
    renewalPipelineId: doc?.renewalPipelineId ? String(doc.renewalPipelineId) : null,
    renewalsNeedApproval: doc?.renewalsNeedApproval === undefined ? true : Boolean(doc.renewalsNeedApproval),
  };
}

export async function loadRenewalSettings(orgId: Id): Promise<RenewalSettings> {
  const doc = await CrmContractSettings.findOne({ taskflowOrganizationId: orgId }).lean();
  return renewalSettingsOf(doc as unknown as Record<string, unknown> | null);
}

/** Checks and normalises the renewal part of a settings update. Only the fields given are returned. */
export async function pickRenewalSettings(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if ('renewalReminderDays' in input) {
    const raw = input.renewalReminderDays;
    if (!Array.isArray(raw) || raw.some((v) => !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 365)) {
      throw new ApiError(400, 'Renewal reminders are whole days from 0 to 365 before the notice deadline');
    }
    out.renewalReminderDays = cleanReminderDays(raw);
  }
  if ('renewalDealsEnabled' in input) {
    if (typeof input.renewalDealsEnabled !== 'boolean') throw new ApiError(400, 'Say whether renewal deals are made');
    out.renewalDealsEnabled = input.renewalDealsEnabled;
  }
  if ('renewalsNeedApproval' in input) {
    if (typeof input.renewalsNeedApproval !== 'boolean') throw new ApiError(400, 'Say whether renewals that raise the value need approval');
    out.renewalsNeedApproval = input.renewalsNeedApproval;
  }
  if ('renewalDealLeadDays' in input) {
    const n = Number(input.renewalDealLeadDays);
    if (!Number.isFinite(n) || n < 0 || n > 365) throw new ApiError(400, 'Renewal deals are made 0 to 365 days before the notice deadline');
    out.renewalDealLeadDays = Math.floor(n);
  }
  if ('renewalPipelineId' in input) {
    const id = input.renewalPipelineId;
    if (id === null || id === '') out.renewalPipelineId = null;
    else {
      if (!mongoose.isValidObjectId(String(id))) throw new ApiError(400, 'Pipeline id is not valid');
      const pipeline = await CrmPipeline.findOne({ _id: id, taskflowOrganizationId: orgOid }).select('_id').lean();
      if (!pipeline) throw new ApiError(404, 'Pipeline not found');
      out.renewalPipelineId = pipeline._id;
    }
  }
  return out;
}

// ── Audience ───────────────────────────────────────────────────────────────

async function audienceFor(c: { renewalOwnerId?: Id; dealId?: Id; taskflowOrganizationId: Id }): Promise<string[]> {
  const deal = c.dealId ? await CrmDeal.findById(c.dealId).select('ownerId').lean() : null;
  const admins = await OrganizationMember.find({ organization: c.taskflowOrganizationId, role: 'org_admin', status: 'active' })
    .select('user')
    .lean();
  return [...new Set([c.renewalOwnerId, deal?.ownerId, ...admins.map((a) => a.user)].filter(Boolean).map(String))];
}

export async function renewalAudience(c: { renewalOwnerId?: Id; dealId?: Id; taskflowOrganizationId: Id }): Promise<string[]> {
  return audienceFor(c);
}

async function notify(c: { _id: unknown; renewalOwnerId?: Id; dealId?: Id; taskflowOrganizationId: Id }, msg: { title: string; body: string; link?: string }) {
  const users = await audienceFor(c);
  await Promise.all(
    users.map((userId) =>
      notifyUser({
        userId,
        eventKey: 'contract_renewal_due',
        title: msg.title,
        body: msg.body,
        link: msg.link ?? `/contracts/${c._id}`,
        metadata: { contractId: String(c._id) },
      }).catch((err) => console.error('contract renewal notify failed', err))
    )
  );
}

// ── Renewal deals ──────────────────────────────────────────────────────────

type PipelineStage = { _id?: mongoose.Types.ObjectId; order: number; probability?: number; isWon?: boolean; isLost?: boolean };

async function renewalPipeline(orgId: Id, settings: RenewalSettings) {
  const pick = 'stages isDefault';
  const chosen = settings.renewalPipelineId
    ? await CrmPipeline.findOne({ _id: settings.renewalPipelineId, taskflowOrganizationId: orgId }).select(pick).lean()
    : null;
  const pipeline =
    chosen ??
    (await CrmPipeline.findOne({ taskflowOrganizationId: orgId, isDefault: true }).select(pick).lean()) ??
    (await CrmPipeline.findOne({ taskflowOrganizationId: orgId }).sort({ createdAt: 1 }).select(pick).lean());
  if (!pipeline) return null;
  const open = ((pipeline.stages ?? []) as PipelineStage[]).filter((s) => !s.isWon && !s.isLost).sort((a, b) => a.order - b.order);
  if (!open[0]?._id) return null;
  return { pipelineId: pipeline._id, stageId: open[0]._id, probability: open[0].probability ?? 0 };
}

export type RenewalDealResult = { created: number };

/**
 * Makes the renewal deal for each active contract whose notice deadline is within the workspace's lead time.
 * Once per term: the end date a deal was made for is kept on the contract. Run once a day or more often.
 */
export async function runRenewalDeals(now = new Date()): Promise<RenewalDealResult> {
  const today = startOfUtcDay(now);
  const horizon = new Date(today.getTime() + 366 * DAY);
  const rows = await CrmContract.find({
    status: 'active',
    $or: [
      { noticeDeadline: { $gte: today, $lte: horizon } },
      // Contracts saved before notice deadlines were kept: their renewal or end date decides.
      { noticeDeadline: { $exists: false }, renewalDate: { $gte: today, $lte: horizon } },
      { noticeDeadline: { $exists: false }, renewalDate: { $exists: false }, endDate: { $gte: today, $lte: horizon } },
    ],
  })
    .select('title taskflowOrganizationId accountId customerOrgId dealId value currency startDate endDate renewalDate noticePeriodDays noticeDeadline upliftPercent renewalOwnerId renewalDealId renewalDealEndDate')
    .sort({ noticeDeadline: 1 })
    .limit(BATCH)
    .lean();

  const settingsCache = new Map<string, RenewalSettings>();
  const result: RenewalDealResult = { created: 0 };
  for (const c of rows) {
    const orgKey = String(c.taskflowOrganizationId);
    if (!settingsCache.has(orgKey)) settingsCache.set(orgKey, await loadRenewalSettings(c.taskflowOrganizationId));
    const settings = settingsCache.get(orgKey)!;
    if (!settings.renewalDealsEnabled) continue;
    const deadline = c.noticeDeadline ? new Date(c.noticeDeadline) : noticeDeadlineOf(c);
    if (!deadline || deadline.getTime() < today.getTime()) continue;
    if (deadline.getTime() - settings.renewalDealLeadDays * DAY > today.getTime()) continue;
    const termEnd = (c.endDate ?? c.renewalDate) as Date | undefined;
    if (!termEnd) continue;
    if (c.renewalDealEndDate && new Date(c.renewalDealEndDate).getTime() === new Date(termEnd).getTime()) continue;
    // An open renewal deal already in hand (the dates were edited after it was made) is kept.
    if (c.renewalDealId && (await CrmDeal.exists({ _id: c.renewalDealId, status: 'open' }))) continue;
    if (await createRenewalDeal(c, settings, deadline, termEnd, now)) result.created++;
  }
  return result;
}

async function createRenewalDeal(
  c: Pick<ICrmContract, 'title' | 'taskflowOrganizationId' | 'accountId' | 'customerOrgId' | 'dealId' | 'value' | 'currency' | 'upliftPercent' | 'renewalOwnerId'> & { _id: unknown },
  settings: RenewalSettings,
  deadline: Date,
  termEnd: Date,
  now: Date
): Promise<boolean> {
  const target = await renewalPipeline(c.taskflowOrganizationId, settings);
  if (!target) return false;
  // Claim the term first, so two runs at once make one deal.
  const claimed = await CrmContract.updateOne(
    { _id: c._id, status: 'active', renewalDealEndDate: { $ne: termEnd } },
    { $set: { renewalDealEndDate: termEnd } }
  );
  if (!claimed.modifiedCount) return false;
  const original = c.dealId ? await CrmDeal.findById(c.dealId).select('ownerId').lean() : null;
  const value = upliftedValue(c.value, c.upliftPercent);
  let dealId: mongoose.Types.ObjectId;
  try {
    const deal = await CrmDeal.create({
      taskflowOrganizationId: c.taskflowOrganizationId,
      accountId: c.accountId,
      customerOrgId: c.customerOrgId,
      pipelineId: target.pipelineId,
      stageId: target.stageId,
      probability: target.probability,
      title: `Renewal: ${c.title}`,
      value,
      currency: c.currency || 'USD',
      expectedCloseDate: deadline,
      ownerId: c.renewalOwnerId ?? original?.ownerId ?? undefined,
      status: 'open',
      lineItems: [{ description: `Renewal of ${c.title}`, quantity: 1, unitPrice: value, billingType: 'fixed' }],
      renewalOfContractId: c._id,
    });
    dealId = deal._id as mongoose.Types.ObjectId;
  } catch (err) {
    await CrmContract.updateOne({ _id: c._id, renewalDealEndDate: termEnd }, { $unset: { renewalDealEndDate: 1 } });
    throw err;
  }
  await CrmContract.updateOne({ _id: c._id }, { $set: { renewalDealId: dealId } });
  try {
    const { syncDealTerritory } = await import('../territories/territories.service');
    await syncDealTerritory(dealId);
  } catch (err) {
    console.error('[renewal deal territory]', err);
  }
  logAudit({
    actorType: 'system',
    actorLabel: 'Contract renewals',
    action: 'contract.renewal_deal_created',
    resourceType: 'crm_contract',
    resourceId: String(c._id),
    meta: { dealId: String(dealId), value, currency: c.currency, upliftPercent: c.upliftPercent ?? 0, noticeDeadline: deadline, at: now },
  });
  await notify(c, {
    title: `Renewal deal ready: ${c.title}`,
    body: `Notice deadline ${fmt(deadline)} · ${c.currency || 'USD'} ${value}${c.upliftPercent ? ` (${c.upliftPercent > 0 ? '+' : ''}${c.upliftPercent}%)` : ''}`,
    link: `/crm/deals/${dealId}`,
  });
  return true;
}

// ── Winning or losing the renewal deal ─────────────────────────────────────

type DealLike = {
  _id: unknown;
  status: string;
  value: number;
  currency: string;
  ownerId?: Id;
  lossReason?: string;
  renewalOfContractId?: Id;
};

/** The person who won or lost the deal; nobody when the system did it (a customer accepting a quotation). */
function actorOid(actorId?: string | null): mongoose.Types.ObjectId | undefined {
  return actorId && mongoose.isValidObjectId(String(actorId)) ? oid(actorId) : undefined;
}

/** This deal's renewal or loss that still stands on the contract, if any. */
function standingOutcomeOf(c: Pick<ICrmContract, 'renewalHistory'>, dealId: unknown) {
  const history = c.renewalHistory ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if ((h.action === 'renewed' || h.action === 'renewal_lost') && !h.undoneAt && h.dealId && String(h.dealId) === String(dealId)) return { entry: h, index: i };
  }
  return null;
}

export const RENEWAL_APPLIED_CODE = 'renewal_applied';

/**
 * Called before a won or lost renewal deal changes status (reopened, or won after being lost) (AUT-298). When its
 * renewal or loss is still on the contract the move is refused with a clear message, unless the caller asked to
 * undo it: then the contract gets its previous end date, renewal date and value back (a won deal) or its
 * auto-renew back (a lost deal), with a history entry. A renewal that the contract has moved on from (renewed
 * again, expired, or cancelled since) can't be undone and the move is refused.
 */
export async function beforeRenewalDealReopen(
  orgId: string,
  deal: DealLike,
  previous: string,
  opts: { undoRenewal?: boolean; actorId?: string | null } = {}
): Promise<void> {
  if (!deal.renewalOfContractId || (previous !== 'won' && previous !== 'lost')) return;
  const c = await CrmContract.findOne({ _id: deal.renewalOfContractId, taskflowOrganizationId: toOrgOid(orgId) }).lean();
  if (!c) return;
  // A renewal still waiting for approval is dropped: there is nothing on the contract to undo (AUT-302).
  if (c.pendingRenewal && String(c.pendingRenewal.dealId) === String(deal._id)) {
    await CrmContract.updateOne({ _id: c._id }, { $unset: { pendingRenewal: 1 } });
  }
  const standing = standingOutcomeOf(c, deal._id);
  if (!standing) return;
  const { entry, index } = standing;
  const what =
    entry.action === 'renewed'
      ? `Winning this deal renewed "${c.title}" to ${entry.newEndDate ? fmt(entry.newEndDate) : 'a new term'}`
      : `Losing this deal turned off auto-renew on "${c.title}"`;
  const later = (c.renewalHistory ?? []).slice(index + 1).some((h) => !h.undoneAt && h.action !== 'renewal_undone');
  if (later || c.status === 'cancelled') {
    throw new ApiError(
      409,
      `${what}, and the contract has changed since (${c.status === 'cancelled' ? 'cancelled' : 'renewed or expired again'}). Change the contract by hand instead of reopening the deal`
    );
  }
  if (!opts.undoRenewal) {
    throw new ApiError(
      409,
      `${what}. Reopening the deal undoes that: ${entry.action === 'renewed' ? 'the contract goes back to its previous end date and value' : 'auto-renew is turned back on'}. Confirm to go ahead`,
      { code: RENEWAL_APPLIED_CODE, contractId: String(c._id), action: entry.action }
    );
  }
  await undoRenewalOutcome(orgId, c, entry, index, opts.actorId);
}

async function undoRenewalOutcome(
  orgId: string,
  c: Pick<ICrmContract, 'title' | 'currency' | 'renewalDate' | 'status' | 'renewalOwnerId' | 'taskflowOrganizationId'> & { _id: unknown; dealId?: Id },
  entry: NonNullable<ICrmContract['renewalHistory']>[number],
  index: number,
  actorId?: string | null
): Promise<void> {
  const by = actorOid(actorId);
  if (entry.action === 'renewed') {
    const input: Record<string, unknown> = {};
    if (entry.previousValue != null) input.value = entry.previousValue;
    if (entry.previousCurrency && entry.previousCurrency !== c.currency) input.currency = entry.previousCurrency;
    const oldEnd = entry.previousEndDate ? new Date(entry.previousEndDate) : null;
    const newEnd = entry.newEndDate ? new Date(entry.newEndDate) : null;
    if (oldEnd && newEnd && oldEnd.getTime() !== newEnd.getTime()) {
      input.endDate = oldEnd;
      if (entry.previousRenewalDate) input.renewalDate = new Date(entry.previousRenewalDate);
      else if (c.renewalDate) input.renewalDate = new Date(new Date(c.renewalDate).getTime() - (newEnd.getTime() - oldEnd.getTime()));
    }
    // A renewal that brought an expired contract back makes it expired again once its old end has passed.
    if (entry.previousStatus === 'expired' && c.status === 'active' && oldEnd && oldEnd.getTime() < startOfUtcDay(new Date()).getTime()) input.status = 'expired';
    const { updateContract } = await import('./contracts.service');
    await updateContract(String(c._id), orgId, input, by ? String(by) : undefined, { source: 'renewal' });
  } else {
    await CrmContract.updateOne({ _id: c._id }, { $set: { autoRenew: entry.previousAutoRenew ?? true } });
    const { stopOffboarding } = await import('./contractOffboarding');
    await stopOffboarding(c._id as mongoose.Types.ObjectId);
  }
  await CrmContract.updateOne({ _id: c._id }, { $set: { [`renewalHistory.${index}.undoneAt`]: new Date(), renewalDealId: entry.dealId } });
  await CrmContract.updateOne(
    { _id: c._id },
    {
      $push: {
        renewalHistory: {
          at: new Date(),
          action: 'renewal_undone',
          previousEndDate: entry.newEndDate ?? entry.previousEndDate,
          newEndDate: entry.previousEndDate,
          previousValue: entry.newValue,
          newValue: entry.previousValue,
          currency: entry.previousCurrency ?? entry.currency,
          dealId: entry.dealId,
          approvedBy: by,
          reason: entry.action === 'renewed' ? 'Renewal deal reopened: renewal undone' : 'Renewal deal reopened: auto-renew back on',
          by: by ? 'user' : 'system',
        },
      },
    }
  );
  logAudit({
    userId: by ? String(by) : undefined,
    actorType: by ? 'user' : 'system',
    actorLabel: by ? undefined : 'Contract renewals',
    action: 'contract.renewal_undone',
    resourceType: 'crm_contract',
    resourceId: String(c._id),
    meta: { dealId: String(entry.dealId), undid: entry.action },
  });
  await notify(c, {
    title: `Renewal deal reopened: ${c.title}`,
    body: entry.action === 'renewed' ? `The renewal is undone. It runs to ${entry.previousEndDate ? fmt(entry.previousEndDate) : 'its previous end date'} again.` : 'Auto-renew is back on.',
  });
}

/** The end of the term after `end`, using the contract's renewal term when it has one. */
export function nextTermEnd(c: Pick<ICrmContract, 'startDate' | 'endDate' | 'billingCycle' | 'renewalTermMonths'>): Date | null {
  if (!c.endDate) return null;
  const end = new Date(c.endDate);
  const months = Number(c.renewalTermMonths);
  if (!(months >= 1)) return nextEndDate(c);
  // A term written Jan 1 – Jan 1 ends on the same day of the month; Jan 1 – Dec 31 ends the day before.
  const start = c.startDate ? new Date(c.startDate) : null;
  let exclusive = false;
  if (start && end.getTime() > start.getTime()) {
    for (let n = 1; n <= 120; n++) {
      const t = addMonthsUtc(start, n).getTime();
      if (t === end.getTime()) exclusive = true;
      if (t >= end.getTime()) break;
    }
  }
  if (exclusive) return addMonthsUtc(end, months);
  return new Date(addMonthsUtc(new Date(end.getTime() + DAY), months).getTime() - DAY);
}

/** Called whenever a deal's status changes; does nothing unless it is a renewal deal. */
export async function onRenewalDealStatusChange(orgId: string, deal: DealLike, previous: string, actorId?: string | null): Promise<void> {
  if (!deal.renewalOfContractId || deal.status === previous) return;
  if (deal.status === 'won') await renewFromDeal(orgId, deal, actorId);
  else if (deal.status === 'lost') await renewalLost(orgId, deal, actorId);
}

async function renewFromDeal(orgId: string, deal: DealLike, actorId?: string | null): Promise<void> {
  const orgOid = toOrgOid(orgId);
  const c = await CrmContract.findOne({ _id: deal.renewalOfContractId, taskflowOrganizationId: orgOid }).lean();
  if (!c || c.status === 'cancelled' || c.status === 'draft') return;
  // Winning the same deal again (after reopening it) never renews twice.
  if ((c.renewalHistory ?? []).some((h) => h.action === 'renewed' && !h.undoneAt && h.dealId && String(h.dealId) === String(deal._id))) return;

  const oldEnd = c.endDate ? new Date(c.endDate) : null;
  // The term the deal was made for may already have been extended (auto-renew ran first): only the value changes then.
  const alreadyExtended = Boolean(oldEnd && c.renewalDealEndDate && oldEnd.getTime() > new Date(c.renewalDealEndDate).getTime());
  const newEnd = alreadyExtended ? oldEnd : nextTermEnd(c);
  const input: Record<string, unknown> = { value: Math.round((Number(deal.value) || 0) * 100) / 100 };
  if (deal.currency && deal.currency !== c.currency) input.currency = deal.currency;
  if (newEnd && oldEnd && !alreadyExtended) {
    input.endDate = newEnd;
    const followedEnd = !c.renewalDate || new Date(c.renewalDate).getTime() === oldEnd.getTime();
    input.renewalDate = followedEnd ? newEnd : new Date(new Date(c.renewalDate as Date).getTime() + (newEnd.getTime() - oldEnd.getTime()));
  }
  if (c.status === 'expired') input.status = 'active';

  // The person who won the deal approved the new term, not its owner (AUT-298).
  const approvedBy = actorOid(actorId);

  // A renewal that raises the value goes through the contract approval chain, unless the workspace turned that off
  // (AUT-302). It waits on the contract and is applied when the chain approves exactly these terms.
  const newValue = input.value as number;
  if (newValue > (Number(c.value) || 0) && (await loadRenewalSettings(orgOid)).renewalsNeedApproval) {
    const { assertContractApproved, termsKey } = await import('./contractApproval');
    const terms = { value: newValue, currency: (input.currency as string | undefined) ?? c.currency, endDate: (input.endDate as Date | undefined) ?? c.endDate, kind: c.kind };
    const before = { value: c.value, currency: c.currency, endDate: c.endDate, kind: c.kind };
    const requester = approvedBy ? String(approvedBy) : deal.ownerId && mongoose.isValidObjectId(String(deal.ownerId)) ? String(deal.ownerId) : undefined;
    try {
      await assertContractApproved(orgId, String(c._id), requester, 'renew the contract', terms, before);
    } catch (err) {
      if (!(err instanceof ApiError) || err.statusCode !== 409) throw err;
      await CrmContract.updateOne(
        { _id: c._id },
        {
          $set: {
            pendingRenewal: {
              dealId: oid(deal._id as Id),
              contentKey: termsKey(terms),
              actorId: approvedBy,
              value: newValue,
              currency: terms.currency,
              endDate: terms.endDate ?? undefined,
              at: new Date(),
            },
          },
        }
      );
      await notify(c, {
        title: `Renewal waiting for approval: ${c.title}`,
        body: `The renewal deal was won at ${terms.currency} ${newValue} (was ${c.currency} ${c.value}). ${err.message} The contract is renewed once it is approved.`,
      });
      return;
    }
  }
  try {
    const { updateContract } = await import('./contracts.service');
    await updateContract(String(c._id), orgId, input, approvedBy ? String(approvedBy) : undefined, { source: 'renewal' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await notify(c, {
      title: `Renewal won but not applied: ${c.title}`,
      body: `The renewal deal was won, but the contract could not be renewed: ${message}. Renew it by hand.`,
    });
    return;
  }
  await CrmContract.updateOne(
    { _id: c._id },
    {
      $push: {
        renewalHistory: {
          at: new Date(),
          action: 'renewed',
          previousEndDate: oldEnd ?? undefined,
          newEndDate: (input.endDate as Date | undefined) ?? oldEnd ?? undefined,
          previousValue: c.value,
          newValue: input.value as number,
          currency: (input.currency as string | undefined) ?? c.currency,
          dealId: oid(deal._id as Id),
          approvedBy,
          by: approvedBy ? 'user' : 'system',
          previousRenewalDate: c.renewalDate ?? undefined,
          previousCurrency: c.currency,
          previousStatus: c.status,
        },
      },
      $unset: { renewalDealId: 1, pendingRenewal: 1 },
    }
  );
  logAudit({
    actorType: 'system',
    actorLabel: 'Contract renewals',
    action: 'contract.renewed',
    resourceType: 'crm_contract',
    resourceId: String(c._id),
    meta: { dealId: String(deal._id), previousEndDate: oldEnd, newEndDate: input.endDate ?? oldEnd, previousValue: c.value, newValue: input.value },
  });
  await notify(c, {
    title: `Contract renewed: ${c.title}`,
    body: `${input.endDate ? `Now runs to ${fmt(input.endDate as Date)}` : 'Term already extended'} · ${(input.currency as string) ?? c.currency} ${input.value} (was ${c.currency} ${c.value})`,
  });
}

/**
 * The contract chain approved a contract's terms (AUT-302). When a renewal won through its deal was waiting for
 * exactly those terms, it is applied now; the renewal runs again, so the deal must still be won.
 */
export async function applyApprovedRenewal(orgId: string, contractId: string, _approverId?: string): Promise<void> {
  const c = await CrmContract.findOne({ _id: contractId, taskflowOrganizationId: toOrgOid(orgId) }).select('pendingRenewal').lean();
  const pending = c?.pendingRenewal;
  if (!pending) return;
  const deal = await CrmDeal.findOne({ _id: pending.dealId, taskflowOrganizationId: toOrgOid(orgId) }).lean();
  if (!deal || deal.status !== 'won') {
    await CrmContract.updateOne({ _id: contractId }, { $unset: { pendingRenewal: 1 } });
    return;
  }
  await renewFromDeal(orgId, deal as unknown as DealLike, pending.actorId ? String(pending.actorId) : null);
}

async function renewalLost(orgId: string, deal: DealLike, actorId?: string | null): Promise<void> {
  const orgOid = toOrgOid(orgId);
  const c = await CrmContract.findOne({ _id: deal.renewalOfContractId, taskflowOrganizationId: orgOid }).lean();
  if (!c || c.status !== 'active') return;
  if ((c.renewalHistory ?? []).some((h) => h.action === 'renewal_lost' && !h.undoneAt && h.dealId && String(h.dealId) === String(deal._id))) return;
  const approvedBy = actorOid(actorId);
  await CrmContract.updateOne(
    { _id: c._id, status: 'active' },
    {
      // It no longer renews by itself: the daily lifecycle job expires it after its end date.
      $set: { autoRenew: false },
      $unset: { renewalDealId: 1 },
      $push: {
        renewalHistory: {
          at: new Date(),
          action: 'renewal_lost',
          previousEndDate: c.endDate,
          previousValue: c.value,
          currency: c.currency,
          dealId: oid(deal._id as Id),
          approvedBy,
          reason: deal.lossReason ? String(deal.lossReason).slice(0, 1000) : undefined,
          by: approvedBy ? 'user' : 'system',
          previousAutoRenew: Boolean(c.autoRenew),
        },
      },
    }
  );
  logAudit({
    actorType: 'system',
    actorLabel: 'Contract renewals',
    action: 'contract.renewal_lost',
    resourceType: 'crm_contract',
    resourceId: String(c._id),
    meta: { dealId: String(deal._id), endDate: c.endDate, reason: deal.lossReason },
  });
  // The end of support is tracked: a checklist up to the day it ends, and the customer's open tickets flagged (AUT-299).
  let offboarding: { tasks: number; ticketsFlagged: number } = { tasks: 0, ticketsFlagged: 0 };
  try {
    const { startOffboarding } = await import('./contractOffboarding');
    offboarding = await startOffboarding(c as never, { dealId: deal._id });
  } catch (err) {
    console.error('[contract offboarding]', err);
  }
  const tickets = offboarding.ticketsFlagged ? ` ${offboarding.ticketsFlagged} open ticket${offboarding.ticketsFlagged === 1 ? ' is' : 's are'} flagged.` : '';
  await notify(c, {
    title: `Renewal lost: ${c.title}`,
    body: `${c.endDate ? `Support ends on ${fmt(c.endDate)}` : 'It will not renew'}${deal.lossReason ? ` (${deal.lossReason})` : ''}. ${offboarding.tasks ? 'The offboarding checklist is on the contract’s obligations.' : 'Plan the end of support.'}${tickets} Tickets lose its SLA once it expires.`,
  });
}

// ── Dashboard ──────────────────────────────────────────────────────────────

type DashContract = Pick<ICrmContract, 'title' | 'status' | 'value' | 'currency' | 'renewalDate' | 'endDate' | 'noticePeriodDays' | 'noticeDeadline' | 'renewalHistory' | 'renewalDealId'> & { _id: unknown };

/** Renewal rate and value kept or lost over the last 12 months, and notice deadlines in the next 90 days. */
export function renewalsSummary(contracts: DashContract[], now = new Date(), toBase?: Parameters<typeof moneyFigure>[2]) {
  const since = now.getTime() - 365 * DAY;
  const retained: Array<{ value: number; currency: string }> = [];
  const lost: Array<{ value: number; currency: string }> = [];
  for (const c of contracts) {
    for (const h of c.renewalHistory ?? []) {
      if (new Date(h.at).getTime() < since || h.undoneAt) continue;
      const currency = h.currency || c.currency || 'USD';
      if (h.action === 'renewed') retained.push({ value: Number(h.newValue ?? c.value) || 0, currency });
      else if (h.action === 'auto_renewed') retained.push({ value: Number(c.value) || 0, currency });
      // The term that actually lapsed counts as lost; a lost renewal deal counts once the contract expires.
      else if (h.action === 'expired') lost.push({ value: Number(c.value) || 0, currency });
    }
  }
  const pendingLoss = contracts.filter(
    (c) => c.status === 'active' && (c.renewalHistory ?? []).some((h) => h.action === 'renewal_lost' && !h.undoneAt && new Date(h.at).getTime() >= since && (!c.endDate || !h.previousEndDate || new Date(h.previousEndDate).getTime() === new Date(c.endDate).getTime()))
  );
  const currency = mainCurrencyOf([...retained, ...lost, ...contracts]);
  const decided = retained.length + lost.length;
  const in90 = now.getTime() + 90 * DAY;
  const today = startOfUtcDay(now).getTime();
  const upcomingNoticeDeadlines = contracts
    .filter((c) => c.status === 'active' && Number(c.noticePeriodDays) > 0)
    .map((c) => ({ c, deadline: c.noticeDeadline ? new Date(c.noticeDeadline) : noticeDeadlineOf(c) }))
    .filter((x): x is { c: DashContract; deadline: Date } => Boolean(x.deadline) && x.deadline!.getTime() >= today && x.deadline!.getTime() <= in90)
    .sort((a, b) => a.deadline.getTime() - b.deadline.getTime())
    .slice(0, 12)
    .map(({ c, deadline }) => ({
      _id: String(c._id),
      title: c.title,
      noticeDeadline: deadline,
      renewalDate: c.renewalDate ?? c.endDate ?? null,
      daysToNotice: Math.ceil((deadline.getTime() - today) / DAY),
      noticePeriodDays: c.noticePeriodDays,
      value: c.value ?? 0,
      currency: c.currency ?? 'USD',
      renewalDealId: c.renewalDealId ? String(c.renewalDealId) : null,
    }));
  return {
    currency,
    renewed: retained.length,
    lost: lost.length,
    pendingLoss: pendingLoss.length,
    /** Share of decided renewals that were kept, in percent; null when none were decided. */
    renewalRate: decided ? Math.round((retained.length / decided) * 1000) / 10 : null,
    retained: moneyFigure(retained, currency, toBase),
    lostValue: moneyFigure(lost, currency, toBase),
    upcomingNoticeDeadlines,
  };
}

/** The open renewal deal of a contract, for its page. */
export async function renewalDealOf(c: { renewalDealId?: Id; taskflowOrganizationId: Id }) {
  if (!c.renewalDealId) return null;
  return CrmDeal.findOne({ _id: c.renewalDealId, taskflowOrganizationId: c.taskflowOrganizationId })
    .select('title status value currency expectedCloseDate ownerId')
    .populate('ownerId', 'name email')
    .lean();
}

export async function assertRenewalOwner(workspaceId: string | null | undefined, userId: unknown): Promise<void> {
  if (userId === null || userId === undefined || userId === '') return;
  if (!mongoose.isValidObjectId(String(userId))) throw new ApiError(400, 'Renewal owner id is not valid');
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const member = await OrganizationMember.exists({ organization: orgOid, user: userId, status: 'active' });
  if (!member) throw new ApiError(400, 'The renewal owner must be an active member of this workspace');
}
