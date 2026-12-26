import mongoose, { Document, Schema } from 'mongoose';

export type AttendanceStatus = 'present' | 'remote' | 'absent' | 'half_day' | 'holiday';
/** Who set the day's status (AUT-180): the person, HR, clock punches, approved leave or the system. */
export type AttendanceSource = 'self' | 'hr' | 'punch' | 'leave' | 'system' | 'regularized';

export interface IHrmsAttendance extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  date: Date;
  status: AttendanceStatus;
  hoursWorked: number;
  /** Approved overtime for the day (AUT-57). */
  overtimeMinutes?: number;
  /** From clock punches (AUT-58): first in, last out, paired time, and what HR should look at. */
  firstIn?: Date | null;
  lastOut?: Date | null;
  workedMinutes?: number | null;
  punchCount?: number;
  punchFlags?: string[];
  lateMinutes?: number;
  earlyMinutes?: number;
  note?: string;
  source?: AttendanceSource | null;
  markedBy?: mongoose.Types.ObjectId | null;
  /** What the day said before each approved correction or work-from-home request (AUT-183), newest last. */
  history?: Array<{ at: Date; by?: mongoose.Types.ObjectId | null; requestId?: mongoose.Types.ObjectId | null; reason?: string; from: { status?: string | null; hoursWorked?: number | null; firstIn?: Date | null; lastOut?: Date | null; source?: string | null } | null }>;
  createdAt: Date;
  updatedAt: Date;
}

const hrmsAttendanceSchema = new Schema<IHrmsAttendance>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    date: { type: Date, required: true },
    status: { type: String, enum: ['present', 'remote', 'absent', 'half_day', 'holiday'], default: 'present' },
    hoursWorked: { type: Number, default: 8 },
    overtimeMinutes: { type: Number, default: 0 },
    firstIn: { type: Date, default: null },
    lastOut: { type: Date, default: null },
    workedMinutes: { type: Number, default: null },
    punchCount: { type: Number, default: 0 },
    punchFlags: { type: [String], default: [] },
    lateMinutes: { type: Number, default: 0 },
    earlyMinutes: { type: Number, default: 0 },
    note: { type: String },
    source: { type: String, enum: ['self', 'hr', 'punch', 'leave', 'system', 'regularized'], default: null },
    markedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    history: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
            requestId: { type: Schema.Types.ObjectId, ref: 'HrmsAttendanceRequest', default: null },
            reason: String,
            from: { type: new Schema({ status: String, hoursWorked: Number, firstIn: Date, lastOut: Date, source: String }, { _id: false }), default: null },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true }
);

hrmsAttendanceSchema.index({ taskflowOrganizationId: 1, employeeId: 1, date: 1 }, { unique: true });

export const HrmsAttendance = mongoose.model<IHrmsAttendance>('HrmsAttendance', hrmsAttendanceSchema);
