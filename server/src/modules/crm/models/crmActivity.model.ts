import mongoose, { Document, Schema } from 'mongoose';

/** The standard types; a workspace can add its own in Core → Pick lists (AUT-245). */
export type CrmActivityType = 'call' | 'meeting' | 'email' | 'task' | 'note' | 'demo' | 'follow_up' | (string & {});

export interface ICrmActivity extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  type: CrmActivityType;
  subject: string;
  body?: string;
  dueAt?: Date;
  completedAt?: Date;
  assigneeId?: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  relatedType: 'account' | 'contact' | 'lead' | 'deal' | 'ticket';
  relatedId: mongoose.Types.ObjectId;
  mailMessageId?: mongoose.Types.ObjectId;
  /** A customer who asked for this in the portal (AUT-303); createdBy is then the staff member it went to. */
  requestedByCustomer?: { customerUserId: mongoose.Types.ObjectId; name?: string; email?: string };
  createdAt: Date;
  updatedAt: Date;
}

const crmActivitySchema = new Schema<ICrmActivity>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    // Checked against the workspace's activity types when saved (AUT-245).
    type: { type: String, required: true, trim: true },
    subject: { type: String, required: true, trim: true },
    body: { type: String },
    dueAt: { type: Date },
    completedAt: { type: Date },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    relatedType: { type: String, enum: ['account', 'contact', 'lead', 'deal', 'ticket'], required: true },
    relatedId: { type: Schema.Types.ObjectId, required: true, index: true },
    mailMessageId: { type: Schema.Types.ObjectId, ref: 'MailMessage' },
    requestedByCustomer: {
      type: new Schema({ customerUserId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true }, name: String, email: String }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

crmActivitySchema.index({ taskflowOrganizationId: 1, relatedType: 1, relatedId: 1, createdAt: -1 });

crmActivitySchema.index({ completedAt: 1, dueAt: 1 });

export const CrmActivity = mongoose.model<ICrmActivity>('CrmActivity', crmActivitySchema);
