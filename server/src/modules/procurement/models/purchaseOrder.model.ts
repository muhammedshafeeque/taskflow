import mongoose, { Document, Schema } from 'mongoose';
import { legalEntityPlugin } from '../../core/legalEntity.plugin';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type PoStatus = 'draft' | 'pending_approval' | 'approved' | 'ordered' | 'partially_received' | 'received' | 'cancelled';
export const PO_STATUSES: readonly PoStatus[] = ['draft', 'pending_approval', 'approved', 'ordered', 'partially_received', 'received', 'cancelled'];
export type PoCategory = 'hardware' | 'software' | 'services' | 'subscription' | 'other';
/** What receiving a line makes in Assets (AUT-199): physical assets, a licence with seats, or nothing (services). */
export type PoLineProvision = 'asset' | 'license' | 'none';
export const ASSET_CATEGORIES = ['laptop', 'desktop', 'mobile', 'server', 'network', 'peripheral', 'other'] as const;

export interface IPurchaseOrderLine {
  description: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  /** Accepted so far over all receipts (AUT-199). Unset on POs received before receipts existed: those count as fully received. */
  receivedQty?: number;
  /** Delivered but turned away (damaged, wrong item) over all receipts. They don't count as received. */
  rejectedQty?: number;
  /** Chosen per line; unset means the PO category's default (hardware: asset, software/subscription: licence, else none). */
  provision?: PoLineProvision;
  /** Asset category for the assets this line makes; unset means guessed from the description. */
  assetCategory?: (typeof ASSET_CATEGORIES)[number];
  /** How much of what was received already has assets or seats in Assets (AUT-203). */
  provisionedQty?: number;
}

/** One delivery against the PO (AUT-199). */
export interface IPurchaseOrderReceipt {
  _id: mongoose.Types.ObjectId;
  date: Date;
  deliveryNote?: string;
  lines: Array<{ lineIndex: number; receivedQty: number; rejectedQty: number; rejectReason?: string }>;
  receivedBy?: mongoose.Types.ObjectId;
  assetsCreated: number;
  licensesCreated: number;
  createdAt: Date;
}

export interface IPurchaseOrder extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  poNumber: string;
  title: string;
  vendorAccountId: mongoose.Types.ObjectId;
  category: PoCategory;
  status: PoStatus;
  currency: string;
  lines: IPurchaseOrderLine[];
  /** Tax % applied to the subtotal; carried onto bills made from the PO (AUT-198). */
  taxRate?: number;
  receipts: IPurchaseOrderReceipt[];
  /** Bumped by every bill made or changed against this PO, so two bills at once can't both use the last of it (AUT-198). */
  billingRev?: number;
  subtotal: number;
  taxTotal: number;
  total: number;
  expectedDate?: Date;
  orderedDate?: Date;
  receivedDate?: Date;
  contractId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  requestedBy?: mongoose.Types.ObjectId;
  /** The department whose budget it spends (AUT-201). */
  department?: string;
  /** The purchase request it was raised from (AUT-201). */
  purchaseRequestId?: mongoose.Types.ObjectId;
  /** Over budget when last checked, and by how much, in words (AUT-201). */
  budgetWarning?: string;
  /** Sent to the vendor as a PDF (AUT-201): when last, to whom, by whom, how many times. */
  sentToVendorAt?: Date;
  sentToVendorEmail?: string;
  sentToVendorBy?: mongoose.Types.ObjectId;
  sentToVendorCount?: number;
  firstApprovedBy?: mongoose.Types.ObjectId;
  firstApprovedAt?: Date;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  provisionedAt?: Date;
  /** Why making assets after the last delivery stopped part-way; cleared once Retry finishes it (AUT-203). */
  provisionError?: string;
  /** First time it was sent for approval (AUT-197). A PO that was ever submitted can be cancelled but not deleted. */
  submittedAt?: Date;
  cancelledAt?: Date;
  cancelledBy?: mongoose.Types.ObjectId;
  cancelReason?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IPurchaseOrderLine>(
  {
    description: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    unitPrice: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    receivedQty: { type: Number, min: 0 },
    rejectedQty: { type: Number, min: 0 },
    provision: { type: String, enum: ['asset', 'license', 'none'] },
    assetCategory: { type: String, enum: ASSET_CATEGORIES },
    provisionedQty: { type: Number, min: 0 },
  },
  { _id: false }
);

const receiptSchema = new Schema(
  {
    date: { type: Date, required: true },
    deliveryNote: { type: String, trim: true, maxlength: 60 },
    lines: {
      type: [
        {
          _id: false,
          lineIndex: { type: Number, required: true, min: 0 },
          receivedQty: { type: Number, default: 0, min: 0 },
          rejectedQty: { type: Number, default: 0, min: 0 },
          rejectReason: { type: String, maxlength: 300 },
        },
      ],
      default: [],
    },
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    assetsCreated: { type: Number, default: 0 },
    licensesCreated: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

const purchaseOrderSchema = new Schema<IPurchaseOrder>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    poNumber: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true, index: true },
    category: { type: String, enum: ['hardware', 'software', 'services', 'subscription', 'other'], default: 'hardware' },
    status: { type: String, enum: PO_STATUSES, default: 'draft', index: true },
    currency: { type: String, required: true },
    lines: { type: [lineSchema], default: [] },
    taxRate: { type: Number, min: 0 },
    receipts: { type: [receiptSchema], default: [] },
    billingRev: { type: Number, default: 0 },
    subtotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    expectedDate: { type: Date },
    orderedDate: { type: Date },
    receivedDate: { type: Date },
    contractId: { type: Schema.Types.ObjectId, ref: 'CrmContract' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    department: { type: String, trim: true, maxlength: 120 },
    purchaseRequestId: { type: Schema.Types.ObjectId, ref: 'PurchaseRequest' },
    budgetWarning: { type: String, maxlength: 500 },
    sentToVendorAt: { type: Date },
    sentToVendorEmail: { type: String, trim: true, lowercase: true, maxlength: 320 },
    sentToVendorBy: { type: Schema.Types.ObjectId, ref: 'User' },
    sentToVendorCount: { type: Number, default: 0 },
    firstApprovedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    firstApprovedAt: { type: Date },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    provisionedAt: { type: Date },
    provisionError: { type: String, maxlength: 500 },
    submittedAt: { type: Date },
    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelReason: { type: String, maxlength: 500 },
    notes: { type: String },
  },
  { timestamps: true }
);

purchaseOrderSchema.index({ taskflowOrganizationId: 1, poNumber: 1 }, { unique: true });

// The legal entity that issues it (AUT-195).
purchaseOrderSchema.plugin(legalEntityPlugin, { projectField: 'projectId' });
purchaseOrderSchema.plugin(baseCurrencyDefault);
export const PurchaseOrder = mongoose.model<IPurchaseOrder>('PurchaseOrder', purchaseOrderSchema);
