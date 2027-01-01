import mongoose, { Schema } from 'mongoose';

/**
 * Device lifecycle (AUT-211): requests from Me, handovers the employee signs for, repairs, disposal with a data-wipe
 * record, and stock-takes by scanning asset labels.
 */
type Oid = mongoose.Types.ObjectId;
const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

export const DEVICE_URGENCIES = ['low', 'normal', 'high'] as const;
export const REQUEST_STATUSES = ['pending_approval', 'approved', 'rejected', 'ordering', 'fulfilled', 'cancelled'] as const;
export type DeviceRequestStatus = (typeof REQUEST_STATUSES)[number];

export interface IDeviceRequest {
  _id: Oid;
  taskflowOrganizationId: Oid;
  /** DR-0001. */
  number: string;
  requesterId: Oid;
  employeeId?: Oid;
  category: string;
  reason: string;
  urgency: (typeof DEVICE_URGENCIES)[number];
  status: DeviceRequestStatus;
  decidedBy?: Oid;
  decidedAt?: Date;
  decisionNote?: string;
  /** Fulfilled from stock with this asset. */
  assetId?: Oid;
  /** Bought on this purchase order (a draft until procurement sends it). */
  purchaseOrderId?: Oid;
  fulfilledBy?: Oid;
  fulfilledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const deviceRequestSchema = new Schema<IDeviceRequest>(
  {
    taskflowOrganizationId: orgRef,
    number: { type: String, required: true },
    requesterId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee' },
    category: { type: String, required: true },
    reason: { type: String, required: true, maxlength: 2000 },
    urgency: { type: String, enum: DEVICE_URGENCIES, default: 'normal' },
    status: { type: String, enum: REQUEST_STATUSES, default: 'pending_approval', index: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    decisionNote: { type: String, maxlength: 1000 },
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset' },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    fulfilledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    fulfilledAt: { type: Date },
  },
  { timestamps: true }
);
deviceRequestSchema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });
export const DeviceRequest = mongoose.model<IDeviceRequest>('DeviceRequest', deviceRequestSchema);

export const CONDITIONS = ['new', 'good', 'fair', 'damaged', 'not_working'] as const;
export type Condition = (typeof CONDITIONS)[number];

/** One time a device was with one person: handed over, signed for by them, and given back. */
export interface IAssetHandover {
  _id: Oid;
  taskflowOrganizationId: Oid;
  assetId: Oid;
  userId: Oid;
  requestId?: Oid;
  /** A loaner while the person's own device is in repair. */
  loanerForRepairId?: Oid;
  conditionOut: Condition;
  noteOut?: string;
  handedOverBy: Oid;
  handedOverAt: Date;
  /** The person's own word on receipt. */
  acknowledgedAt?: Date;
  conditionAcknowledged?: Condition;
  acknowledgeNote?: string;
  photoUrls?: string[];
  /** The acceptable-use policy and version they accepted with it. */
  policyId?: Oid;
  policyVersion?: number;
  returnedAt?: Date;
  conditionIn?: Condition;
  noteIn?: string;
  checkedInBy?: Oid;
  createdAt: Date;
  updatedAt: Date;
}

