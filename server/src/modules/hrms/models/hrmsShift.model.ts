import mongoose, { Schema } from 'mongoose';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

/**
 * A work shift (AUT-56): hours, an unpaid break, and the weekdays it is worked. A shift whose end is not after its
 * start crosses midnight; the day it starts on is the working day.
 */
export interface IHrmsShift {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  /** "HH:MM", 24-hour. */
  startTime: string;
  endTime: string;
  breakMinutes: number;
  crossesMidnight: boolean;
  /** 0 = Sunday … 6 = Saturday. */
  workingDays: number[];
  color?: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const shiftSchema = new Schema<IHrmsShift>(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    startTime: { type: String, required: true },
    endTime: { type: String, required: true },
    breakMinutes: { type: Number, default: 0, min: 0 },
    crossesMidnight: { type: Boolean, default: false },
    workingDays: { type: [Number], default: [1, 2, 3, 4, 5] },
    color: { type: String },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
shiftSchema.index({ taskflowOrganizationId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
export const HrmsShift = mongoose.model<IHrmsShift>('HrmsShift', shiftSchema);

/**
 * Who works a shift, from a day to a day (inclusive; no end = until changed). For a person or a whole team
 * (Resources → Teams). A person's own assignment beats their team's, which beats the company weekend.
 */
export interface IHrmsShiftAssignment {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  shiftId: mongoose.Types.ObjectId;
  employeeId?: mongoose.Types.ObjectId | null;
  teamId?: mongoose.Types.ObjectId | null;
  /** HR days at UTC midnight. */
  startDate: Date;
  endDate?: Date | null;
  note?: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const assignmentSchema = new Schema<IHrmsShiftAssignment>(
  {
    taskflowOrganizationId: orgRef,
    shiftId: { type: Schema.Types.ObjectId, ref: 'HrmsShift', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', default: null, index: true },
    teamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam', default: null, index: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    note: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
assignmentSchema.index({ taskflowOrganizationId: 1, startDate: 1 });
export const HrmsShiftAssignment = mongoose.model<IHrmsShiftAssignment>('HrmsShiftAssignment', assignmentSchema);
