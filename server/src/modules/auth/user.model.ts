import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';
import type { PermissionException } from './permissionExceptions';

export type UserRole = 'user' | 'admin';

export enum UserType {
  TASKFLOW = 'taskflow',
  CUSTOMER = 'customer',
}

export enum AuthProvider {
  LOCAL = 'local',
  GOOGLE = 'google',
  MICROSOFT = 'microsoft',
  /** A workspace's own single sign-on (AUT-177). */
  SSO = 'sso',
}

export interface IPermissionOverrides {
  granted: string[];
  revoked: string[];
  /** Why, by whom and until when (AUT-99). */
  details?: PermissionException[];
}

const exceptionSchema = new Schema<PermissionException>(
  {
    permission: { type: String, required: true },
    effect: { type: String, enum: ['grant', 'revoke'], required: true },
    reason: { type: String, required: true, maxlength: 500 },
    grantedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    grantedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { _id: false }
);

export interface IUser extends Document {
  email: string;
  password?: string | null;
  name: string;
  avatarUrl?: string;
  role: UserRole;
  roleId?: mongoose.Types.ObjectId;
  enabled: boolean;
  mustChangePassword: boolean;
  permissionOverrides: IPermissionOverrides;
  /** Snapshot of lasting permissions (dot notation, without grants that have an end date): decides project auto-membership. */
  permissions: string[];
  userType: UserType;
  provider: AuthProvider;
  googleId?: string | null;
  microsoftId?: string | null;
  /** Microsoft directory (tid) of the linked Microsoft account; the account is the pair microsoftId + this (AUT-169). */
  microsoftTenantId?: string | null;
  providerEmail?: string | null;
  /** Accounts at workspaces' own sign-in providers (AUT-177): which connection, and the provider's id for them. */
  ssoIdentities?: Array<{ connectionId: mongoose.Types.ObjectId; subject: string }>;
  /** Own date, number, week and language choices (AUT-195). */
  regional?: { dateFormat?: string; numberFormat?: string; weekStart?: number; language?: string };
  passwordResetToken?: string;
  passwordResetExpires?: Date;
  /** Hashes of recent passwords, newest first, so they aren't used again (AUT-175). */
  passwordHistory?: string[];
  /** When the password was last chosen, for password expiry (AUT-175). */
  passwordChangedAt?: Date | null;
  /** Current refresh-token jti (rotation); mismatch ⇒ revoked. */
  refreshTokenJti?: string | null;
  /** Encrypted TOTP secret; present once 2FA is enabled (or being set up). */
  twoFactorSecret?: string | null;
  twoFactorEnabled?: boolean;
  /** The workspace they used last, so sign-in opens it on any device (AUT-342). */
  lastOrganizationId?: mongoose.Types.ObjectId | null;
  /** SHA-256 hashes of unused one-time recovery codes. */
  twoFactorRecoveryHashes?: string[];
  /** Last authenticator time step accepted, so a code can't be used twice (AUT-172). */
  twoFactorLastStep?: number | null;
  /** Passkeys and security keys added (AUT-176); each counts as a second factor. Kept in step by passkeys.service. */
  passkeyCount?: number;
  /** Wrong passwords since the last successful sign-in or lock (AUT-172). */
  failedLoginCount?: number;
  /** Password sign-in is refused until this time after too many wrong passwords (AUT-172). */
  lockedUntil?: Date | null;
  /** Non-human actor (e.g. the WhatsApp PA). Cannot sign in; hidden from user lists. */
  isServiceAccount?: boolean;
  /** What the service account is for, e.g. 'pa'. */
  serviceKind?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: false, select: false, default: null },
    name: { type: String, required: true, trim: true },
    avatarUrl: { type: String, default: null },
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    roleId: { type: Schema.Types.ObjectId, ref: 'Role', default: null },
    enabled: { type: Boolean, default: true },
    twoFactorSecret: { type: String, default: null, select: false },
    twoFactorEnabled: { type: Boolean, default: false },
    twoFactorRecoveryHashes: { type: [String], default: undefined, select: false },
    twoFactorLastStep: { type: Number, default: null, select: false },
    passkeyCount: { type: Number, default: 0 },
    lastOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    failedLoginCount: { type: Number, default: 0, select: false },
    lockedUntil: { type: Date, default: null, select: false },
    mustChangePassword: { type: Boolean, default: true },
    permissionOverrides: {
      type: {
        granted: { type: [String], default: [] },
        revoked: { type: [String], default: [] },
        details: { type: [exceptionSchema], default: [] },
      },
      default: () => ({ granted: [], revoked: [] }),
    },
    permissions: { type: [String], default: [] },
    userType: { type: String, enum: Object.values(UserType), default: UserType.TASKFLOW },
    provider: { type: String, enum: Object.values(AuthProvider), default: AuthProvider.LOCAL },
    /** Omit when unset — do not persist null (breaks sparse unique index). */
    googleId: { type: String },
    microsoftId: { type: String },
    microsoftTenantId: { type: String },
    providerEmail: { type: String },
    /** A person's own date, number, week and language choices over the workspace's (AUT-195). */
    regional: { type: new Schema({ dateFormat: String, numberFormat: String, weekStart: Number, language: String }, { _id: false }), default: undefined },
    ssoIdentities: { type: [new Schema({ connectionId: { type: Schema.Types.ObjectId, required: true }, subject: { type: String, required: true } }, { _id: false })], default: undefined },
    passwordResetToken: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },
    passwordHistory: { type: [String], select: false, default: undefined },
    passwordChangedAt: { type: Date, default: null },
    refreshTokenJti: { type: String, select: false, default: null },
    isServiceAccount: { type: Boolean, default: false, index: true },
    serviceKind: { type: String, default: null },
  },
  { timestamps: true }
);

userSchema.pre('save', function (next) {
  if (this.googleId == null || this.googleId === '') {
    this.set('googleId', undefined);
  }
  if (this.microsoftId == null || this.microsoftId === '') {
    this.set('microsoftId', undefined);
  }
  next();
});

userSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

userSchema.methods.comparePassword = function (candidate: string): Promise<boolean> {
  if (!this.password) return Promise.resolve(false);
  return bcrypt.compare(candidate, this.password);
};

userSchema.index({ googleId: 1 }, { unique: true, sparse: true });
userSchema.index({ microsoftId: 1 }, { unique: true, sparse: true });

userSchema.index({ 'ssoIdentities.connectionId': 1, 'ssoIdentities.subject': 1 }, { sparse: true });

// A deleted account takes its Quick Access pins with it, in every workspace (AUT-385).
async function dropBookmarks(ids: unknown[]) {
  if (!ids.length || !mongoose.modelNames().includes('Bookmark')) return;
  await mongoose.model('Bookmark').deleteMany({ user: { $in: ids } });
}
userSchema.post('findOneAndDelete', async function (doc: { _id?: unknown } | null) {
  if (doc?._id) await dropBookmarks([doc._id]);
});
userSchema.post('deleteOne', { document: true, query: false }, async function (this: { _id?: unknown }) {
  if (this._id) await dropBookmarks([this._id]);
});
userSchema.pre(['deleteOne', 'deleteMany'], { document: false, query: true }, async function () {
  const ids = await this.model.find(this.getFilter()).distinct('_id');
  (this as unknown as { _bookmarkUsers?: unknown[] })._bookmarkUsers = ids;
});
userSchema.post(['deleteOne', 'deleteMany'], { document: false, query: true }, async function () {
  await dropBookmarks((this as unknown as { _bookmarkUsers?: unknown[] })._bookmarkUsers ?? []);
});

export const User = mongoose.model<IUser>('User', userSchema);
