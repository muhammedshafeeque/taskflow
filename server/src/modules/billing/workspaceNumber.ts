import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { BillingNumberCounter } from './models/billingNumberCounter.model';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A record type numbered from a workspace counter: the collection and the field that holds the number. */
export interface NumberedModel {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: mongoose.Model<any>;
  field: string;
}

/**
 * The next number for a record from an atomic per-workspace counter (AUT-196), the way invoice and journal numbers
 * already work. Numbers never repeat, even after a delete, and two records made at the same moment never share one.
 * The first time a prefix is used the counter starts after the highest number already issued under it (compared as
 * numbers), and a number typed by hand that sits where the counter is gets stepped past.
 */
export async function nextWorkspaceNumber(
  orgOid: mongoose.Types.ObjectId,
  opts: NumberedModel & { kind: string; prefix: string; padding: number; label: string }
): Promise<string> {
  const { model, field, kind, prefix, padding, label } = opts;
  const scope = `${kind}:${prefix}`;

  if (!(await BillingNumberCounter.exists({ taskflowOrganizationId: orgOid, scope }))) {
    const existing = await model
      .find({ taskflowOrganizationId: orgOid, [field]: new RegExp(`^${escapeRegex(prefix)}\\d+$`) })
      .select(field)
      .lean<Array<Record<string, unknown>>>();
    const highest = existing.reduce((m, r) => Math.max(m, Number(String(r[field] ?? '').slice(prefix.length)) || 0), 0);
    try {
      await BillingNumberCounter.updateOne({ taskflowOrganizationId: orgOid, scope }, { $max: { seq: highest } }, { upsert: true });
    } catch (err) {
      // Another request started the same counter at the same moment: theirs is as good as ours.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }

  for (let i = 0; i < 50; i++) {
    const counter = await BillingNumberCounter.findOneAndUpdate(
      { taskflowOrganizationId: orgOid, scope },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    ).lean();
    const number = `${prefix}${String(counter!.seq).padStart(padding, '0')}`;
    if (!(await model.exists({ taskflowOrganizationId: orgOid, [field]: number }))) return number;
  }
  throw new ApiError(409, `Could not find a free ${label} number. Check the numbering settings`);
}
