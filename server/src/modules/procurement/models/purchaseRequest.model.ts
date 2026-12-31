import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

/**
 * A request to buy something, raised by anyone from Me before there is a PO (AUT-201). Procurement may collect vendor
 * quotes, choose one with a reason, and turn it into a draft PO; the requester follows it from Me.
 */
export type PurchaseRequestStatus = 'submitted' | 'quoting' | 'converted' | 'rejected' | 'cancelled';
export const PURCHASE_REQUEST_STATUSES: readonly PurchaseRequestStatus[] = ['submitted', 'quoting', 'converted', 'rejected', 'cancelled'];

export interface IPurchaseQuote {
  _id: mongoose.Types.ObjectId;
  vendorAccountId: mongoose.Types.ObjectId;
  amount: number;
  currency: string;
  validUntil?: Date;
  leadTimeDays?: number;
  reference?: string;
  notes?: string;
  /** The vendor's own quote document (AUT-334), stored like vendor documents. */
  file?: { key: string; originalName: string; mimeType: string; size: number };
  addedBy?: mongoose.Types.ObjectId;
  addedAt: Date;
}

export interface IPurchaseRequest extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  number: string;
  requestedBy: mongoose.Types.ObjectId;
  item: string;
  reason: string;
  details?: string;
  quantity: number;
  estimatedCost: number;
  currency: string;
  projectId?: mongoose.Types.ObjectId;
  department?: string;
  neededBy?: Date;
  status: PurchaseRequestStatus;
  quotes: IPurchaseQuote[];
  chosenQuoteId?: mongoose.Types.ObjectId;
  choiceReason?: string;
  chosenBy?: mongoose.Types.ObjectId;
  purchaseOrderId?: mongoose.Types.ObjectId;
  decidedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  rejectReason?: string;
  history: Array<{ status: PurchaseRequestStatus; at: Date; by?: mongoose.Types.ObjectId; note?: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const quoteSchema = new Schema<IPurchaseQuote>(
  {
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, trim: true },
    validUntil: { type: Date },
    leadTimeDays: { type: Number, min: 0 },
    reference: { type: String, trim: true, maxlength: 80 },
    notes: { type: String, maxlength: 1000 },
    file: { type: new Schema({ key: String, originalName: String, mimeType: String, size: Number }, { _id: false }), default: undefined },
    addedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    addedAt: { type: Date, required: true },
  },
  { _id: true }
);

const schema = new Schema<IPurchaseRequest>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    number: { type: String, required: true, trim: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    item: { type: String, required: true, trim: true, maxlength: 200 },
    reason: { type: String, required: true, trim: true, maxlength: 2000 },
    details: { type: String, trim: true, maxlength: 4000 },
    quantity: { type: Number, default: 1, min: 0 },
    estimatedCost: { type: Number, default: 0, min: 0 },
    currency: { type: String, required: true, uppercase: true, trim: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    department: { type: String, trim: true, maxlength: 120 },
    neededBy: { type: Date },
    status: { type: String, enum: PURCHASE_REQUEST_STATUSES, default: 'submitted', index: true },
    quotes: { type: [quoteSchema], default: [] },
    chosenQuoteId: { type: Schema.Types.ObjectId },
    choiceReason: { type: String, maxlength: 1000 },
    chosenBy: { type: Schema.Types.ObjectId, ref: 'User' },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    rejectReason: { type: String, maxlength: 1000 },
    history: {
      type: [
        {
          _id: false,
          status: { type: String, enum: PURCHASE_REQUEST_STATUSES, required: true },
          at: { type: Date, required: true },
          by: { type: Schema.Types.ObjectId, ref: 'User' },
          note: { type: String, maxlength: 1000 },
        },
      ],
      default: [],
    },
  },
  { timestamps: true }
);

schema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });

schema.plugin(baseCurrencyDefault);
export const PurchaseRequest = mongoose.model<IPurchaseRequest>('PurchaseRequest', schema);
