import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type LicenseStatus = 'active' | 'expired' | 'cancelled';

export interface IAssetLicense extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  vendor?: string;
  vendorAccountId?: mongoose.Types.ObjectId;
  status: LicenseStatus;
  seatsTotal: number;
  /** Always the number of people in assignedUserIds (AUT-204); kept for reports and older readers. */
  seatsUsed: number;
  seatCost?: number;
  /** How often seatCost is billed (AUT-206); spend is normalised to a year from it. */
  billingPeriod: 'monthly' | 'yearly';
  currency: string;
  renewalDate?: Date;
  purchaseOrderId?: mongoose.Types.ObjectId;
  /** Which line of the PO it came from, so later deliveries add seats to it (AUT-199). */
  purchaseOrderLine?: number;
  assignedUserIds: mongoose.Types.ObjectId[];
  /** Seats given and taken back, oldest first (AUT-204). */
  seatHistory: Array<{ action: 'assigned' | 'released'; userId: mongoose.Types.ObjectId; at: Date; by?: mongoose.Types.ObjectId; note?: string }>;
  /** Installed software whose name contains this counts as a copy of the licence (AUT-210). */
  softwareMatch?: string;
  notes?: string;
  /** Who holds each seat and how they got it (AUT-213); assignedUserIds stays the plain list. */
  seats?: Array<{ userId: mongoose.Types.ObjectId; assignedAt: Date; source: 'manual' | 'rule'; ruleId?: mongoose.Types.ObjectId; lastUsedAt?: Date; usageSource?: string; warnedAt?: Date }>;
  /** Who decides the renewal (AUT-213). */
  ownerUserId?: mongoose.Types.ObjectId;
  /** A seat not used for this many days is suggested for reclaim. */
  reclaimAfterDays?: number;
  /** How many days before renewal the owner is asked to decide. */
  decisionLeadDays?: number;
  /** A cancellation decided at renewal: the licence ends on this day. */
  cancelAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const assetLicenseSchema = new Schema<IAssetLicense>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    vendor: { type: String },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    status: { type: String, enum: ['active', 'expired', 'cancelled'], default: 'active', index: true },
    seatsTotal: { type: Number, default: 1 },
    seatsUsed: { type: Number, default: 0 },
    seatCost: { type: Number, default: 0 },
    billingPeriod: { type: String, enum: ['monthly', 'yearly'], default: 'yearly' },
    currency: { type: String, required: true },
    renewalDate: { type: Date, index: true },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    purchaseOrderLine: { type: Number },
    assignedUserIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    seatHistory: {
      type: [
        {
          _id: false,
          action: { type: String, enum: ['assigned', 'released'], required: true },
          userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          at: { type: Date, required: true },
          by: { type: Schema.Types.ObjectId, ref: 'User' },
          note: { type: String, maxlength: 500 },
        },
      ],
      default: [],
    },
    softwareMatch: { type: String, trim: true },
    notes: { type: String },
    seats: {
      type: [
        {
          _id: false,
          userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          assignedAt: { type: Date, required: true },
          source: { type: String, enum: ['manual', 'rule'], default: 'manual' },
          ruleId: { type: Schema.Types.ObjectId, ref: 'LicenseEntitlementRule' },
          lastUsedAt: { type: Date },
          usageSource: { type: String },
          warnedAt: { type: Date },
        },
      ],
      default: undefined,
    },
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    reclaimAfterDays: { type: Number, default: 60, min: 1 },
    decisionLeadDays: { type: Number, default: 30, min: 1 },
    cancelAt: { type: Date },
  },
  { timestamps: true }
);

// Used seats are counted from the people holding one, never typed (AUT-204).
assetLicenseSchema.pre('save', function () {
  this.seatsUsed = (this.assignedUserIds ?? []).length;
});
assetLicenseSchema.index({ taskflowOrganizationId: 1, assignedUserIds: 1 });

assetLicenseSchema.plugin(baseCurrencyDefault);
export const AssetLicense = mongoose.model<IAssetLicense>('AssetLicense', assetLicenseSchema);
