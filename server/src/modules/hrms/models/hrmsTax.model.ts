import mongoose, { Schema } from 'mongoose';
import type { TaxRegime, TaxSection } from '../taxPlanning';

/**
 * A financial year for tax planning (AUT-186): when people declare and when they send proofs, the regimes and the
 * sections, all set by HR. `taxRuleCode` names the statutory income-tax rule (AUT-59) whose monthly amount payroll
 * works out from each person's declaration instead.
 */
export interface IHrmsTaxYear {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  label: string;
  startPeriod: string;
  declarationOpens?: Date | null;
  declarationCloses?: Date | null;
  proofOpens?: Date | null;
  proofCloses?: Date | null;
  regimes: TaxRegime[];
  defaultRegime: string;
  sections: TaxSection[];
  taxRuleCode: string;
  /** Which ID on My details (AUT-184) is the tax number for the export, such as PAN or TIN. */
  taxIdType?: string;
  active: boolean;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const bandSchema = new Schema({ from: { type: Number, required: true }, to: { type: Number, default: null }, rate: { type: Number, required: true } }, { _id: false });
const regimeSchema = new Schema(
  {
    code: { type: String, required: true },
    name: { type: String, required: true },
    bands: { type: [bandSchema], default: [] },
    standardDeduction: { type: Number, default: 0 },
    allowsSections: { type: Boolean, default: true },
    rebateIncomeLimit: { type: Number, default: null },
    rebateMax: { type: Number, default: null },
    cessPercent: { type: Number, default: 0 },
  },
  { _id: false }
);
const sectionSchema = new Schema(
  { code: { type: String, required: true }, name: { type: String, required: true }, limit: { type: Number, default: null }, regimes: { type: [String], default: [] }, needsLandlord: { type: Boolean, default: false }, help: String },
  { _id: false }
);

const yearSchema = new Schema<IHrmsTaxYear>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    label: { type: String, required: true, trim: true },
    startPeriod: { type: String, required: true },
    declarationOpens: { type: Date, default: null },
    declarationCloses: { type: Date, default: null },
    proofOpens: { type: Date, default: null },
    proofCloses: { type: Date, default: null },
    regimes: { type: [regimeSchema], default: [] },
    defaultRegime: { type: String, default: '' },
    sections: { type: [sectionSchema], default: [] },
    taxRuleCode: { type: String, required: true, trim: true },
    taxIdType: { type: String, default: '' },
    active: { type: Boolean, default: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
yearSchema.index({ taskflowOrganizationId: 1, startPeriod: 1 }, { unique: true });
export const HrmsTaxYear = mongoose.model<IHrmsTaxYear>('HrmsTaxYear', yearSchema);

export type TaxItemStatus = 'declared' | 'submitted' | 'verified' | 'rejected';
export interface IHrmsTaxItem {
  _id: mongoose.Types.ObjectId;
  section: string;
  description: string;
  declared: number;
  proofAmount?: number | null;
  proofs: Array<{ key: string; originalName?: string; mimeType?: string; size?: number; at: Date }>;
  landlord?: { name?: string; taxId?: string; address?: string; monthlyRent?: number } | null;
  status: TaxItemStatus;
  verifiedAmount?: number | null;
  reviewNote?: string;
  reviewedBy?: mongoose.Types.ObjectId | null;
  reviewedAt?: Date | null;
}

/** One person's declaration for one year: the regime, then what they plan to claim per section, and the proofs. */
export interface IHrmsTaxDeclaration {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  taxYearId: mongoose.Types.ObjectId;
  regime: string;
  items: IHrmsTaxItem[];
  declaredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const itemSchema = new Schema<IHrmsTaxItem>({
  section: { type: String, required: true },
  description: { type: String, default: '' },
  declared: { type: Number, default: 0, min: 0 },
  proofAmount: { type: Number, default: null },
  proofs: { type: [new Schema({ key: { type: String, required: true }, originalName: String, mimeType: String, size: Number, at: Date }, { _id: false })], default: [] },
  landlord: { type: new Schema({ name: String, taxId: String, address: String, monthlyRent: Number }, { _id: false }), default: null },
  status: { type: String, enum: ['declared', 'submitted', 'verified', 'rejected'], default: 'declared' },
  verifiedAmount: { type: Number, default: null },
  reviewNote: String,
  reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  reviewedAt: { type: Date, default: null },
});

const declarationSchema = new Schema<IHrmsTaxDeclaration>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    taxYearId: { type: Schema.Types.ObjectId, ref: 'HrmsTaxYear', required: true, index: true },
    regime: { type: String, default: '' },
    items: { type: [itemSchema], default: [] },
    declaredAt: { type: Date, default: null },
  },
  { timestamps: true }
);
declarationSchema.index({ taxYearId: 1, employeeId: 1 }, { unique: true });
export const HrmsTaxDeclaration = mongoose.model<IHrmsTaxDeclaration>('HrmsTaxDeclaration', declarationSchema);
