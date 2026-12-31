import mongoose, { Schema, Document, Types } from 'mongoose';

export interface ICustomerPermissionOverrides {
  granted: string[];
  revoked: string[];
}

export interface ICustomerUser extends Document {
  customerOrgId: Types.ObjectId;
  name: string;
  email: string;
  password: string;
  avatarUrl?: string;
  roleId: Types.ObjectId;
  isOrgAdmin: boolean;
  status: 'active' | 'inactive' | 'pending';
  mustChangePassword: boolean;
  passwordResetToken?: string;
  passwordResetExpires?: Date;
  /** Hashes of recent passwords, newest first, so they aren't used again (AUT-175). */
  passwordHistory?: string[];
  /** When the password was last chosen, for password expiry (AUT-175). */
  passwordChangedAt?: Date | null;
  /** Wrong passwords in a row, and the pause they lead to (AUT-320, as for staff in AUT-172). */
  failedLoginCount?: number;
  lockedUntil?: Date | null;
  refreshTokenJti?: string | null;
  /** Two-factor for portal users (AUT-176), the same fields as staff. */
  twoFactorSecret?: string | null;
  twoFactorEnabled?: boolean;
  /** How many passkeys the person has (AUT-323). */
  passkeyCount?: number;
  twoFactorRecoveryHashes?: string[];
  twoFactorLastStep?: number | null;
  invitedBy?: Types.ObjectId;
  lastLoginAt?: Date;
  permissionOverrides: ICustomerPermissionOverrides;
  createdAt: Date;
  updatedAt: Date;
}

const customerUserSchema = new Schema<ICustomerUser>(
  {
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', required: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    password: { type: String, required: true, select: false },
    avatarUrl: { type: String },
    roleId: { type: Schema.Types.ObjectId, ref: 'CustomerRole', required: true },
    isOrgAdmin: { type: Boolean, default: false },
    status: { type: String, enum: ['active', 'inactive', 'pending'], default: 'pending' },
    mustChangePassword: { type: Boolean, default: true },
    passwordResetToken: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },
    passwordHistory: { type: [String], select: false, default: undefined },
    passwordChangedAt: { type: Date, default: null },
    failedLoginCount: { type: Number, default: 0, select: false },
    lockedUntil: { type: Date, default: null, select: false },
    refreshTokenJti: { type: String, select: false, default: null },
    twoFactorSecret: { type: String, default: null, select: false },
    twoFactorEnabled: { type: Boolean, default: false },
    passkeyCount: { type: Number, default: 0 },
    twoFactorRecoveryHashes: { type: [String], default: undefined, select: false },
    twoFactorLastStep: { type: Number, default: null, select: false },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'CustomerUser' },
    lastLoginAt: { type: Date },
    permissionOverrides: {
      type: {
        granted: { type: [String], default: [] },
        revoked: { type: [String], default: [] },
      },
      default: () => ({ granted: [], revoked: [] }),
    },
  },
  { timestamps: true }
);

customerUserSchema.index({ customerOrgId: 1, email: 1 }, { unique: true });

export const CustomerUser = mongoose.model<ICustomerUser>('CustomerUser', customerUserSchema);
