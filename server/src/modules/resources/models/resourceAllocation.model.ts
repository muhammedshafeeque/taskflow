import mongoose, { Document, Schema } from 'mongoose';
import '../../crm/models/crmQuote.model'; // `quoteId` is populated wherever allocations are read

export interface IResourceAllocation extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  /** Empty only for a team reserved from a quotation, until the deal has a project (AUT-107). */
  projectId?: mongoose.Types.ObjectId | null;
  /** Quotation the booking was reserved from. */
  quoteId?: mongoose.Types.ObjectId | null;
  /** A tentative reservation is removed after this day. */
  expiresAt?: Date | null;
  /** Commitment 1–100 */
  percent: number;
  startDate: Date;
  endDate?: Date | null;
  billable: boolean;
  softBooked: boolean;
  roleLabel?: string;
  notes?: string;
  /** Staffing demand this allocation fulfils, if any. */
  demandId?: mongoose.Types.ObjectId | null;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const resourceAllocationSchema = new Schema<IResourceAllocation>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
      default: null,
      required: function (this: { quoteId?: unknown }) {
        return !this.quoteId;
      },
      index: true,
    },
    quoteId: { type: Schema.Types.ObjectId, ref: 'CrmQuote', default: null, index: true },
    expiresAt: { type: Date },
    percent: { type: Number, required: true, min: 1, max: 100 },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    billable: { type: Boolean, default: true },
    softBooked: { type: Boolean, default: false },
    roleLabel: { type: String, trim: true },
    notes: { type: String },
    demandId: { type: Schema.Types.ObjectId, ref: 'ResourceDemand', default: null, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

resourceAllocationSchema.index({ taskflowOrganizationId: 1, userId: 1, startDate: 1 });
resourceAllocationSchema.index({ taskflowOrganizationId: 1, projectId: 1 });

export const ResourceAllocation = mongoose.model<IResourceAllocation>(
  'ResourceAllocation',
  resourceAllocationSchema
);
