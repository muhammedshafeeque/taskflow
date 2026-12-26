/**
 * The smallest group whose diversity totals or survey answers may be shown (AUT-188, AUT-190). Below it, a total
 * could point to one person, so it is hidden. A workspace setting, 5 unless HR changes it.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';

export const DEFAULT_MIN_GROUP_SIZE = 5;
export const MIN_GROUP_SIZE_RANGE = { min: 3, max: 50 } as const;

const schema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    minGroupSize: { type: Number, default: DEFAULT_MIN_GROUP_SIZE, min: MIN_GROUP_SIZE_RANGE.min, max: MIN_GROUP_SIZE_RANGE.max },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsPrivacySettings = mongoose.model('HrmsPrivacySettings', schema);

export async function minGroupSize(orgOid: mongoose.Types.ObjectId): Promise<number> {
  const s = await HrmsPrivacySettings.findOne({ taskflowOrganizationId: orgOid }).select('minGroupSize').lean();
  return (s as { minGroupSize?: number } | null)?.minGroupSize ?? DEFAULT_MIN_GROUP_SIZE;
}

export async function setMinGroupSize(orgOid: mongoose.Types.ObjectId, value: unknown, userId: string): Promise<number> {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_GROUP_SIZE_RANGE.min || n > MIN_GROUP_SIZE_RANGE.max) {
    throw new ApiError(400, `The minimum group size must be a whole number from ${MIN_GROUP_SIZE_RANGE.min} to ${MIN_GROUP_SIZE_RANGE.max}`);
  }
  const before = await minGroupSize(orgOid);
  await HrmsPrivacySettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { minGroupSize: n, updatedBy: userId }, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  logAudit({ userId, action: 'hr.privacy.min_group_size', resourceType: 'hrms', resourceId: String(orgOid), meta: { before, after: n } });
  return n;
}

/** Counts with every group smaller than the minimum folded into "Fewer than N", so no small group shows. */
export function suppressSmall(counts: Record<string, number>, min: number): Record<string, number> {
  const out: Record<string, number> = {};
  let hidden = 0;
  for (const [k, v] of Object.entries(counts)) {
    if (v >= min) out[k] = v;
    else hidden += v;
  }
  // A lone hidden group of one could still be worked out by subtraction, so the rest is only shown when it is big enough too.
  if (hidden >= min) out[`Other (groups under ${min})`] = hidden;
  return out;
}
