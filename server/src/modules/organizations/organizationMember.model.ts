import mongoose, { Document, Schema } from 'mongoose';

export type OrganizationMemberRole = 'org_admin' | 'org_member';
export type OrganizationMemberStatus = 'active' | 'invited' | 'suspended';

export interface IOrganizationMember extends Document {
  organization: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  role: OrganizationMemberRole;
  status: OrganizationMemberStatus;
  lastActiveAt?: Date;
  roleId?: mongoose.Types.ObjectId | null;
  permissionOverrides?: Record<string, unknown>;
  invitedBy?: mongoose.Types.ObjectId;
  /** Set once this person's copy of the workspace default pins was made, or they were already here (AUT-394). */
  defaultPinsApplied?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const organizationMemberSchema = new Schema<IOrganizationMember>(
  {
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    role: { type: String, enum: ['org_admin', 'org_member'], default: 'org_member' },
    status: { type: String, enum: ['active', 'invited', 'suspended'], default: 'active' },
    /** The role this person holds in this workspace (AUT-347); empty means their account role until migrated. */
    roleId: { type: Schema.Types.ObjectId, ref: 'Role', default: null },
    /** Grants and revokes made in this workspace only (AUT-347). */
    permissionOverrides: { type: Schema.Types.Mixed, default: undefined },
    /** Last request in this workspace, kept to about ten minutes (AUT-346). */
    lastActiveAt: { type: Date },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    /** Set once this person's copy of the workspace default pins was made, or they were already here (AUT-394). */
    defaultPinsApplied: { type: Boolean },
  },
  { timestamps: true }
);

organizationMemberSchema.index({ organization: 1, user: 1 }, { unique: true });

export const OrganizationMember = mongoose.model<IOrganizationMember>(
  'OrganizationMember',
  organizationMemberSchema
);
