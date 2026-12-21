/**
 * Salary history (AUT-62): every change to annual CTC, hourly cost rate or pay currency, wherever it is made, with
 * the old and new values, the day it applies from, who made it and why. Shown only as far as the viewer may see pay.
 */
import mongoose from 'mongoose';
import { guardSoon } from '../guard/guard.realtime';
import { logAudit } from '../auditLogs/logAudit';
import { HrmsPayChange, type IHrmsPayChange, type PayChangeSource } from './models/hrmsPayChange.model';
import type { PayAccess } from './payAccess';

type Oid = mongoose.Types.ObjectId;
export type PayState = { annualCtc?: number | null; hourlyCostRate?: number | null; currency?: string | null };
export type PayChangeMeta = { source: PayChangeSource; sourceId?: unknown; reason?: string; effectiveDate: Date; by?: string | null };

const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));

/** What differs between two pay states. The currency counts only while there is a CTC in it. */
export function payDiff(before: PayState, after: PayState) {
  const out: Partial<Pick<IHrmsPayChange, 'annualCtc' | 'hourlyCostRate' | 'currency'>> = {};
  const ctcFrom = num(before.annualCtc);
  const ctcTo = num(after.annualCtc);
  if ((ctcFrom ?? 0) !== (ctcTo ?? 0)) out.annualCtc = { from: ctcFrom, to: ctcTo };
  const rateFrom = num(before.hourlyCostRate);
  const rateTo = num(after.hourlyCostRate);
  if ((rateFrom ?? 0) !== (rateTo ?? 0)) out.hourlyCostRate = { from: rateFrom, to: rateTo };
  const curFrom = before.currency ?? null;
  const curTo = after.currency ?? null;
  if (curFrom !== curTo && ((ctcFrom ?? 0) > 0 || (ctcTo ?? 0) > 0)) out.currency = { from: curFrom, to: curTo };
  return out;
}

/** Records a change if anything changed; the audit entry says what changed, never the amounts. */
export async function recordPayChange(orgOid: Oid, employeeId: unknown, before: PayState, after: PayState, meta: PayChangeMeta) {
  const diff = payDiff(before, after);
  if (!Object.keys(diff).length) return null;
  const doc = await HrmsPayChange.create({
    taskflowOrganizationId: orgOid,
    employeeId,
    effectiveDate: meta.effectiveDate,
    ...diff,
    currencyAfter: after.currency || before.currency || 'USD',
    source: meta.source,
    sourceId: meta.sourceId ? new mongoose.Types.ObjectId(String(meta.sourceId)) : null,
    reason: meta.reason?.trim().slice(0, 1000) || undefined,
    by: meta.by ? new mongoose.Types.ObjectId(meta.by) : null,
  });
  if (meta.by) {
    logAudit({
      userId: meta.by,
      action: 'hr.pay.change',
      resourceType: 'employee',
      resourceId: String(employeeId),
      meta: { payChangeId: String(doc._id), source: meta.source, changed: Object.keys(diff), effectiveDate: meta.effectiveDate.toISOString().slice(0, 10), reason: meta.reason ?? null },
    });
  }
  guardSoon(orgOid, 'payroll_pay_change', 'access_own_record');
  return doc;
}

/** Someone's salary history, oldest first, cut to what the viewer may see (AUT-10). */
export async function payHistoryFor(employeeId: unknown, access: PayAccess) {
  if (!access.see && !access.seeRate) return [];
  const rows = await HrmsPayChange.find({ employeeId }).populate('by', 'name').sort({ effectiveDate: 1, createdAt: 1 }).lean();
  return rows
    .map((r) => {
      const out: Record<string, unknown> = { _id: r._id, effectiveDate: r.effectiveDate, source: r.source, sourceId: r.sourceId, reason: r.reason, by: r.by, createdAt: r.createdAt };
      if (access.see) {
        if (r.annualCtc) out.annualCtc = r.annualCtc;
        if (r.currency) out.currency = r.currency;
        out.currencyAfter = r.currencyAfter;
      }
      if (access.seeRate && r.hourlyCostRate) out.hourlyCostRate = r.hourlyCostRate;
      return out;
    })
    .filter((r) => r.annualCtc || r.hourlyCostRate || r.currency);
}
