import mongoose, { Schema } from 'mongoose';

/**
 * Platform-wide preferences, edited from Core → Preferences. Everything here is
 * data so each company can configure the product without code changes.
 */
export interface IPlatformSettings {
  key: string;
  /** Role given to users created by signup, SSO or integrations when no role is chosen. */
  defaultRoleId?: mongoose.Types.ObjectId | null;
  /** Require two-factor authentication for every staff account. */
  requireTwoFactor: boolean;
  /** Sign people out after this many hours without activity (AUT-76). */
  sessionIdleHours: number;
  /** Microsoft directories (tenant ids) whose people may sign in with Microsoft (AUT-169). */
  microsoftAllowedTenants: string[];
  /** Google and Microsoft sign-in don't ask for the Atrium authenticator code, because the provider checks its own (AUT-170). */
  ssoTrustsProviderMfa: boolean;
  /** Lock password sign-in after this many wrong passwords in a row; 0 turns locking off (AUT-172). */
  loginLockoutAttempts: number;
  /** How long a locked account stays locked, in minutes (AUT-172). */
  loginLockoutMinutes: number;
  /** Every customer portal user must use two-factor (AUT-176). */
  portalRequireTwoFactor?: boolean;
  /** Who may create workspaces (AUT-344): platform admins only, or every staff user. */
  workspaceCreation?: 'admins' | 'everyone';
  /** Password rules (AUT-175): see auth/passwordRules.ts. Missing fields use the defaults there. */
  passwordRules?: { minLength?: number; require?: string[]; checkBreached?: boolean; history?: number; maxAgeDays?: number };
  /** Default currency for payroll/ledger when an employee has none. */
  updatedBy?: mongoose.Types.ObjectId;
}

const schema = new Schema<IPlatformSettings>(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    defaultRoleId: { type: Schema.Types.ObjectId, ref: 'Role', default: null },
    requireTwoFactor: { type: Boolean, default: false },
    sessionIdleHours: { type: Number, default: 24, min: 1, max: 720 },
    microsoftAllowedTenants: { type: [String], default: [] },
    ssoTrustsProviderMfa: { type: Boolean, default: false },
    loginLockoutAttempts: { type: Number, default: 10, min: 0, max: 100 },
    loginLockoutMinutes: { type: Number, default: 15, min: 1, max: 1440 },
    portalRequireTwoFactor: { type: Boolean, default: false },
    workspaceCreation: { type: String, enum: ['admins', 'everyone'], default: 'admins' },
    passwordRules: {
      type: new Schema({ minLength: Number, require: [String], checkBreached: Boolean, history: Number, maxAgeDays: Number }, { _id: false }),
      default: undefined,
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const PlatformSettings = mongoose.model<IPlatformSettings>('PlatformSettings', schema);
