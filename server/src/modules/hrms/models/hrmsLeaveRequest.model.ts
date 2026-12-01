import mongoose, { Document, Schema } from 'mongoose';

export type LeaveType = 'annual' | 'sick' | 'casual' | 'unpaid' | 'comp_off';
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface IHrmsLeaveRequest extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  type: LeaveType;
  /** Company-defined leave type (preferred over the legacy `type`). */
  leaveTypeId?: mongoose.Types.ObjectId | null;
  halfDay?: boolean;
  status: LeaveStatus;
  startDate: Date;
  endDate: Date;
  days: number;
  reason?: string;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  /** Days charged to each leave year, when the leave spans two (AUT-39). */
  yearSplit?: Array<{ year: number; days: number }>;
  /** Comp-off leave (AUT-55): which earned claims it used, so cancelling gives exactly those days back. */
  compOffLots?: Array<{ claimId: mongoose.Types.ObjectId; days: number }>;
  createdAt: Date;
  updatedAt: Date;
}

const hrmsLeaveRequestSchema = new Schema<IHrmsLeaveRequest>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    leaveTypeId: { type: Schema.Types.ObjectId, ref: 'HrmsLeaveType', default: null },
    halfDay: { type: Boolean, default: false },
    type: { type: String, enum: ['annual', 'sick', 'casual', 'unpaid', 'comp_off'], default: 'annual' },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending', index: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    days: { type: Number, required: true, min: 0.5 },
    reason: { type: String },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    yearSplit: { type: [{ _id: false, year: Number, days: Number }], default: undefined },
    compOffLots: { type: [{ _id: false, claimId: { type: Schema.Types.ObjectId, ref: 'HrmsCompOff' }, days: Number }], default: undefined },
  },
  { timestamps: true }
);

export const HrmsLeaveRequest = mongoose.model<IHrmsLeaveRequest>('HrmsLeaveRequest', hrmsLeaveRequestSchema);
