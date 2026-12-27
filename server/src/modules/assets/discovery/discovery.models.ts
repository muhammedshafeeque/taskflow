import mongoose, { Document, Schema } from 'mongoose';

/** Keeping the inventory current: discovery keys, the review queue and settings (AUT-210). */

export interface IDiscoveryKey extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  keyPrefix: string;
  keyHash: string;
  revokedAt?: Date;
  lastUsedAt?: Date;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
}

const keySchema = new Schema<IDiscoveryKey>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    keyPrefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    revokedAt: { type: Date },
    lastUsedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const DiscoveryKey = mongoose.model<IDiscoveryKey>('DiscoveryKey', keySchema);

export const DISCOVERY_ITEM_KINDS = ['unknown', 'conflict'] as const;
export interface IDiscoveryItem extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** unknown: nothing in the inventory matches; conflict: the report matches more than one asset. */
  kind: (typeof DISCOVERY_ITEM_KINDS)[number];
  status: 'open' | 'accepted' | 'dismissed';
  /** Serial, else hostname, else first MAC: repeat reports of one device update one entry. */
  matchKey: string;
  report: Record<string, unknown>;
  candidates: Array<{ assetId: mongoose.Types.ObjectId; matchedOn: string }>;
  firstSeenAt: Date;
  lastSeenAt: Date;
  seenCount: number;
  resolvedBy?: mongoose.Types.ObjectId;
  resolvedAt?: Date;
  resolution?: string;
  assetId?: mongoose.Types.ObjectId;
}

const itemSchema = new Schema<IDiscoveryItem>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: DISCOVERY_ITEM_KINDS, required: true },
    status: { type: String, enum: ['open', 'accepted', 'dismissed'], default: 'open' },
    matchKey: { type: String, required: true },
    report: { type: Schema.Types.Mixed, default: {} },
    candidates: { type: [{ _id: false, assetId: { type: Schema.Types.ObjectId, ref: 'Asset' }, matchedOn: String }], default: [] },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    seenCount: { type: Number, default: 1 },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    resolvedAt: { type: Date },
    resolution: { type: String },
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset' },
  },
  { timestamps: true }
);
itemSchema.index({ taskflowOrganizationId: 1, status: 1, lastSeenAt: -1 });
// One open entry per device.
itemSchema.index({ taskflowOrganizationId: 1, matchKey: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });

export const DiscoveryItem = mongoose.model<IDiscoveryItem>('DiscoveryItem', itemSchema);

export interface IDiscoverySettings extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** Devices that reported before but not for this many days are flagged as stale. */
  staleDays: number;
}

export const DiscoverySettings = mongoose.model<IDiscoverySettings>(
  'DiscoverySettings',
  new Schema<IDiscoverySettings>(
    {
      taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
      staleDays: { type: Number, default: 30, min: 1, max: 365 },
    },
    { timestamps: true }
  )
);
