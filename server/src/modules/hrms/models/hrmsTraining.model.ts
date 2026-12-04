import mongoose, { Schema } from 'mongoose';

/**
 * A training HR asks people to take (AUT-64): a course from a provider, mandatory or optional, valid for some months
 * after completion (0 = never expires), assigned to everyone or to teams, levels, departments and people.
 */
export interface IHrmsTraining {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  title: string;
  provider?: string;
  description?: string;
  /** Where to take it: a course page or booking link. */
  link?: string;
  mandatory: boolean;
  /** Months a completion stays valid; 0 = it never expires. */
  validMonths: number;
  /** Days someone has to complete it, counted from when it first reached them (see HrmsTrainingAssignee). */
  dueDays: number;
  certificateRequired: boolean;
  everyone: boolean;
  teamIds: mongoose.Types.ObjectId[];
  levels: string[];
  departments: string[];
  employeeIds: mongoose.Types.ObjectId[];
  active: boolean;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const trainingSchema = new Schema<IHrmsTraining>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    title: { type: String, required: true, trim: true },
    provider: { type: String, trim: true },
    description: { type: String },
    link: { type: String, trim: true },
    mandatory: { type: Boolean, default: false },
    validMonths: { type: Number, default: 0, min: 0, max: 120 },
    dueDays: { type: Number, default: 30, min: 0, max: 365 },
    certificateRequired: { type: Boolean, default: false },
    everyone: { type: Boolean, default: false },
    teamIds: { type: [{ type: Schema.Types.ObjectId, ref: 'ResourceTeam' }], default: [] },
    levels: { type: [String], default: [] },
    departments: { type: [String], default: [] },
    employeeIds: { type: [{ type: Schema.Types.ObjectId, ref: 'HrmsEmployee' }], default: [] },
    active: { type: Boolean, default: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const HrmsTraining = mongoose.model<IHrmsTraining>('HrmsTraining', trainingSchema);

/** Someone completed a training (on Me, or recorded by HR), with the certificate when there is one. */
export interface IHrmsTrainingCompletion {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  trainingId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  /** Calendar day (UTC midnight). */
  completedOn: Date;
  /** Calendar day it stops counting, from the training's validity at the time; null = never. */
  expiresOn: Date | null;
  certificate?: { key: string; originalName: string; mimeType: string; size: number } | null;
  note?: string;
  recordedBy?: mongoose.Types.ObjectId | null;
  /** HR took it back (wrong certificate, not really done), with why. */
  removedAt?: Date | null;
  removedBy?: mongoose.Types.ObjectId | null;
  removedReason?: string;
  createdAt: Date;
}

const completionSchema = new Schema<IHrmsTrainingCompletion>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    trainingId: { type: Schema.Types.ObjectId, ref: 'HrmsTraining', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    completedOn: { type: Date, required: true },
    expiresOn: { type: Date, default: null },
    certificate: {
      type: new Schema({ key: { type: String, required: true }, originalName: String, mimeType: String, size: Number }, { _id: false }),
      default: null,
    },
    note: { type: String },
    recordedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    removedAt: { type: Date, default: null },
    removedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    removedReason: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
completionSchema.index({ trainingId: 1, employeeId: 1, completedOn: -1 });

export const HrmsTrainingCompletion = mongoose.model<IHrmsTrainingCompletion>('HrmsTrainingCompletion', completionSchema);

/**
 * When a training first reached someone: added to its audience directly, or by joining a team, level or department it
 * covers. Due dates count from here (or from joining, if later), and this is when they are told about it.
 */
export interface IHrmsTrainingAssignee {
  trainingId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  since: Date;
}
const assigneeSchema = new Schema<IHrmsTrainingAssignee>({
  trainingId: { type: Schema.Types.ObjectId, ref: 'HrmsTraining', required: true },
  employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
  since: { type: Date, required: true },
});
assigneeSchema.index({ trainingId: 1, employeeId: 1 }, { unique: true });

export const HrmsTrainingAssignee = mongoose.model<IHrmsTrainingAssignee>('HrmsTrainingAssignee', assigneeSchema);
