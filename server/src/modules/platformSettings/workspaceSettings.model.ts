import mongoose, { Schema } from 'mongoose';

/**
 * Settings one workspace keeps for itself (AUT-191). A field that isn't set here follows the install-wide default
 * in PlatformSettings / PlatformModuleSettings / Currency, so a new workspace starts with what the server uses.
 */
export interface IWorkspaceSettings {
  organizationId: mongoose.Types.ObjectId;
  requireTwoFactor?: boolean;
  sessionIdleHours?: number;
  /** null means "no default role" for this workspace; missing means follow the install default. */
  defaultRoleId?: mongoose.Types.ObjectId | null;
  /** Module id → on or off, for the modules this workspace changed. */
  enabledModules?: Map<string, boolean>;
  /** Currency code → active or not, for the currencies this workspace changed. */
  currencies?: Map<string, boolean>;
  updatedBy?: mongoose.Types.ObjectId;
}

const schema = new Schema<IWorkspaceSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    requireTwoFactor: { type: Boolean },
    sessionIdleHours: { type: Number, min: 1, max: 720 },
    defaultRoleId: { type: Schema.Types.ObjectId, ref: 'Role' },
    enabledModules: { type: Map, of: Boolean, default: undefined },
    currencies: { type: Map, of: Boolean, default: undefined },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const WorkspaceSettings = mongoose.model<IWorkspaceSettings>('WorkspaceSettings', schema);
