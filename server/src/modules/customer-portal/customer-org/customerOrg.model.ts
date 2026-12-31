import mongoose, { Schema, Document, Types } from 'mongoose';
import { phoneFieldsPlugin } from '../../core/phoneFields.plugin';

export interface ICustomerOrg extends Document {
  name: string;
  slug: string;
  /** Parent TaskFlow workspace that owns this customer company */
  taskflowOrganizationId?: Types.ObjectId;
  logo?: string;
  description?: string;
  contactEmail: string;
  contactPhone?: string;
  contactPhoneE164?: string;
  status: 'active' | 'inactive' | 'suspended';
  crmAccountId?: Types.ObjectId;
  /** The customer's own admin requires two-factor for everyone in it (AUT-176). */
  requireTwoFactor?: boolean;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const customerOrgSchema = new Schema<ICustomerOrg>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    logo: { type: String },
    description: { type: String },
    contactEmail: { type: String, required: true, lowercase: true, trim: true },
    contactPhone: { type: String },
    status: { type: String, enum: ['active', 'inactive', 'suspended'], default: 'active' },
    crmAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', default: null },
    requireTwoFactor: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

// The international form beside the typed number, for WhatsApp matching and duplicate checks (AUT-362).
customerOrgSchema.plugin(phoneFieldsPlugin, { fields: [{ path: 'contactPhone', e164: 'contactPhoneE164' }] });

export const CustomerOrg = mongoose.model<ICustomerOrg>('CustomerOrg', customerOrgSchema);
