import mongoose, { Schema } from 'mongoose';

/** Software licence lifecycle (AUT-213): who gets seats, and what is decided at renewal. */
type Oid = mongoose.Types.ObjectId;
const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

/**
 * Who is entitled to a seat: everyone who matches every filled-in condition (and any one value within a condition).
 * assign: the seat is given at once; task: IT is asked to give it.
 */
export interface ILicenseEntitlementRule {
  _id: Oid;
  taskflowOrganizationId: Oid;
  licenseId: Oid;
  name: string;
  teamIds: Oid[];
  departments: string[];
  designations: string[];
  levels: string[];
  roleIds: Oid[];
  action: 'assign' | 'task';
  active: boolean;
  createdBy: Oid;
  createdAt: Date;
  updatedAt: Date;
}

const ruleSchema = new Schema<ILicenseEntitlementRule>(
  {
    taskflowOrganizationId: orgRef,
    licenseId: { type: Schema.Types.ObjectId, ref: 'AssetLicense', required: true, index: true },
    name: { type: String, required: true, maxlength: 200 },
    teamIds: { type: [{ type: Schema.Types.ObjectId, ref: 'ResourceTeam' }], default: [] },
    departments: { type: [String], default: [] },
    designations: { type: [String], default: [] },
    levels: { type: [String], default: [] },
    roleIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Role' }], default: [] },
    action: { type: String, enum: ['assign', 'task'], default: 'assign' },
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);
export const LicenseEntitlementRule = mongoose.model<ILicenseEntitlementRule>('LicenseEntitlementRule', ruleSchema);

export const RENEWAL_CHOICES = ['renew', 'reduce', 'cancel'] as const;
export type RenewalChoice = (typeof RENEWAL_CHOICES)[number];

export interface ILicenseRenewalDecision {
  _id: Oid;
  taskflowOrganizationId: Oid;
  licenseId: Oid;
  renewalDate: Date;
  status: 'open' | 'pending_approval' | 'decided' | 'rejected';
  /** What the owner saw when asked. */
  snapshot: { seatsTotal: number; assigned: number; installed: number | null; unusedSeats: number; utilisationPercent: number; annualCost: number; currency: string; suggestedSeats: number; suggestedSaving: number };
  choice?: RenewalChoice;
  newSeats?: number;
  /** Change in yearly cost from the choice: negative is a saving. */
  annualChange?: number;
  note?: string;
  decidedBy?: Oid;
  decidedAt?: Date;
  approvedBy?: Oid;
  rejectionNote?: string;
  purchaseOrderId?: Oid;
  appliedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const decisionSchema = new Schema<ILicenseRenewalDecision>(
  {
    taskflowOrganizationId: orgRef,
    licenseId: { type: Schema.Types.ObjectId, ref: 'AssetLicense', required: true, index: true },
    renewalDate: { type: Date, required: true },
    status: { type: String, enum: ['open', 'pending_approval', 'decided', 'rejected'], default: 'open', index: true },
    snapshot: {
      _id: false,
      seatsTotal: Number,
      assigned: Number,
      installed: { type: Number, default: null },
      unusedSeats: Number,
      utilisationPercent: Number,
      annualCost: Number,
      currency: String,
      suggestedSeats: Number,
      suggestedSaving: Number,
    },
    choice: { type: String, enum: RENEWAL_CHOICES },
    newSeats: { type: Number },
    annualChange: { type: Number },
    note: { type: String, maxlength: 2000 },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectionNote: { type: String, maxlength: 1000 },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    appliedAt: { type: Date },
  },
  { timestamps: true }
);
// One decision per licence per renewal date.
decisionSchema.index({ licenseId: 1, renewalDate: 1 }, { unique: true });
export const LicenseRenewalDecision = mongoose.model<ILicenseRenewalDecision>('LicenseRenewalDecision', decisionSchema);
