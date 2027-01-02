import mongoose, { Document, Schema } from 'mongoose';

export interface IOrganization extends Document {
  name: string;
  slug: string;
  description?: string;
  logoUrl?: string;
  /** Slugs used before, so old links keep working (AUT-343). */
  previousSlugs?: string[];
  /** Set when the owner asked to delete it (AUT-345): it stays archived until then, and can be restored. */
  deletionScheduledFor?: Date;
  deletionRequestedBy?: mongoose.Types.ObjectId;
  /** Ownership offered to this member, who has to accept (AUT-346). The owner is createdBy. */
  pendingOwnerId?: mongoose.Types.ObjectId;
  /** Most people in this workspace, set by a platform admin (AUT-349). Empty means no limit of its own. */
  seatLimit?: number | null;
  /** When the workspace first had default Quick Access pins (AUT-394): people who join from then on get a copy. */
  defaultPinsSince?: Date | null;
  createdBy: mongoose.Types.ObjectId;
  status: 'active' | 'archived';
  createdAt: Date;
  updatedAt: Date;
}

const organizationSchema = new Schema<IOrganization>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, default: '' },
    logoUrl: { type: String, trim: true },
    previousSlugs: { type: [String], default: [], index: true },
    deletionScheduledFor: { type: Date, index: true },
    deletionRequestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    pendingOwnerId: { type: Schema.Types.ObjectId, ref: 'User' },
    seatLimit: { type: Number, default: null, min: 1 },
    defaultPinsSince: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
  },
  { timestamps: true }
);

organizationSchema.index({ createdBy: 1 });

export const Organization = mongoose.model<IOrganization>('Organization', organizationSchema);
