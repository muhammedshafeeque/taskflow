import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

/** A key of the workspace's asset categories (AUT-246); laptop, desktop, mobile, server, network, peripheral and other by default. */
export type AssetCategory = string;
export type AssetStatus = 'in_stock' | 'assigned' | 'in_repair' | 'retired' | 'disposed';
export const ASSET_STATUSES: readonly AssetStatus[] = ['in_stock', 'assigned', 'in_repair', 'retired', 'disposed'];

/** One move of an asset (AUT-205): who had it before and after, when, in what condition, and who recorded it. */
export type AssetMoveAction = 'created' | 'checked_out' | 'checked_in' | 'transferred' | 'repair' | 'retired' | 'disposed' | 'restored';
export interface IAssetMove {
  _id?: mongoose.Types.ObjectId;
  action: AssetMoveAction;
  fromUserId?: mongoose.Types.ObjectId;
  toUserId?: mongoose.Types.ObjectId;
  status: AssetStatus;
  at: Date;
  by?: mongoose.Types.ObjectId;
  condition?: string;
  note?: string;
}

/** How a device left the company, kept for audit (AUT-211). */
export interface IAssetDisposal {
  status: 'pending' | 'approved' | 'rejected';
  method: string;
  /** Buyer, recycler or charity. */
  party?: string;
  value?: number;
  currency?: string;
  disposedOn?: Date;
  wipeCertificateUrl?: string;
  /** Why there is no wipe certificate (a lost or stolen device). */
  wipeNotNeededReason?: string;
  notes?: string;
  requestedBy: mongoose.Types.ObjectId;
  requestedAt: Date;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  decisionNote?: string;
  journalId?: mongoose.Types.ObjectId;
  gainOrLoss?: number;
  postingNote?: string;
}

export interface IAsset extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  assetTag: string;
  name: string;
  category: AssetCategory;
  status: AssetStatus;
  serialNumber?: string;
  manufacturer?: string;
  deviceModel?: string;
  assignedUserId?: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  vendorAccountId?: mongoose.Types.ObjectId;
  purchaseOrderId?: mongoose.Types.ObjectId;
  /** Which line of the PO it came from (AUT-199). */
  purchaseOrderLine?: number;
  projectId?: mongoose.Types.ObjectId;
  /** The team that looks after it; warranty and AMC reminders go to its lead and members (AUT-206). */
  ownerTeamId?: mongoose.Types.ObjectId;
  location?: string;
  purchaseDate?: Date;
  purchaseCost?: number;
  currency: string;
  warrantyExpiry?: Date;
  amcExpiry?: Date;
  // server/infra specifics
  ipAddress?: string;
  hostname?: string;
  environment?: string;
  /** MAC addresses, lower case, for matching discovery reports (AUT-210). */
  macAddresses?: string[];
  /** What the discovery feed last reported for this device (AUT-210). */
  discovered?: {
    os?: string;
    cpu?: number;
    ramGb?: number;
    ips?: string[];
    software?: Array<{ name: string; version?: string }>;
    lastSeenAt?: Date;
    source?: string;
  };
  /** Installed software, from the list or typed (AUT-272). */
  installedSoftware?: Array<{ product?: string; name: string; version?: string; eolOn?: Date }>;
  /** Earliest end of support among the installed software, and whether one has ended with no date (AUT-272). */
  softwareEndsOn?: Date;
  softwareEnded?: boolean;
  notes?: string;
  /** Every check-out, check-in, transfer, repair, retirement and disposal, oldest first (AUT-205). */
  history: IAssetMove[];
  retiredAt?: Date;
  disposal?: IAssetDisposal;
  /** Fixed-asset accounting (AUT-212): its class, when and at what cost it was capitalised, and depreciation so far. */
  assetClassId?: mongoose.Types.ObjectId;
  capitalisedOn?: Date;
  capitalisedCost?: number;
  accumulatedDepreciation?: number;
  /** The last month depreciation was posted for (YYYY-MM). */
  depreciatedThrough?: string;
  createdAt: Date;
  updatedAt: Date;
}

const assetSchema = new Schema<IAsset>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    assetTag: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    category: { type: String, default: 'laptop', index: true },
    status: { type: String, enum: ASSET_STATUSES, default: 'in_stock', index: true },
    serialNumber: { type: String },
    manufacturer: { type: String },
    deviceModel: { type: String },
    assignedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    purchaseOrderLine: { type: Number },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    ownerTeamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam' },
    location: { type: String },
    purchaseDate: { type: Date },
    purchaseCost: { type: Number, default: 0 },
    currency: { type: String, required: true },
    warrantyExpiry: { type: Date, index: true },
    amcExpiry: { type: Date, index: true },
    ipAddress: { type: String },
    hostname: { type: String },
    environment: { type: String },
    macAddresses: { type: [String], default: undefined },
    discovered: {
      type: {
        _id: false,
        os: String,
        cpu: Number,
        ramGb: Number,
        ips: [String],
        software: [{ _id: false, name: String, version: String }],
        lastSeenAt: Date,
        source: String,
      },
      default: undefined,
    },
    installedSoftware: { type: [{ _id: false, product: String, name: { type: String, required: true }, version: String, eolOn: Date }], default: undefined },
    softwareEndsOn: { type: Date, index: true },
    softwareEnded: { type: Boolean },
    notes: { type: String },
    history: {
      type: [
        new Schema(
          {
            action: { type: String, enum: ['created', 'checked_out', 'checked_in', 'transferred', 'repair', 'retired', 'disposed', 'restored'], required: true },
            fromUserId: { type: Schema.Types.ObjectId, ref: 'User' },
            toUserId: { type: Schema.Types.ObjectId, ref: 'User' },
            status: { type: String, enum: ASSET_STATUSES, required: true },
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User' },
            condition: { type: String, maxlength: 60 },
            note: { type: String, maxlength: 1000 },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
    retiredAt: { type: Date },
    disposal: {
      type: {
        _id: false,
        status: { type: String, enum: ['pending', 'approved', 'rejected'] },
        method: String,
        party: String,
        value: Number,
        currency: String,
        disposedOn: Date,
        wipeCertificateUrl: String,
        wipeNotNeededReason: String,
        notes: String,
        requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        requestedAt: Date,
        approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        approvedAt: Date,
        decisionNote: String,
        /** The gain or loss journal, or why none was posted (AUT-212). */
        journalId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
        gainOrLoss: Number,
        postingNote: String,
      },
      default: undefined,
    },
    assetClassId: { type: Schema.Types.ObjectId, ref: 'AssetClass', index: true },
    capitalisedOn: { type: Date },
    capitalisedCost: { type: Number },
    accumulatedDepreciation: { type: Number, default: 0 },
    depreciatedThrough: { type: String },
  },
  { timestamps: true }
);

assetSchema.index({ taskflowOrganizationId: 1, assetTag: 1 }, { unique: true });
assetSchema.index({ taskflowOrganizationId: 1, 'history.fromUserId': 1 });
assetSchema.index({ taskflowOrganizationId: 1, 'history.toUserId': 1 });
assetSchema.index({ taskflowOrganizationId: 1, serialNumber: 1 });
assetSchema.index({ taskflowOrganizationId: 1, hostname: 1 });
assetSchema.index({ taskflowOrganizationId: 1, macAddresses: 1 });
assetSchema.index({ taskflowOrganizationId: 1, 'discovered.software.name': 1 });

assetSchema.plugin(baseCurrencyDefault);
export const Asset = mongoose.model<IAsset>('Asset', assetSchema);
