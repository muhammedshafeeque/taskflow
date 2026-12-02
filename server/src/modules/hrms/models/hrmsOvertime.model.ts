import mongoose, { Schema } from 'mongoose';

export type OvertimeStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'paid';
export type OvertimeCompensation = 'pay' | 'comp_off';
/** What kind of day the overtime was worked on: a working day, a day off on their shift (or a weekend), or a holiday. */
export type OvertimeDayKind = 'working' | 'off' | 'holiday';

/**
 * Overtime worked on one day (AUT-57), tied to that day's attendance. Approved by the person's manager or the
 * overtime approval chain, never by whoever worked or filed it. Paid overtime is held by the next draft payroll
 * run (`payrollRunId`) and marked paid with the run; comp-off overtime becomes an earned comp-off day (AUT-55).
 */
export interface IHrmsOvertime {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  /** HR day at UTC midnight. */
  workDate: Date;
  dayKind: OvertimeDayKind;
  /** e.g. "Saturday" or "Diwali"; empty on a working day. */
  dayLabel?: string;
  attendanceId: mongoose.Types.ObjectId;
  minutes: number;
  reason: string;
  compensation: OvertimeCompensation;
  status: OvertimeStatus;
  /** True while pending, approved or paid: one live claim per person and day. */
  live?: boolean;
  requestedBy: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  /** Pay multiplier fixed at approval (working-day or off-day rate). */
  rate?: number;
  /** Comp-off days earned instead of pay, and the comp-off record holding them. */
  compOffDays?: number;
  compOffId?: mongoose.Types.ObjectId | null;
  /** The payroll run paying it; set while a draft holds it and kept once paid. */
  payrollRunId?: mongoose.Types.ObjectId | null;
  /** What the run paid, in the payslip currency. */
  amount?: number;
  currency?: string;
  paidAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsOvertime>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    workDate: { type: Date, required: true },
    dayKind: { type: String, enum: ['working', 'off', 'holiday'], required: true },
    dayLabel: { type: String, default: '' },
    attendanceId: { type: Schema.Types.ObjectId, ref: 'HrmsAttendance', required: true },
    minutes: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    compensation: { type: String, enum: ['pay', 'comp_off'], default: 'pay' },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled', 'paid'], default: 'pending', index: true },
    live: { type: Boolean, default: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    rate: { type: Number },
    compOffDays: { type: Number },
    compOffId: { type: Schema.Types.ObjectId, ref: 'HrmsCompOff', default: null },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'HrmsPayrollRun', default: null, index: true },
    amount: { type: Number },
    currency: { type: String },
    paidAt: { type: Date },
  },
  { timestamps: true }
);
// One claim per person and day; rejected or cancelled claims drop `live`, so the day can be claimed again.
schema.index({ employeeId: 1, workDate: 1 }, { unique: true, partialFilterExpression: { live: true } });

export const HrmsOvertime = mongoose.model<IHrmsOvertime>('HrmsOvertime', schema);
