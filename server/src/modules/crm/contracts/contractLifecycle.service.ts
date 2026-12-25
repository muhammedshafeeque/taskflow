import type mongoose from 'mongoose';
import { CrmContract, type ICrmContract } from '../models/crmContract.model';
import { CrmDeal } from '../models/crmDeal.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { logAudit } from '../../auditLogs/logAudit';

/**
 * Contract lifecycle (AUT-131): an active contract whose end date has passed is
 * either extended by one term (autoRenew) or marked expired. A contract covers
 * its whole end date, so it lapses from the next day (UTC).
 */

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 200;
/** A contract many terms behind is caught up in one go, but never forever. */
const MAX_CATCH_UP_TERMS = 60;

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Add whole months, clamping the day (Jan 31 + 1 month = Feb 28/29). */
export function addMonthsUtc(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return target;
}

const CYCLE_MONTHS: Record<string, number> = { monthly: 1, quarterly: 3, annual: 12 };

/**
 * How long one more term is. Contracts are usually written either as
 * Jan 1 – Dec 31 (inclusive) or Jan 1 – Jan 1 (exclusive); both read as 12 months.
 * Anything else repeats the same number of days. With no usable dates the billing
 * cycle decides; a one-time contract has no next term.
 */
export function nextEndDate(
  c: Pick<ICrmContract, 'startDate' | 'endDate' | 'billingCycle'>
): Date | null {
  if (!c.endDate) return null;
  const start = c.startDate ? new Date(c.startDate) : null;
  const end = new Date(c.endDate);
  if (start && end.getTime() > start.getTime()) {
    const dayAfter = new Date(end.getTime() + DAY);
    for (let n = 1; n <= 120; n++) {
      const t = addMonthsUtc(start, n).getTime();
      if (t === dayAfter.getTime()) return new Date(addMonthsUtc(dayAfter, n).getTime() - DAY);
      if (t === end.getTime()) return addMonthsUtc(end, n);
      if (t > dayAfter.getTime()) break;
    }
    return new Date(end.getTime() + (end.getTime() - start.getTime() + DAY));
  }
  const months = CYCLE_MONTHS[c.billingCycle ?? ''];
  return months ? addMonthsUtc(end, months) : null;
}

type Id = mongoose.Types.ObjectId | string | null | undefined;

async function audienceFor(c: { dealId?: Id; taskflowOrganizationId: Id }): Promise<string[]> {
  const deal = c.dealId ? await CrmDeal.findById(c.dealId).select('ownerId').lean() : null;
  const admins = await OrganizationMember.find({ organization: c.taskflowOrganizationId, role: 'org_admin', status: 'active' })
    .select('user')
    .lean();
  return [...new Set([deal?.ownerId, ...admins.map((a) => a.user)].filter(Boolean).map(String))];
}

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export type LifecycleResult = { renewed: number; expired: number };

/** Run once a day (more often is harmless: each step only applies once). */
export async function runContractLifecycle(now = new Date()): Promise<LifecycleResult> {
  const today = startOfUtcDay(now);
  const due = await CrmContract.find({ status: 'active', endDate: { $lt: today } })
    .select('title taskflowOrganizationId dealId startDate endDate renewalDate noticeDeadline autoRenew billingCycle value currency')
    .sort({ endDate: 1 })
    .limit(BATCH)
    .lean();

  const result: LifecycleResult = { renewed: 0, expired: 0 };
  for (const c of due) {
    const oldEnd = new Date(c.endDate as Date);
    let newEnd: Date | null = null;
    let terms = 0;
    if (c.autoRenew) {
      let cur = { startDate: c.startDate, endDate: oldEnd, billingCycle: c.billingCycle };
      while (terms < MAX_CATCH_UP_TERMS) {
        const next = nextEndDate(cur);
        if (!next || next.getTime() <= cur.endDate.getTime()) break;
        terms++;
        cur = { startDate: new Date(cur.endDate.getTime() + DAY), endDate: next, billingCycle: c.billingCycle };
        if (next.getTime() >= today.getTime()) break;
      }
      if (terms && cur.endDate.getTime() >= today.getTime()) newEnd = cur.endDate;
    }

    if (newEnd) {
      const shift = newEnd.getTime() - oldEnd.getTime();
      const set: Record<string, unknown> = { endDate: newEnd };
      if (c.renewalDate) set.renewalDate = new Date(new Date(c.renewalDate).getTime() + shift);
      // The notice deadline moves with the term (AUT-139).
      if (c.noticeDeadline) set.noticeDeadline = new Date(new Date(c.noticeDeadline).getTime() + shift);
      const res = await CrmContract.updateOne(
        { _id: c._id, status: 'active', endDate: oldEnd },
        {
          $set: set,
          $push: { renewalHistory: { at: now, action: 'auto_renewed', previousEndDate: oldEnd, newEndDate: newEnd, terms, by: 'system' } },
        }
      );
      if (!res.modifiedCount) continue;
      result.renewed++;
      // A schedule made from the billing cycle gets the new term's instalments (AUT-140).
      await import('./contractBilling.service')
        .then((m) => m.refreshCycleSchedule(c._id))
        .catch((err) => console.error('[contract billing refresh]', err));
      logAudit({ actorType: 'system', actorLabel: 'Contract lifecycle', action: 'contract.auto_renewed', resourceType: 'crm_contract', resourceId: String(c._id), meta: { previousEndDate: oldEnd, newEndDate: newEnd, terms } });
      await notify(c, {
        title: `Contract auto-renewed: ${c.title}`,
        body: `Now runs to ${fmt(newEnd)} (was ${fmt(oldEnd)})${terms > 1 ? `, ${terms} terms` : ''} · ${c.currency} ${c.value}`,
      });
    } else {
      const res = await CrmContract.updateOne(
        { _id: c._id, status: 'active', endDate: oldEnd },
        {
          $set: { status: 'expired' },
          $push: {
            renewalHistory: { at: now, action: 'expired', previousEndDate: oldEnd, by: 'system' },
            statusHistory: { at: now, from: 'active', to: 'expired', reason: 'End date passed' },
          },
        }
      );
      if (!res.modifiedCount) continue;
      result.expired++;
      logAudit({ actorType: 'system', actorLabel: 'Contract lifecycle', action: 'contract.status_changed', resourceType: 'crm_contract', resourceId: String(c._id), meta: { from: 'active', to: 'expired', reason: 'End date passed' } });
      await notify(c, {
        title: `Contract expired: ${c.title}`,
        body: `Ended ${fmt(oldEnd)} and was not renewed${c.autoRenew ? ' (no next term could be worked out from its dates)' : ''}. Tickets no longer get its SLA.`,
      });
    }
  }
  return result;
}

async function notify(
  c: { _id: unknown; dealId?: Id; taskflowOrganizationId: Id },
  msg: { title: string; body: string }
): Promise<void> {
  const users = await audienceFor(c);
  await Promise.all(
    users.map((userId) =>
      notifyUser({
        userId,
        eventKey: 'contract_renewal_due',
        title: msg.title,
        body: msg.body,
        link: `/contracts/${c._id}`,
        metadata: { contractId: String(c._id) },
      }).catch((err) => console.error('contract lifecycle notify failed', err))
    )
  );
}

/** Mongo filter for contracts that cover `now`: started, and not ended before today. */
export function coversToday(now = new Date()): Record<string, unknown> {
  const today = startOfUtcDay(now);
  return {
    startDate: { $lte: now },
    $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gte: today } }],
  };
}
