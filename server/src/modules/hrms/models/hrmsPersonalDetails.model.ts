import mongoose, { Schema } from 'mongoose';
import type { DetailSection } from '../myDetails';

/**
 * Personal details kept apart from the employee record (AUT-184), so lists of people never carry them. ID numbers are
 * stored encrypted with their last four characters for masked display.
 */
export interface IHrmsPersonalDetails {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  legalName?: string;
  personalEmail?: string;
  maritalStatus?: string;
  address?: { line1?: string; line2?: string; city?: string; state?: string; postalCode?: string; country?: string } | null;
  emergencyContact?: { name?: string; relationship?: string; phone?: string } | null;
  idNumbers: Array<{ type: string; numberEnc: string; last4: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const personalSchema = new Schema<IHrmsPersonalDetails>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    legalName: { type: String, trim: true },
    personalEmail: { type: String, trim: true, lowercase: true },
    maritalStatus: { type: String, trim: true },
    address: { type: new Schema({ line1: String, line2: String, city: String, state: String, postalCode: String, country: String }, { _id: false }), default: null },
    emergencyContact: { type: new Schema({ name: String, relationship: String, phone: String }, { _id: false }), default: null },
    idNumbers: { type: [new Schema({ type: { type: String, required: true }, numberEnc: { type: String, required: true }, last4: { type: String, required: true } }, { _id: false })], default: [] },
  },
  { timestamps: true }
);
personalSchema.index({ taskflowOrganizationId: 1, employeeId: 1 }, { unique: true });
export const HrmsPersonalDetails = mongoose.model<IHrmsPersonalDetails>('HrmsPersonalDetails', personalSchema);

export type DetailChangeState = 'pending' | 'applied' | 'rejected' | 'cancelled';

/**
 * One change to someone's details (AUT-184): saved at once (`direct`, `hr`) or waiting for HR (`approval`). It is
 * also the history: what it said before and after, masked, who asked, who decided and when. The new value itself is
 * kept encrypted until it is applied, then dropped.
 */
export interface IHrmsDetailChange {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  section: DetailSection;
  mode: 'direct' | 'approval' | 'hr';
  state: DetailChangeState;
  from: string;
  to: string;
  valueEnc?: string | null;
  reason?: string;
  proof?: { key?: string; originalName?: string; mimeType?: string; size?: number } | null;
  /** Why a bank change was flagged as close to payroll; empty when it was not. */
  nearPayroll?: string | null;
  requestedBy: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decisionNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const changeSchema = new Schema<IHrmsDetailChange>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    section: { type: String, required: true },
    mode: { type: String, enum: ['direct', 'approval', 'hr'], required: true },
    state: { type: String, enum: ['pending', 'applied', 'rejected', 'cancelled'], required: true, index: true },
    from: { type: String, default: '' },
    to: { type: String, default: '' },
    valueEnc: { type: String, default: null, select: false },
    reason: { type: String },
    proof: { type: new Schema({ key: String, originalName: String, mimeType: String, size: Number }, { _id: false }), default: null },
    nearPayroll: { type: String, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionNote: String,
  },
  { timestamps: true }
);
changeSchema.index({ taskflowOrganizationId: 1, employeeId: 1, createdAt: -1 });
export const HrmsDetailChange = mongoose.model<IHrmsDetailChange>('HrmsDetailChange', changeSchema);