const handoverSchema = new Schema<IAssetHandover>(
  {
    taskflowOrganizationId: orgRef,
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    requestId: { type: Schema.Types.ObjectId, ref: 'DeviceRequest' },
    loanerForRepairId: { type: Schema.Types.ObjectId, ref: 'AssetRepair' },
    conditionOut: { type: String, enum: CONDITIONS, default: 'good' },
    noteOut: { type: String, maxlength: 1000 },
    handedOverBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    handedOverAt: { type: Date, required: true },
    acknowledgedAt: { type: Date },
    conditionAcknowledged: { type: String, enum: CONDITIONS },
    acknowledgeNote: { type: String, maxlength: 1000 },
    photoUrls: { type: [String], default: undefined },
    policyId: { type: Schema.Types.ObjectId, ref: 'DocumentRecord' },
    policyVersion: { type: Number },
    returnedAt: { type: Date },
    conditionIn: { type: String, enum: CONDITIONS },
    noteIn: { type: String, maxlength: 1000 },
    checkedInBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// At most one open handover per device.
// Named, because the plain `assetId: index` above already takes the auto name assetId_1 (AUT-364).
handoverSchema.index({ assetId: 1 }, { name: 'assetId_open_unique', unique: true, partialFilterExpression: { returnedAt: null } });
export const AssetHandover = mongoose.model<IAssetHandover>('AssetHandover', handoverSchema);

export interface IAssetRepair {
  _id: Oid;
  taskflowOrganizationId: Oid;
  assetId: Oid;
  vendorAccountId?: Oid;
  vendorName?: string;
  ticketRef?: string;
  problem?: string;
  sentAt: Date;
  expectedReturn?: Date;
  /** Who had the device, so it goes back to them. */
  holderUserId?: Oid;
  loanerAssetId?: Oid;
  status: 'open' | 'closed';
  returnedAt?: Date;
  cost?: number;
  currency?: string;
  expenseId?: Oid;
  outcome?: string;
  openedBy: Oid;
  closedBy?: Oid;
  createdAt: Date;
  updatedAt: Date;
}

const repairSchema = new Schema<IAssetRepair>(
  {
    taskflowOrganizationId: orgRef,
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset', required: true, index: true },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    vendorName: { type: String, maxlength: 200 },
    ticketRef: { type: String, maxlength: 200 },
    problem: { type: String, maxlength: 2000 },
    sentAt: { type: Date, required: true },
    expectedReturn: { type: Date },
    holderUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    loanerAssetId: { type: Schema.Types.ObjectId, ref: 'Asset' },
    status: { type: String, enum: ['open', 'closed'], default: 'open', index: true },
    returnedAt: { type: Date },
    cost: { type: Number },
    currency: { type: String },
    expenseId: { type: Schema.Types.ObjectId, ref: 'AccountExpense' },
    outcome: { type: String, maxlength: 2000 },
    openedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    closedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// At most one open repair per device; named for the same reason as the handover one (AUT-364).
repairSchema.index({ assetId: 1 }, { name: 'assetId_open_unique', unique: true, partialFilterExpression: { status: 'open' } });
export const AssetRepair = mongoose.model<IAssetRepair>('AssetRepair', repairSchema);

export const STOCK_TAKE_STATUSES = ['open', 'closed'] as const;

export interface IAssetStockTake {
  _id: Oid;
  taskflowOrganizationId: Oid;
  name: string;
  location?: string;
  status: (typeof STOCK_TAKE_STATUSES)[number];
  /** Every device expected, when it started. */
  expectedIds: Oid[];
  scans: Array<{ assetId?: Oid; tag: string; at: Date; by: Oid; expected: boolean }>;
  startedBy: Oid;
  closedBy?: Oid;
  closedAt?: Date;
  /** What closing found missing. */
  missingIds?: Oid[];
  createdAt: Date;
  updatedAt: Date;
}

const stockTakeSchema = new Schema<IAssetStockTake>(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, maxlength: 200 },
    location: { type: String, maxlength: 200 },
    status: { type: String, enum: STOCK_TAKE_STATUSES, default: 'open', index: true },
    expectedIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Asset' }], default: [] },
    scans: {
      type: [{ _id: false, assetId: { type: Schema.Types.ObjectId, ref: 'Asset' }, tag: String, at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, expected: Boolean }],
      default: [],
    },
    startedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    closedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    closedAt: { type: Date },
    missingIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Asset' }], default: undefined },
  },
  { timestamps: true }
);
export const AssetStockTake = mongoose.model<IAssetStockTake>('AssetStockTake', stockTakeSchema);

/** Workspace choices for the device lifecycle. */
export interface IAssetLifecycleSettings {
  taskflowOrganizationId: Oid;
  /** The policy people accept when they sign for a device (a Documents policy, AUT-36). */
  acceptableUsePolicyId?: Oid;
  /** The expense category repair costs are booked to. */
  repairExpenseCategory?: string;
  /** Licence renewal decisions changing the yearly cost by more than this need approval (AUT-213); empty for none. */
  licenceApprovalAbove?: number | null;
}
const settingsSchema = new Schema<IAssetLifecycleSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    acceptableUsePolicyId: { type: Schema.Types.ObjectId, ref: 'DocumentRecord' },
    repairExpenseCategory: { type: String, maxlength: 100 },
    licenceApprovalAbove: { type: Number, default: null },
  },
  { timestamps: true }
);
export const AssetLifecycleSettings = mongoose.model<IAssetLifecycleSettings>('AssetLifecycleSettings', settingsSchema);
