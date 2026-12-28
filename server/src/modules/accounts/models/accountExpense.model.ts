import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type ExpenseStatus = 'draft' | 'submitted' | 'approved' | 'paid' | 'rejected' | 'void';
export type ExpenseCategory =
  | 'payroll'
  | 'software'
  | 'hardware'
  | 'infrastructure'
  | 'travel'
  | 'marketing'
  | 'office'
  | 'professional_services'
  | 'other';

export interface IAccountExpense extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  reference: string;
  description: string;
  /** From the configurable category list (Accounts settings). */
  category: string;
  receiptUrls: string[];
  /** SHA-256 of each stored receipt, worked out by the control guard (AUT-110). */
  receiptHashes?: string[];
  reimbursable: boolean;
  status: ExpenseStatus;
  vendorAccountId?: mongoose.Types.ObjectId;
  purchaseOrderId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  amount: number;
  currency: string;
  expenseDate: Date;
  paidDate?: Date;
  submittedBy?: mongoose.Types.ObjectId;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  /** First of two approvals, when the claim is above the two-step threshold. */
  firstApprovedBy?: mongoose.Types.ObjectId;
  firstApprovedAt?: Date;
  rejectedBy?: mongoose.Types.ObjectId;
  rejectedAt?: Date;
  voidReason?: string;
  voidedAt?: Date;
  voidedBy?: mongoose.Types.ObjectId;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const accountExpenseSchema = new Schema<IAccountExpense>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reference: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    category: {
      type: String,
      default: 'other',
      index: true,
    },
    /** void: an approved or paid claim taken back with a reason; its journal entries are reversed (AUT-162). */
    status: { type: String, enum: ['draft', 'submitted', 'approved', 'paid', 'rejected', 'void'], default: 'submitted', index: true },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    amount: { type: Number, required: true, default: 0 },
    currency: { type: String, required: true },
    expenseDate: { type: Date, required: true },
    paidDate: { type: Date },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    firstApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    firstApprovedAt: { type: Date },
    rejectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: { type: Date },
    voidReason: { type: String },
    voidedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    notes: { type: String },
    /** Uploaded receipt URLs (from /api/uploads). */
    receiptUrls: { type: [String], default: [] },
    receiptHashes: { type: [String], default: undefined },
    /** Employee paid personally and must be reimbursed. */
    reimbursable: { type: Boolean, default: false },
  },
  { timestamps: true }
);

accountExpenseSchema.index({ taskflowOrganizationId: 1, reference: 1 }, { unique: true });

accountExpenseSchema.plugin(baseCurrencyDefault);
export const AccountExpense = mongoose.model<IAccountExpense>('AccountExpense', accountExpenseSchema);
