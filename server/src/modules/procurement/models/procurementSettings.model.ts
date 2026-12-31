import mongoose, { Document, Schema } from 'mongoose';

export interface IProcurementApproverLimit {
  userId?: mongoose.Types.ObjectId;
  roleId?: mongoose.Types.ObjectId;
  maxAmount: number;
}

/** Per-workspace approval limits and two-step approval thresholds for purchase orders. */
export interface IProcurementSettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** PO totals above this require a second distinct approver; null disables the threshold. */
  singleApproverLimit: number | null;
  /** Maximum PO total allowed when submitting or approving; null means unlimited. */
  maxOrderAmount: number | null;
  /** Users eligible to provide the second approval when total > singleApproverLimit; empty allows any other approver. */
  secondApproverIds: mongoose.Types.ObjectId[];
  /** Optional per-user or per-role maximum approval amounts (userId takes precedence over roleId). */
  approverLimits: IProcurementApproverLimit[];
  /** Prefix and number of digits for new purchase order numbers (AUT-196), e.g. PO- and 4 give PO-0001. */
  poNumberPrefix: string;
  poNumberPadding: number;
  /** Bills from a PO are checked against what was ordered, or what was received (three-way match, AUT-198). */
  billMatchBasis: 'ordered' | 'received';
  /** How far over the ordered or received amount a bill may go, in %, before it counts as over. */
  billTolerancePercent: number;
  /** A bill over the PO is refused, or saved and held for an approver to accept the difference. */
  billOverAction: 'block' | 'approval';
  /** New vendors must be approved before POs or bills can be raised to them (AUT-200). */
  requireVendorApproval: boolean;
  requiredVendorDocuments?: string[];
  /** Prefix and digits for automatic asset tags (AUT-203), e.g. AST- and 4 give AST-0001. */
  assetTagPrefix: string;
  assetTagPadding: number;
  /** What happens when a PO goes over its project or department budget (AUT-201): a warning, or it can't be sent for approval or approved. */
  budgetAction: 'warn' | 'block';
  /** A spending budget per department for a calendar year (AUT-201). */
  departmentBudgets: Array<{ department: string; year: number; amount: number; currency: string }>;
  /** Terms printed on every PO sent to a vendor (AUT-201). */
  poTerms: string;
  createdAt: Date;
  updatedAt: Date;
}

const approverLimitSchema = new Schema<IProcurementApproverLimit>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    roleId: { type: Schema.Types.ObjectId, ref: 'Role' },
    maxAmount: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const procurementSettingsSchema = new Schema<IProcurementSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    singleApproverLimit: { type: Number, default: null, min: 0 },
    maxOrderAmount: { type: Number, default: null, min: 0 },
    secondApproverIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    approverLimits: { type: [approverLimitSchema], default: [] },
    poNumberPrefix: { type: String, default: 'PO-' },
    poNumberPadding: { type: Number, default: 4, min: 1, max: 9 },
    billMatchBasis: { type: String, enum: ['ordered', 'received'], default: 'ordered' },
    billTolerancePercent: { type: Number, default: 0, min: 0, max: 100 },
    billOverAction: { type: String, enum: ['block', 'approval'], default: 'block' },
    requireVendorApproval: { type: Boolean, default: false },
    /** Vendor document kinds that must be on file and not expired before a PO is raised to the vendor (AUT-332). */
    requiredVendorDocuments: { type: [String], default: [] },
    assetTagPrefix: { type: String, default: 'AST-' },
    assetTagPadding: { type: Number, default: 4, min: 1, max: 9 },
    budgetAction: { type: String, enum: ['warn', 'block'], default: 'warn' },
    departmentBudgets: {
      type: [
        {
          _id: false,
          department: { type: String, required: true, trim: true, maxlength: 120 },
          year: { type: Number, required: true, min: 2000, max: 2200 },
          amount: { type: Number, required: true, min: 0 },
          currency: { type: String, required: true, uppercase: true, trim: true },
        },
      ],
      default: [],
    },
    poTerms: { type: String, default: '', maxlength: 4000 },
  },
  { timestamps: true }
);

export const ProcurementSettings = mongoose.model<IProcurementSettings>(
  'ProcurementSettings',
  procurementSettingsSchema
);
