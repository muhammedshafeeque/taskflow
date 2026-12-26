import mongoose, { Schema } from 'mongoose';

export type AttendanceRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
/** manager: waiting for the reporting manager · hr: approved by the manager, waiting for HR. */
export type AttendanceRequestStage = 'manager' | 'hr';

/**
 * A request from Me about attendance (AUT-183): a correction for a past day (a missed punch, a wrong mark) or work from
 * home on days ahead. The reporting manager approves it, then HR when the workspace asks for that or the day's payroll
 * is closed; nobody approves their own. Approving it changes the days with `source: regularized` and keeps what they
 * said before in the day's history.
 */
export interface IHrmsAttendanceRequest {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  kind: 'correction' | 'wfh';
  dates: Date[];
  status: 'present' | 'remote' | 'half_day';
  inTime?: string;
  outTime?: string;
  reason: string;
  attachment?: { key?: string; originalName?: string; mimeType?: string; size?: number } | null;
  state: AttendanceRequestStatus;
  stage: AttendanceRequestStage;
  closedMonths: string[];
  requestedBy: mongoose.Types.ObjectId;
  managerDecision?: { by?: mongoose.Types.ObjectId; at?: Date; note?: string } | null;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsAttendanceRequest>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    kind: { type: String, enum: ['correction', 'wfh'], required: true },
    /** HR days at UTC midnight: one for a correction, each working day asked for for work from home. */
    dates: { type: [Date], required: true },
    status: { type: String, enum: ['present', 'remote', 'half_day'], required: true },
    /** "HH:MM" in and out for a correction, when given. */
    inTime: { type: String, default: '' },
    outTime: { type: String, default: '' },
    reason: { type: String, required: true },
    attachment: { type: new Schema({ key: String, originalName: String, mimeType: String, size: Number }, { _id: false }), default: null },
    state: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending', index: true },
    stage: { type: String, enum: ['manager', 'hr'], default: 'manager' },
    /** The day is in a payroll month that is closed: HR with payroll rights approves it, and the difference goes into the next run. */
    closedMonths: { type: [String], default: [] },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    managerDecision: { type: new Schema({ by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, note: String }, { _id: false }), default: null },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionNote: String,
  },
  { timestamps: true }
);
schema.index({ employeeId: 1, dates: 1, state: 1 });

export const HrmsAttendanceRequest = mongoose.model<IHrmsAttendanceRequest>('HrmsAttendanceRequest', schema);
