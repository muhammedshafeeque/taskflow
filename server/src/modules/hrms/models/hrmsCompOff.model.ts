import mongoose, { Schema } from 'mongoose';

export type CompOffStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

/**
 * A claim for a comp-off day (AUT-55): someone worked a weekend or holiday and asks for a day off in return.
 * Once approved it is a "lot" of earned leave: `remaining` days of the comp-off leave type, usable until `expiresOn`.
 */
export interface IHrmsCompOff {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  /** The weekend or holiday worked, at UTC midnight like other HR days. */
  workDate: Date;
  /** Why the day is claimable, e.g. "Saturday" or "Diwali". */
  dayLabel: string;
  attendanceId: mongoose.Types.ObjectId;
  days: number;
  reason?: string;
  status: CompOffStatus;
  /** True while pending or approved: one live claim per person and day. */
  live?: boolean;
  requestedBy: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  leaveTypeId?: mongoose.Types.ObjectId;
  /** First day the earned days can no longer be used; null = never expires. */
  expiresOn?: Date | null;
  /** Earned days not yet taken as leave. */
  remaining: number;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsCompOff>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    workDate: { type: Date, required: true },
    dayLabel: { type: String, default: '' },
    attendanceId: { type: Schema.Types.ObjectId, ref: 'HrmsAttendance', required: true },
    days: { type: Number, required: true, enum: [0.5, 1] },
    reason: { type: String },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending', index: true },
    live: { type: Boolean, default: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    leaveTypeId: { type: Schema.Types.ObjectId, ref: 'HrmsLeaveType' },
    expiresOn: { type: Date, default: null },
    remaining: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);
// A day can be claimed once: rejected or cancelled claims drop `live`, so the day can be claimed again.
schema.index({ employeeId: 1, workDate: 1 }, { unique: true, partialFilterExpression: { live: true } });

export const HrmsCompOff = mongoose.model<IHrmsCompOff>('HrmsCompOff', schema);
